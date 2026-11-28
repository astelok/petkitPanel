// Синхронизация: раз в N минут забирает новые события, качает снимки и видео (в mp4),
// делает превью, ведёт историю для статистики здоровья, шлёт в Telegram по фильтрам.

import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { LITTER_WITH_CAMERA, PetkitClient, carePlusUntil, collectEvents, collectMedia, deviceKind, errMessage, isCameraDevice, mapLimit, sleep, ymd } from '../petkit.js'
import { MEDIA_DIR } from './config.js'
import { todayFeeds } from './control.js'
import { makeThumb, remuxToMp4 } from './ffmpeg.js'
import { MediaStore } from './store.js'
import { buildCaption } from './telegram.js'

const DAY = 86400
/** События, у которых в принципе бывает видео (у остальных только снимок). */
const VIDEO_EVENTS = new Set(['eat', 'feed', 'move', 'pet', 'toileting', 'clean', 'drink_over', 'pet_detect'])
/** Сколько дней истории догрузить при первом запуске (для графиков здоровья). */
const BACKFILL_DAYS = 14
/** Поля device_detail, которые не нужны ни фронту, ни логике. */
const DETAIL_SKIP = new Set(['secret', 'secretKey', 'mac', 'btMac', 'ip', 'signupAt', 'user', 'firmwareDetails', 'freeCareInfo', 'packageSecret'])

const shortHash = (s) => crypto.createHash('md5').update(String(s)).digest('hex').slice(0, 6)

