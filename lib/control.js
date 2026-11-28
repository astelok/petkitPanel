// Управление устройствами: кнопки (уборка лотка, промывка поилки…), ручная выдача корма,
// недельное расписание кормушки. Форматы — как в pypetkitapi (command.py) и HA-интеграции.

import fs from 'node:fs/promises'
import path from 'node:path'
import { DATA_DIR } from './config.js'
import { isDualHopper } from './status.js'

const PLAN_BACKUP_DIR = path.join(DATA_DIR, 'feed-plan-backup')

export class ControlError extends Error {}

const workMode = (dev) => dev.detail?.state?.workState?.workMode ?? 0
const working = (dev) => Boolean(dev.detail?.state?.workState)
const stage = (dev) => Math.floor((Number(dev.detail?.state?.workState?.workProcess) || 0) / 10)

/** Кнопки на карточке. available(dev) — показывать ли сейчас. */
export const ACTIONS = {
    litter_clean: {
        label: 'Убрать',
        confirm: 'Запустить уборку лотка?',
        available: (d) => d.kind === 'litter' && !working(d),
        run: (c, d) => c.controlDevice(d, { start_action: 0 }),
    },
    litter_level: {
        label: 'Выровнять',
        confirm: 'Выровнять наполнитель?',
        available: (d) => d.kind === 'litter' && !working(d),
        run: (c, d) => c.controlDevice(d, { start_action: 4 }),
    },
    litter_deodorize: {
        label: 'Освежить',
        confirm: 'Запустить освежитель воздуха?',
        // В HA — только T5/T7: у T6 эта команда не поддерживается
        available: (d) => ['t5', 't7'].includes(d.deviceType) && !working(d),
        run: (c, d) => c.controlDevice(d, { start_action: 2 }),
    },
    litter_pause: {
        label: 'Пауза',
        available: (d) => d.kind === 'litter' && working(d) && stage(d) === 1,
        run: (c, d) => c.controlDevice(d, { stop_action: workMode(d) }),
    },
    litter_resume: {
        label: 'Продолжить',
        available: (d) => d.kind === 'litter' && working(d) && [2, 4].includes(stage(d)),
        run: (c, d) => c.controlDevice(d, { continue_action: workMode(d) }),
    },
    litter_stop: {
        label: 'Остановить',
        confirm: 'Остановить работу лотка?',
        available: (d) => d.kind === 'litter' && working(d),
        run: (c, d) => c.controlDevice(d, { end_action: workMode(d) }),
    },
    fountain_flush: {
        label: 'Промыть',
        confirm: 'Слить воду и промыть поилку?',
        available: (d) => d.deviceType === 'w7h',
        run: (c, d) => c.controlDevice(d, { start_action: 1 }),
    },
    fountain_refill: {
        label: 'Долить воду',
        confirm: 'Долить воду из бака?',
        available: (d) => d.deviceType === 'w7h',
        run: (c, d) => c.controlDevice(d, { start_action: 2 }),
    },
    fountain_filter_reset: {
        label: 'Фильтр заменён',
        confirm: 'Отметить, что фильтр заменён (счётчик дней начнётся заново)?',
        available: (d) => d.deviceType === 'w7h',
        run: (c, d) => c.command(d, 'filterReset', { deviceId: d.deviceId }),
    },
    feeder_desiccant_reset: {
        label: 'Осушитель заменён',
        confirm: 'Отметить, что осушитель заменён?',
        available: (d) => d.kind === 'feeder' && d.detail?.state?.desiccantLeftDays !== undefined,
        run: (c, d) => c.command(d, 'desiccantReset', { deviceId: d.deviceId }),
    },
}

export function availableActions(dev) {
    if (!dev.detail) return []
    return Object.entries(ACTIONS)
        .filter(([, a]) => a.available(dev))
        .map(([id, a]) => ({ id, label: a.label, confirm: a.confirm || '' }))
}

// ---------- Кормушка ----------

export const FEED_LIMITS = { maxPortions: 10, maxMeals: 10, minGapSec: 300 }

const int = (v) => (Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : 0)
const hhmm = (sec) => `${String(Math.floor(sec / 3600)).padStart(2, '0')}:${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}`

/** Порции кормления: двухбункерные — amount1/amount2, D4H — amount (на проводе порции × factor). */
function portions(dev, it) {
    if (isDualHopper(dev.deviceType)) return { amount1: int(it.amount1), amount2: int(it.amount2) }
    const factor = Number(dev.detail?.settings?.factor) || 10
    return { amount: Math.round(int(it.amount) / factor) }
}

/**
 * Расписание из device_detail.multiFeedItem в вид «кормление + дни недели».
 * repeats: 1 = воскресенье … 7 = суббота.
 */
