// Здоровье: сводка по питомцам и устройствам из истории событий + тревоги в Telegram.

import fs from 'node:fs/promises'
import path from 'node:path'
import { dayStartSec, ymd } from '../petkit.js'
import { DATA_DIR } from './config.js'
import { escapeHtml } from './telegram.js'
import { deviceStatus, times } from './status.js'

const ALERTS_FILE = path.join(DATA_DIR, 'alerts.json')
const H = 3600
const DAYS = 14

const median = (arr) => {
    if (!arr.length) return null
    const s = [...arr].sort((a, b) => a - b)
    const m = Math.floor(s.length / 2)
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
const round = (v, k = 1) => (v === null ? null : Math.round(v * 10 ** k) / 10 ** k)

function fmtAgo(sec) {
    const h = Math.floor(sec / H)
    if (h >= 48) return `${Math.floor(h / 24)} дн.`
    if (h >= 1) return `${h} ч`
    return `${Math.max(1, Math.floor(sec / 60))} мин`
}

/** Правдоподобный вес визита в лоток (граммы): ±40% от веса в профиле или 1–15 кг. */
function plausibleWeight(w, profileKg) {
    if (!(w > 0)) return false
    if (profileKg) return w >= profileKg * 600 && w <= profileKg * 1400
    return w >= 1000 && w <= 15000
}

/** Сутки (местное время) последних DAYS дней: [{ start, day: 'YYYYMMDD' }], старые первыми. */
function lastDays(now, tz) {
    const out = []
    let start = dayStartSec(now, tz)
    for (let i = 0; i < DAYS; i++) {
        out.unshift({ start, day: ymd(new Date(start * 1000 + 43200_000), tz) })
        start = dayStartSec(start - 1, tz)
    }
    return out
}

function perDay(events, days) {
    const counts = days.map(() => 0)
    for (const ev of events) {
        for (let i = days.length - 1; i >= 0; i--) {
            if (ev.ts >= days[i].start) {
                counts[i]++
                break
            }
        }
    }
    return counts
}

function hourly(events, now) {
    const out = Array(24).fill(0)
    for (const ev of events) {
        const ago = now - ev.ts
        if (ago >= 0 && ago < 24 * H) out[23 - Math.floor(ago / H)]++
    }
    return out
}

export class HealthMonitor {
    constructor({ config, history, sync, telegram, log }) {
        this.config = config
        this.history = history
        this.sync = sync
        this.telegram = telegram
        this.log = log
        this.active = new Map() // key → { key, level, text, since, sent }
    }

    async load() {
        try {
            const arr = JSON.parse(await fs.readFile(ALERTS_FILE, 'utf8'))
            for (const a of arr) this.active.set(a.key, a)
        } catch (err) {
            if (err.code !== 'ENOENT') this.log.warn(`Тревоги не прочитаны: ${err.message}`)
        }
        return this
    }

    async save() {
        const tmp = `${ALERTS_FILE}.part`
        await fs.writeFile(tmp, JSON.stringify([...this.active.values()]))
        await fs.rename(tmp, ALERTS_FILE)
    }

    get tz() {
        return this.config.petkit.timezone
    }

    /**
     * С какого момента история по этим устройствам непрерывна (иначе тревоги «давно не…»
     * считать нельзя). Infinity — по какому-то устройству данных ещё нет.
     */
    coverFrom(devIds) {
        const cover = this.history.meta.cover ?? {}
        let max = -Infinity
        for (const id of devIds) {
            const c = Number(cover[id])
            if (!c) return Infinity
            if (c > max) max = c
        }
        return devIds.length ? max : Infinity
    }

    // ---------- Сводка для вкладки «Здоровье» ----------

    summary(now = Math.floor(Date.now() / 1000)) {
        const days = lastDays(now, this.tz)
        const from = days[0].start
        const events = this.history.range(from, Infinity)
        const pets = [...(this.sync.pets?.values() ?? [])]
        const devices = [...this.sync.devices.values()]
        const kindOf = new Map(devices.map((d) => [d.deviceId, d.kind]))
        const toilets = events.filter((e) => e.t === 'toilet')

        const petCards = pets.map((p) => {
            const mine = toilets.filter((e) => e.pet === p.id)
            const weights = mine.filter((e) => plausibleWeight(e.w, p.weightKg))
            const daily = days.map((d, i) => {
                const end = days[i + 1]?.start ?? Infinity
                const w = weights.filter((e) => e.ts >= d.start && e.ts < end).map((e) => e.w)
                return w.length ? round(median(w) / 1000, 2) : null
            })
            const last = mine.at(-1) ?? this.history.last((e) => e.t === 'toilet' && e.pet === p.id)
            const day24 = mine.filter((e) => e.ts >= now - 24 * H)
            const latestW = weights.at(-1)
            return {
                id: p.id,
                name: p.name,
                profileKg: p.weightKg,
                weight: {
                    latestKg: latestW ? round(latestW.w / 1000, 2) : null,
                    latestTs: latestW?.ts ?? null,
                    daily,
                    change: this.weightChange(weights, now),
                },
                toilet: {
                    last24h: day24.length,
                    lastTs: last?.ts ?? null,
                    perDay: perDay(mine, days),
                    avgDurSec: day24.length ? Math.round(day24.reduce((s, e) => s + (e.d || 0), 0) / day24.length) : null,
                },
            }
        })

        const unknown = toilets.filter((e) => !e.pet)
        const devCards = devices.map((d) => {
            const mine = events.filter((e) => e.dev === d.deviceId)
            const main = { feeder: 'eat', litter: 'toilet', fountain: 'drink' }[d.kind]
            const mainEv = mine.filter((e) => e.t === main)
            const card = {
                deviceId: d.deviceId,
                name: d.name,
                kind: d.kind,
                main,
                perDay: perDay(mainEv, days),
                hourly: hourly(mainEv, now),
                last24h: mainEv.filter((e) => e.ts >= now - 24 * H).length,
                lastTs: mainEv.at(-1)?.ts ?? null,
                petsNear24h: mine.filter((e) => e.t === 'pet' && e.ts >= now - 24 * H).length,
            }
            if (d.kind === 'feeder') {
                const feeds = mine.filter((e) => e.t === 'feed')
                card.portionsPerDay = days.map((day, i) => {
                    const end = days[i + 1]?.start ?? Infinity
                    return feeds.filter((e) => e.ts >= day.start && e.ts < end).reduce((s, e) => s + (e.a1 || 0) + (e.a2 || 0), 0)
                })
            }
            if (d.kind === 'fountain' || d.kind === 'feeder') {
                const durs = mainEv.filter((e) => e.ts >= now - 24 * H && e.d > 0).map((e) => e.d)
                card.avgDurSec = durs.length ? Math.round(durs.reduce((a, b) => a + b, 0) / durs.length) : null
            }
            return card
        })

        return {
            days: days.map((d) => d.day),
            pets: petCards,
            unknownToilet24h: unknown.filter((e) => e.ts >= now - 24 * H).length,
            devices: devCards.filter((c) => kindOf.get(c.deviceId)),
            historyFrom: Object.values(this.history.meta.cover ?? {}).reduce((m, v) => Math.min(m, Number(v) || Infinity), Infinity),
            backfill: this.sync.backfillState,
            alerts: this.alertList(),
        }
    }

    /** Изменение веса: медиана за последние 2 суток против медианы 3–17 дней назад. */
    weightChange(weights, now) {
        const recent = weights.filter((e) => e.ts >= now - 48 * H).map((e) => e.w)
        const base = weights.filter((e) => e.ts < now - 72 * H && e.ts >= now - 17 * 24 * H).map((e) => e.w)
        if (recent.length < 2 || base.length < 5) return null
        const r = median(recent)
        const b = median(base)
        return { recentKg: round(r / 1000, 2), baseKg: round(b / 1000, 2), pct: round(((r - b) / b) * 100, 1) }
    }

    // ---------- Тревоги ----------

    alertList() {
        return [...this.active.values()].sort((a, b) => a.since - b.since).map(({ key, level, text, since }) => ({ key, level, text, since }))
    }

    /** Текущие условия: Map(key → { level, text, okText }). */
    conditions(now) {
        const cfg = this.config.health
        const out = new Map()
        const devices = [...this.sync.devices.values()]
        const pets = [...(this.sync.pets?.values() ?? [])]
        const litterIds = devices.filter((d) => d.kind === 'litter').map((d) => d.deviceId)
        const hasLitter = litterIds.length > 0
        let coverFrom = this.coverFrom(litterIds)

        // Лоток: давно не ходил / слишком часто / вес
        if (hasLitter) {
            for (const p of pets) {
                const recognized = this.history.last((e) => e.t === 'toilet' && e.pet === p.id)
                if (!recognized || recognized.ts < now - 7 * 24 * H) continue // лоток этого питомца не узнаёт — следить не по чему
                const hours = Number(cfg.noToiletHours) || 0
                if (hours > 0 && now - recognized.ts > hours * H && coverFrom <= now - hours * H) {
                    const unknown = this.history.range(recognized.ts + 1, Infinity, (e) => e.t === 'toilet' && !e.pet).length
                    out.set(`noToilet:${p.id}`, {
                        level: 'bad',
                        text: `🚽 ${p.name} не ${p.female ? "ходила" : "ходил"} в лоток ${fmtAgo(now - recognized.ts)}${unknown ? ` (нераспознанных походов за это время: ${unknown} — возможно, это ${p.female ? "была она" : "был он"})` : ''}`,
                        okText: `✅ ${p.name} ${p.female ? "сходила" : "сходил"} в лоток`,
                    })
                }
                const many = Number(cfg.manyToiletPerDay) || 0
                if (many > 0) {
                    const n = this.history.range(now - 24 * H, Infinity, (e) => e.t === 'toilet' && e.pet === p.id).length
                    if (n > many) {
                        out.set(`manyToilet:${p.id}`, {
                            level: 'bad',
                            text: `🚽 ${p.name} ${p.female ? "ходила" : "ходил"} в лоток ${times(n)} за сутки — чаще обычного. Частые походы бывают признаком проблем с мочевым пузырём, стоит понаблюдать`,
                            okText: `✅ ${p.name}: походы в лоток снова в норме`,
                        })
                    }
                }
                const pct = Number(cfg.weightChangePct) || 0
                if (pct > 0) {
                    const weights = this.history.range(now - 17 * 24 * H, Infinity, (e) => e.t === 'toilet' && e.pet === p.id && plausibleWeight(e.w, p.weightKg))
                    const ch = this.weightChange(weights, now)
                    if (ch && Math.abs(ch.pct) >= pct) {
                        out.set(`weight:${p.id}`, {
                            level: 'warn',
                            text: `⚖️ Вес ${p.name}: ${ch.recentKg} кг, две недели назад ${ch.baseKg} кг (${ch.pct > 0 ? '+' : ''}${ch.pct}%)`,
                            okText: `✅ Вес ${p.name} вернулся к обычному`,
                        })
                    }
                }
            }
        }

        for (const d of devices) {
            // Поилка / кормушка: давно никого
            const rule = { fountain: ['noDrinkHours', ['drink', 'pet'], 'К поилке', 'не подходили'], feeder: ['noEatHours', ['eat'], 'У кормушки', 'никто не ел'] }[d.kind]
            if (rule) {
                coverFrom = this.coverFrom([d.deviceId])
                const hours = Number(cfg[rule[0]]) || 0
                if (hours > 0 && coverFrom <= now - hours * H && d.detail?.state?.pim !== 0) {
                    const last = this.history.last((e) => e.dev === d.deviceId && rule[1].includes(e.t))
                    if (!last || now - last.ts > hours * H) {
                        out.set(`idle:${d.deviceId}`, {
                            level: 'warn',
                            text: `${d.kind === 'fountain' ? '💧' : '🍽'} ${rule[2]} «${d.name}» ${rule[3]} ${last ? fmtAgo(now - last.ts) : `больше ${hours} ч`}`,
                            okText: `✅ «${d.name}»: питомцы снова ${d.kind === 'fountain' ? 'пьют' : 'едят'}`,
                        })
                    }
                }
            }
            // Не в сети
            const offMin = Number(cfg.offlineMinutes) || 0
            if (offMin > 0 && d.offlineSince && now - d.offlineSince / 1000 >= offMin * 60) {
                out.set(`offline:${d.deviceId}`, {
                    level: 'bad',
                    text: `📴 «${d.name}» не в сети ${fmtAgo(now - d.offlineSince / 1000)}`,
                    okText: `✅ «${d.name}» снова в сети`,
                })
            }
            // Нет корма, полный бак, нет воды…
            if (cfg.deviceWarnings) {
                for (const w of deviceStatus(d).warnings) {
                    out.set(`dev:${d.deviceId}:${w.key}`, { level: 'warn', text: `⚠️ «${d.name}»: ${w.text}`, okText: `✅ «${d.name}»: ${w.text} — решено` })
                }
            }
        }

        // Панель не достучалась до PetKit
        const failMin = Number(cfg.syncFailMinutes) || 0
        const st = this.sync.state
        if (failMin > 0 && st.lastError && st.failingSince && Date.now() - st.failingSince >= failMin * 60_000) {
            out.set('sync', {
                level: 'bad',
                text: `🔌 Панель не может получить данные PetKit: ${st.lastError}`,
                okText: '✅ Связь панели с PetKit восстановлена',
            })
        }
        return out
    }

    canNotify() {
        const t = this.config.telegram
        return Boolean(this.config.health.telegram && t.token && t.chatId)
    }

    /** Вызывается после каждой синхронизации. */
    async evaluate() {
        const now = Math.floor(Date.now() / 1000)
        const current = this.conditions(now)
        const messages = []
        for (const [key, c] of current) {
            const old = this.active.get(key)
            if (old) {
                old.text = c.text
                old.okText = c.okText
                continue
            }
            this.active.set(key, { key, level: c.level, text: c.text, okText: c.okText, since: now, sent: false })
            this.log.warn(`Тревога: ${c.text}`)
        }
        for (const [key, a] of this.active) {
            if (current.has(key)) continue
            this.active.delete(key)
            this.log.info(`Тревога снята: ${a.okText || a.text}`)
            if (a.sent && a.okText) messages.push(a.okText)
        }
        if (this.canNotify()) {
            for (const a of this.active.values()) {
                if (a.sent) continue
                messages.push(a.text)
                a.sent = true
            }
        }
        if (messages.length) {
            try {
                await this.telegram.sendMessage(messages.map(escapeHtml).join('\n\n'))
            } catch (err) {
                this.log.warn(`Тревоги в Telegram не отправлены: ${err.message}`)
                for (const a of this.active.values()) if (messages.includes(a.text)) a.sent = false
            }
        }
        await this.save().catch((err) => this.log.warn(`Тревоги не сохранены: ${err.message}`))
    }
}