async function writeFileAtomic(file, data) {
    await fs.mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.part`
    await fs.writeFile(tmp, data)
    await fs.rename(tmp, file)
}

async function fileSize(rel) {
    if (!rel) return 0
    try {
        return (await fs.stat(path.join(MEDIA_DIR, rel))).size
    } catch {
        return 0
    }
}

function slimDetail(detail) {
    if (!detail || typeof detail !== 'object') return null
    const out = {}
    for (const [k, v] of Object.entries(detail)) if (!DETAIL_SKIP.has(k)) out[k] = v
    if (out.state?.packageSecret) out.state = { ...out.state, packageSecret: undefined }
    return out
}

export class SyncEngine {
    constructor({ config, store, history, telegram, log }) {
        this.config = config
        this.store = store
        this.history = history
        this.telegram = telegram
        this.log = log
        this.health = null // HealthMonitor, подставляет server.js
        this.devices = new Map()
        this.pets = new Map()
        this.client = null
        this.clientKey = ''
        this.timer = null
        this.work = []
        this.backfillState = { running: false, done: Number(history.meta.backfilledDays) >= BACKFILL_DAYS, error: '' }
        this.state = { running: false, phase: '', lastStart: 0, lastEnd: 0, lastOk: 0, lastError: '', failingSince: 0, nextRun: 0, lastStats: null }
    }

    /** Клиент PetKit; пересоздаётся при смене логина/региона. */
    getClient() {
        const p = this.config.petkit
        const key = JSON.stringify([p.username, p.password, p.region, p.timezone])
        if (!this.client || this.clientKey !== key) {
            this.client = new PetkitClient(p)
            this.clientKey = key
        }
        return this.client
    }

    getDevice(id) {
        return this.devices.get(String(id)) ?? null
    }

    intervalMs() {
        return Math.max(1, Number(this.config.sync.intervalMin) || 5) * 60_000
    }

    start() {
        this.migrate()
        this.schedule(3000)
    }

    stop() {
        clearTimeout(this.timer)
    }

    schedule(ms) {
        clearTimeout(this.timer)
        this.state.nextRun = Date.now() + ms
        this.timer = setTimeout(() => {
            this.run().finally(() => this.schedule(this.intervalMs()))
        }, ms)
    }

    /** Запуск вне расписания. false — уже идёт. */
    runNow() {
        if (this.state.running) return false
        this.schedule(0)
        return true
    }

    /**
     * До 28.11.2026 окончание уборки лотка (clean_over) записывалось как «сходил в лоток».
     * У настоящего похода есть вес питомца, у уборки — нет.
     */
    migrate() {
        let moved = 0
        for (const rec of [...this.store.items.values()]) {
            if (rec.purged || rec.eventType !== 'toileting' || !LITTER_WITH_CAMERA.includes(rec.deviceType)) continue
            if (rec.info?.weightG > 0) continue
            this.store.items.delete(rec.key)
            rec.eventType = 'clean'
            rec.key = `clean:${rec.eventId}`
            this.store.upsert(rec)
            moved++
        }
        if (moved) this.log.info(`Записей уборки лотка, раньше помеченных как поход в лоток: ${moved} — исправлено`)
    }

    async run() {
        if (this.state.running) return
        const stats = { found: 0, newImages: 0, newVideos: 0, pendingVideos: 0, sent: 0, errors: 0, events: 0 }
        this.state.running = true
        this.state.lastStart = Date.now()
        this.state.phase = 'устройства'
        try {
            await this.refreshDevices(stats)
            this.state.phase = 'загрузка'
            await mapLimit(this.work, Math.max(1, Number(this.config.sync.parallel) || 2), (w) => this.processItem(w.it, w.dev, stats))
            this.work = []
            await this.store.flush()
            this.state.phase = 'telegram'
            await this.sendTelegram(stats)
            this.state.phase = 'чистка'
            await this.store.cleanup(this.config.sync)
            await this.store.flush()
            this.state.lastError = ''
            this.state.failingSince = 0
            this.state.lastOk = Date.now()
            const parts = [`новых событий ${stats.events}`, `новых снимков ${stats.newImages}`, `новых видео ${stats.newVideos}`]
            if (stats.pendingVideos) parts.push(`видео ждём из облака ${stats.pendingVideos}`)
            if (stats.sent) parts.push(`в Telegram ${stats.sent}`)
            if (stats.errors) parts.push(`ошибок ${stats.errors}`)
            this.log.info(`Синхронизация: ${parts.join(', ')}`)
        } catch (err) {
            this.state.lastError = errMessage(err)
            if (!this.state.failingSince) this.state.failingSince = Date.now()
            this.log.error(`Синхронизация не удалась: ${this.state.lastError}`)
        } finally {
            this.state.running = false
            this.state.phase = ''
            this.state.lastEnd = Date.now()
            this.state.lastStats = stats
        }
        await this.history.flush()
        if (this.health) await this.health.evaluate().catch((err) => this.log.error(`Проверка тревог: ${err.message}`))
        if (!this.state.lastError && !this.backfillState.done && !this.backfillState.running) {
            this.backfill().catch((err) => this.log.error(`Догрузка истории: ${err.message}`))
        }
    }

    /** С какого момента спрашивать события устройства: от прошлой успешной проверки или самого старого ждущего видео. */
    windowFrom(dev, nowSec) {
        const lastOk = Number(this.history.meta.lastOk?.[dev.deviceId]) || 0
        if (!lastOk) return nowSec - DAY
        let from = lastOk - 1800
        for (const it of this.store.items.values()) {
            if (it.deviceId === dev.deviceId && it.videoStatus === 'pending' && !it.purged && it.ts < from) from = it.ts
        }
        return Math.max(nowSec - 3 * DAY, Math.min(from, nowSec - 1800))
    }

    /** Отметить, что история устройства непрерывна с cover и проверена до at. */
    markCovered(devId, from, at) {
        const meta = this.history.meta
        meta.lastOk ??= {}
        meta.cover ??= {}
        const prev = Number(meta.lastOk[devId]) || 0
        // Окно стыкуется с прошлым — история непрерывна, иначе начинается заново
        if (!prev || from > prev || !meta.cover[devId]) meta.cover[devId] = from
        meta.lastOk[devId] = at
    }

    async fetchDetail(client, dev, now) {
        const detail = await client.getDeviceDetail(dev)
        const until = carePlusUntil(detail)
        dev.name = detail?.name || dev.name
        dev.carePlusUntil = until ? until.getTime() : 0
        dev.carePlus = Boolean(until && until.getTime() > now)
        dev.userId = detail?.user?.id ?? client.userId
        dev.firmware = detail?.firmware ?? ''
        dev.sn = detail?.sn ?? ''
        dev.detail = slimDetail(detail)
        dev.detailAt = now
        const pim = detail?.state?.pim
        if (pim === 0) dev.offlineSince ||= now
        else dev.offlineSince = 0
    }

    async refreshDevices(stats) {
        const client = this.getClient()
        const list = (await client.getDevices()).filter((d) => isCameraDevice(d.deviceType))
        try {
            this.pets = await client.getPets()
        } catch (err) {
            this.log.warn(`Питомцы не получены: ${errMessage(err)}`)
        }

        const now = Date.now()
        const nowSec = Math.floor(now / 1000)
        const seen = new Set()
        this.work = []
        for (const device of list) {
            const id = String(device.deviceId)
            seen.add(id)
            const dev = this.devices.get(id) ?? { lastEventTs: 0 }
            Object.assign(dev, device, { deviceId: id, kind: deviceKind(device.deviceType) })
            if (!dev.name) dev.name = device.deviceType.toUpperCase()
            try {
                await this.fetchDetail(client, dev, now)
                const ctx = { userId: dev.userId, carePlus: dev.carePlus, pets: this.pets }
                const from = this.windowFrom(dev, nowSec)
                const res = await client.getRecordsSince(device, from, nowSec)
                // У кормушки — массив суточных ответов (сегодня первым), у остальных — один массив событий
                const chunks = dev.kind === 'feeder' ? res : [res]
                if (dev.kind === 'feeder') dev.todayFeeds = todayFeeds(dev, res[0])

                const items = new Map()
                for (const chunk of chunks) {
                    stats.events += this.history.addMany(collectEvents(device, chunk, ctx).filter((e) => e.ts >= from))
                    for (const it of collectMedia(device, chunk, ctx)) items.set(`${it.eventType}:${it.eventId}`, it)
                }
                const cutoff = nowSec - DAY
                for (const it of items.values()) {
                    if (it.timestamp > dev.lastEventTs) dev.lastEventTs = it.timestamp
                    if (it.timestamp >= cutoff) this.work.push({ it, dev })
                }
                this.markCovered(id, from, nowSec)
                dev.error = ''
            } catch (err) {
                dev.error = errMessage(err)
                stats.errors++
                this.log.error(`${dev.name}: ${dev.error}`)
            }
            this.devices.set(id, dev)
        }
        for (const id of [...this.devices.keys()]) if (!seen.has(id)) this.devices.delete(id)
        stats.found = this.work.length
        if (!list.length) this.log.warn('На аккаунте нет устройств с камерой (D4H, D4SH, T5, T6, T7, W7H)')
    }

    /** Обновить одно устройство (после команды): детали и, у кормушки, сегодняшние кормления. */
    async refreshDevice(id) {
        const dev = this.getDevice(id)
        if (!dev) return null
        const client = this.getClient()
        await this.fetchDetail(client, dev, Date.now())
        if (dev.kind === 'feeder') dev.todayFeeds = todayFeeds(dev, await client.getRecords(dev))
        return dev
    }

    /** Один раз догрузить историю событий за BACKFILL_DAYS дней — для графиков и тревог. */
    async backfill() {
        const st = this.backfillState
        st.running = true
        st.error = ''
        const client = this.getClient()
        const nowSec = Math.floor(Date.now() / 1000)
        const from = nowSec - BACKFILL_DAYS * DAY
        let added = 0
        let failed = 0
        this.log.info(`Догружаю историю событий за ${BACKFILL_DAYS} дн. для статистики здоровья…`)
        try {
            for (const dev of [...this.devices.values()]) {
                try {
                    const res = await client.getRecordsSince(dev, from, nowSec)
                    const ctx = { userId: dev.userId, carePlus: dev.carePlus, pets: this.pets }
                    for (const chunk of dev.kind === 'feeder' ? res : [res]) added += this.history.addMany(collectEvents(dev, chunk, ctx))
                    const meta = this.history.meta
                    meta.cover ??= {}
                    // История стыкуется с текущей (догружали до «сейчас») — непрерывна с from
                    if (meta.cover[dev.deviceId]) meta.cover[dev.deviceId] = Math.min(meta.cover[dev.deviceId], from)
                } catch (err) {
                    failed++
                    this.log.warn(`История «${dev.name}» не догружена: ${errMessage(err)}`)
                }
                await sleep(500)
            }
            if (!failed) {
                this.history.meta.backfilledDays = BACKFILL_DAYS
                st.done = true
            } else st.error = 'не по всем устройствам'
            await this.history.flush()
            this.log.info(`История событий: добавлено ${added}${failed ? `, не получилось по устройствам: ${failed}` : ''}`)
        } finally {
            st.running = false
        }
        if (this.health) await this.health.evaluate().catch(() => null)
    }

    async processItem(it, dev, stats) {
        const client = this.getClient()
        const key = `${it.eventType}:${it.eventId}`
        const noVideoStatus = VIDEO_EVENTS.has(it.eventType) && !dev.carePlus ? 'no_care' : 'na'
        let rec = this.store.get(key)
        if (rec?.purged) return // удалено — не качаем заново
        if (!rec && MediaStore.isShortExpired({ eventType: it.eventType, ts: it.timestamp }, this.config.sync)) {
            // «Короткое» событие уже старше своего срока — сразу помечаем удалённым
            this.store.tombstone({ key, eventId: it.eventId, eventType: it.eventType, deviceId: dev.deviceId, ts: it.timestamp })
            return
        }
        if (!rec) {
            rec = {
                key,
                eventId: it.eventId,
                eventType: it.eventType,
                deviceId: dev.deviceId,
                deviceType: dev.deviceType,
                deviceName: dev.name,
                ts: it.timestamp,
                petId: it.petId || '',
                petName: it.petName || '',
                info: it.info || {},
                image: null,
                thumb: null,
                video: null,
                videoStatus: it.videoUrl ? 'pending' : noVideoStatus,
                videoTries: 0,
                bytes: 0,
                createdAt: Date.now(),
                tg: null,
            }
        } else {
            rec.deviceName = dev.name
            if (it.petName) rec.petName = it.petName
            if (it.petId) rec.petId = it.petId
            if (it.info) rec.info = { ...rec.info, ...Object.fromEntries(Object.entries(it.info).filter(([, v]) => v !== null && v !== undefined)) }
            // Появилась Care+ или ссылка на видео — пробуем снова
            if (it.videoUrl && !rec.video && ['no_care', 'na'].includes(rec.videoStatus)) rec.videoStatus = 'pending'
            // Care+ закончилась — видео уже не будет
            if (!it.videoUrl && rec.videoStatus === 'pending') rec.videoStatus = noVideoStatus
        }

        const day = ymd(new Date(rec.ts * 1000), this.config.petkit.timezone)
        const base = `${dev.deviceId}/${day}/${rec.ts}_${rec.eventType}_${shortHash(rec.eventId)}`
        const before = { image: rec.image, video: rec.video }

        // Снимок
        if (it.image && !rec.image) {
            try {
                const rel = `${base}.jpg`
                await writeFileAtomic(path.join(MEDIA_DIR, rel), await client.downloadImage(it))
                rec.image = rel
                stats.newImages++
                if (!rec.thumb) {
                    try {
                        await makeThumb(path.join(MEDIA_DIR, rel), path.join(MEDIA_DIR, `${base}.thumb.jpg`))
                        rec.thumb = `${base}.thumb.jpg`
                    } catch (err) {
                        this.log.warn(`Превью ${key} не сделано: ${err.message}`)
                    }
                }
            } catch (err) {
                stats.errors++
                this.log.warn(`Снимок ${dev.name} ${key}: ${errMessage(err)}`)
            }
        }

        // Видео
        if (it.videoUrl && !rec.video && rec.videoStatus === 'pending') {
            try {
                const v = await client.downloadVideo(it)
                if (v.status === 'none') {
                    const waitSec = Math.max(1, Number(this.config.sync.videoWaitHours) || 6) * 3600
                    if (Date.now() / 1000 - rec.ts > waitSec) rec.videoStatus = 'none'
                    else stats.pendingVideos++
                } else {
                    const raw = path.join(MEDIA_DIR, `${base}.src.${v.container === 'mp4' ? 'mp4' : 'ts'}`)
                    const rel = `${base}.mp4`
                    await writeFileAtomic(raw, v.data)
                    try {
                        const info = await remuxToMp4(raw, path.join(MEDIA_DIR, rel))
                        Object.assign(rec, { duration: info.duration, width: info.width, height: info.height, vcodec: info.vcodec })
                    } finally {
                        await fs.rm(raw, { force: true })
                    }
                    rec.video = rel
                    rec.videoStatus = 'ok'
                    stats.newVideos++
                    if (!rec.thumb) {
                        try {
                            await makeThumb(path.join(MEDIA_DIR, rel), path.join(MEDIA_DIR, `${base}.thumb.jpg`), { fromVideo: true })
                            rec.thumb = `${base}.thumb.jpg`
                        } catch (err) {
                            this.log.warn(`Превью видео ${key} не сделано: ${err.message}`)
                        }
                    }
                }
            } catch (err) {
                rec.videoTries = (rec.videoTries || 0) + 1
                if (rec.videoTries >= 5) rec.videoStatus = 'error'
                rec.videoError = errMessage(err)
                stats.errors++
                this.log.warn(`Видео ${dev.name} ${key} (попытка ${rec.videoTries}): ${rec.videoError}`)
            }
        }

        if (!rec.bytes || rec.image !== before.image || rec.video !== before.video) {
            rec.bytes = (await fileSize(rec.video)) + (await fileSize(rec.image)) + (await fileSize(rec.thumb))
        }
        this.store.upsert(rec)
    }

    // ---------- Telegram ----------

    /** Подходит ли запись под фильтры (без учёта «уже отправлено»). */
    matchesFilters(rec) {
        const cfg = this.config.telegram
        return Boolean(cfg.events?.[rec.eventType]) && cfg.devices?.[rec.deviceId] !== false
    }

    async sendTelegram(stats) {
        if (!this.telegram.ready) return
        const cfg = this.config.telegram
        const minTs = Math.max(Number(cfg.sendSince) || 0, Date.now() - 2 * DAY * 1000) / 1000
        const queue = [...this.store.items.values()]
            .filter((r) => !r.purged && !r.tg?.sent && (r.tg?.tries ?? 0) < 3 && r.ts >= minTs && this.matchesFilters(r))
            .sort((a, b) => a.ts - b.ts)

        for (const rec of queue) {
            if (!rec.video) {
                if (rec.videoStatus === 'pending') continue // ждём видео из облака
                const imageOnly = rec.videoStatus === 'na'
                if (!(rec.image || rec.thumb) || !(imageOnly || cfg.photoFallback)) continue
            }
            try {
                await this.telegram.sendItem(rec, buildCaption(rec, this.config.petkit.timezone))
                rec.tg = { sent: true, at: Date.now() }
                stats.sent++
            } catch (err) {
                rec.tg = { sent: false, tries: (rec.tg?.tries ?? 0) + 1, error: err.message }
                stats.errors++
                this.log.warn(`Telegram ${rec.key}: ${err.message}`)
            }
            this.store.upsert(rec)
        }
    }

    /** Отправка из панели вручную (без фильтров). */
    async sendToTelegram(key) {
        const rec = this.store.get(key)
        if (!rec || rec.purged) throw new Error('Запись не найдена')
        const cfg = this.config.telegram
        if (!cfg.token || !cfg.chatId) throw new Error('Сначала укажите токен бота и chat id')
        await this.telegram.sendItem(rec, buildCaption(rec, this.config.petkit.timezone))
        rec.tg = { sent: true, at: Date.now(), manual: true }
        this.store.upsert(rec)
    }
}