export function planToMeals(dev) {
    const list = dev.detail?.multiFeedItem?.feedDailyList ?? []
    const meals = new Map()
    for (const day of list) {
        const r = int(day.repeats)
        for (const it of day.items ?? []) {
            const p = portions(dev, it)
            const sig = JSON.stringify([int(it.time), it.name || '', p])
            if (!meals.has(sig)) meals.set(sig, { time: int(it.time), name: it.name || '', ...p, days: [] })
            meals.get(sig).days.push(r)
        }
    }
    const sorted = [...meals.values()].map((m) => ({ ...m, days: m.days.sort((a, b) => a - b) })).sort((a, b) => a.time - b.time)
    return { meals: sorted, suspended: list.length > 0 && list.every((d) => int(d.suspended) === 1) }
}

/** Проверка и сборка feedDailyList для saveFeed (как _build_feed_daily_list в HA + _normalize_plan_item). */
export function mealsToPlan(dev, meals, suspended) {
    if (!Array.isArray(meals)) throw new ControlError('Нет списка кормлений')
    const dual = isDualHopper(dev.deviceType)
    const factor = Number(dev.detail?.settings?.factor) || 10
    const clean = meals.map((m, i) => {
        const time = int(m.time)
        if (time < 0 || time >= 86400) throw new ControlError(`Кормление ${i + 1}: неверное время`)
        const p = dual ? { amount1: int(m.amount1), amount2: int(m.amount2) } : { amount: int(m.amount) }
        for (const v of Object.values(p)) {
            if (v < 0 || v > FEED_LIMITS.maxPortions) throw new ControlError(`${hhmm(time)}: порций должно быть от 0 до ${FEED_LIMITS.maxPortions}`)
        }
        if (!Object.values(p).some((v) => v > 0)) throw new ControlError(`${hhmm(time)}: укажите хотя бы одну порцию`)
        const days = [...new Set((m.days ?? []).map(int))].filter((d) => d >= 1 && d <= 7)
        if (!days.length) throw new ControlError(`${hhmm(time)}: не выбраны дни`)
        const name = String(m.name ?? '').trim().slice(0, 20) || `Кормление ${hhmm(time)}`
        return { time, name, ...p, days }
    })

    const out = []
    for (let r = 1; r <= 7; r++) {
        const items = clean.filter((m) => m.days.includes(r)).sort((a, b) => a.time - b.time)
        if (items.length > FEED_LIMITS.maxMeals) throw new ControlError(`В один день — не больше ${FEED_LIMITS.maxMeals} кормлений`)
        for (let i = 1; i < items.length; i++) {
            if (items[i].time - items[i - 1].time < FEED_LIMITS.minGapSec) {
                throw new ControlError(`${hhmm(items[i - 1].time)} и ${hhmm(items[i].time)}: между кормлениями нужно не меньше 5 минут`)
            }
        }
        const wire = items.map((m) => ({
            amount: dual ? 0 : m.amount * factor,
            amount1: dual ? m.amount1 : 0,
            amount2: dual ? m.amount2 : 0,
            deviceId: Number(dev.deviceId),
            deviceType: { d4sh: 25, d4h: 26, d4s: 20 }[dev.deviceType] ?? 0,
            id: m.time,
            name: m.name,
            petAmount: [],
            time: m.time,
        }))
        out.push({
            count: wire.length,
            items: wire,
            repeats: String(r),
            suspended: suspended ? 1 : 0,
            totalAmount: wire.reduce((s, x) => s + x.amount, 0),
            totalAmount1: wire.reduce((s, x) => s + x.amount1, 0),
            totalAmount2: wire.reduce((s, x) => s + x.amount2, 0),
        })
    }
    return out
}

/** Резервная копия текущего расписания перед сохранением нового. */
export async function backupPlan(dev) {
    if (!dev.detail?.multiFeedItem) return null
    await fs.mkdir(PLAN_BACKUP_DIR, { recursive: true })
    const file = path.join(PLAN_BACKUP_DIR, `${dev.deviceId}_${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
    await fs.writeFile(file, JSON.stringify(dev.detail.multiFeedItem, null, 2))
    // Держим последние 30 копий
    const files = (await fs.readdir(PLAN_BACKUP_DIR)).filter((f) => f.startsWith(`${dev.deviceId}_`)).sort()
    for (const f of files.slice(0, -30)) await fs.rm(path.join(PLAN_BACKUP_DIR, f), { force: true })
    return file
}

/**
 * Кормления на сегодня из событий кормушки (feed[].items):
 * src 1 — по расписанию, 2/3 — из приложения, 4 — кнопкой на кормушке.
 * status: 1 — пропущено, 2 — перенесено на завтра, 3 — выдаётся; state — уже выдано.
 */
export function todayFeeds(dev, records) {
    if (!records || Array.isArray(records)) return []
    const out = []
    for (const g of records.feed ?? []) {
        for (const it of g?.items ?? []) {
            const st = it.state
            out.push({
                id: String(it.id ?? ''),
                time: int(it.time),
                name: it.name || '',
                src: int(it.src),
                status: int(it.status),
                ...portions(dev, it),
                done: Boolean(st),
                real: st ? portions(dev, { amount: st.realAmount, amount1: st.realAmount1, amount2: st.realAmount2 }) : null,
                result: st ? int(st.result) : null,
                errCode: st ? int(st.errCode) : null,
            })
        }
    }
    return out.sort((a, b) => a.time - b.time)
}
