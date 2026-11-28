// Индекс скачанных событий: data/media.json. Файлы — в data/media/<deviceId>/<YYYYMMDD>/.

import fs from 'node:fs/promises'
import path from 'node:path'
import { DATA_DIR, MEDIA_DIR } from './config.js'
import { log } from './log.js'

const INDEX_FILE = path.join(DATA_DIR, 'media.json')

export class MediaStore {
    constructor() {
        this.items = new Map()
        this.saveTimer = null
        this.saving = Promise.resolve()
    }

    async load() {
        try {
            const arr = JSON.parse(await fs.readFile(INDEX_FILE, 'utf8'))
            for (const it of arr) this.items.set(it.key, it)
        } catch (err) {
            if (err.code !== 'ENOENT') log.warn(`Индекс записей не прочитан (${err.message}) — начинаю с пустого`)
        }
        return this
    }

    get(key) {
        return this.items.get(key)
    }

    upsert(item) {
        this.items.set(item.key, item)
        this.scheduleSave()
        return item
    }

    scheduleSave() {
        if (this.saveTimer) return
        this.saveTimer = setTimeout(() => {
            this.saveTimer = null
            this.flush()
        }, 1000)
    }

    flush() {
        const data = JSON.stringify([...this.items.values()])
        this.saving = this.saving
            .then(async () => {
                const tmp = `${INDEX_FILE}.part`
                await fs.writeFile(tmp, data)
                await fs.rename(tmp, INDEX_FILE)
            })
            .catch((err) => log.error(`Не сохранён индекс записей: ${err.message}`))
        return this.saving
    }

    /** Записи с файлами, новые сверху. from/to — секунды. */
    list({ deviceId, type, from, to, hasVideo, limit = 60, offset = 0 } = {}) {
        let arr = [...this.items.values()].filter((it) => it.image || it.video)
        if (deviceId) arr = arr.filter((it) => String(it.deviceId) === String(deviceId))
        if (type) arr = arr.filter((it) => it.eventType === type)
        if (from) arr = arr.filter((it) => it.ts >= from)
        if (to) arr = arr.filter((it) => it.ts < to)
        if (hasVideo) arr = arr.filter((it) => it.video)
        arr.sort((a, b) => b.ts - a.ts || a.key.localeCompare(b.key))
        return { total: arr.length, items: arr.slice(offset, offset + limit) }
    }

    latestImage(deviceId) {
        let best = null
        for (const it of this.items.values()) {
            if (String(it.deviceId) !== String(deviceId) || !(it.thumb || it.image)) continue
            if (!best || it.ts > best.ts) best = it
        }
        return best
    }

    stats() {
        let total = 0
        let videos = 0
        let images = 0
        let bytes = 0
        for (const it of this.items.values()) {
            if (it.video || it.image) total++
            if (it.video) videos++
            if (it.image) images++
            bytes += it.bytes || 0
        }
        return { total, videos, images, bytes }
    }

    /**
     * Удалить файлы записи. Пока событие может снова прийти с синхронизацией (окно — сутки),
     * в индексе остаётся «надгробие» purged, чтобы его не скачать заново.
     */
    async remove(key) {
        const it = this.items.get(key)
        if (!it) return false
        for (const f of [it.video, it.image, it.thumb]) {
            if (f) await fs.rm(path.join(MEDIA_DIR, f), { force: true })
        }
        if (it.ts > Date.now() / 1000 - TOMBSTONE_SEC) {
            this.items.set(key, { key, eventId: it.eventId, eventType: it.eventType, deviceId: it.deviceId, ts: it.ts, purged: true })
        } else {
            this.items.delete(key)
        }
        this.scheduleSave()
        return true
    }

    /** Отметить событие удалённым, не скачивая (например, «короткое» событие старше своего срока). */
    tombstone(it) {
        this.items.set(it.key, { key: it.key, eventId: it.eventId, eventType: it.eventType, deviceId: it.deviceId, ts: it.ts, purged: true })
        this.scheduleSave()
    }

    /** Срок «коротких» событий истёк: shortEvents[eventType] и старше shortHours. */
    static isShortExpired(it, { shortHours, shortEvents }, now = Date.now() / 1000) {
        const hours = Number(shortHours) || 0
        return Boolean(hours > 0 && shortEvents?.[it.eventType] && it.ts < now - hours * 3600)
    }

    /**
     * Чистка: «короткие» события старше shortHours, всё старше retentionDays и, если свободного
     * места меньше minFreeGb, — самые старые. Записи без файлов (видео так и не появилось)
     * храним только для учёта, тоже по сроку.
     */
    async cleanup(cfg) {
        const now = Date.now() / 1000
        const cutoff = now - Math.max(1, Number(cfg.retentionDays) || 30) * 86400
        let removed = 0
        let short = 0
        for (const it of [...this.items.values()]) {
            if (it.purged) {
                if (it.ts < now - TOMBSTONE_SEC) this.items.delete(it.key)
                continue
            }
            if (it.ts < cutoff) {
                await this.remove(it.key)
                removed++
            } else if (MediaStore.isShortExpired(it, cfg, now)) {
                await this.remove(it.key)
                short++
            }
        }
        const minFree = Math.max(0.2, Number(cfg.minFreeGb) || 0.5) * 1024 ** 3
        let free = await freeBytes()
        if (free !== null && free < minFree) {
            const sorted = [...this.items.values()].filter((it) => it.video || it.image).sort((a, b) => a.ts - b.ts)
            let freed = 0
            for (const it of sorted) {
                if (free >= minFree) break
                free += it.bytes || 0
                await this.remove(it.key)
                freed++
            }
            log.warn(`Мало места на диске — удалены самые старые записи: ${freed}`)
        }
        await removeEmptyDirs(MEDIA_DIR)
        if (removed) log.info(`Чистка: удалено записей старше ${cfg.retentionDays} дн.: ${removed}`)
        if (short) log.info(`Чистка: удалено частых событий старше ${cfg.shortHours} ч: ${short}`)
        return removed + short
    }
}

/** Сколько держать «надгробие»: окно синхронизации сутки плюс запас. */
const TOMBSTONE_SEC = 3 * 86400

export async function freeBytes() {
    try {
        const s = await fs.statfs(DATA_DIR)
        return s.bavail * s.bsize
    } catch {
        return null
    }
}

export async function diskInfo() {
    try {
        const s = await fs.statfs(DATA_DIR)
        return { free: s.bavail * s.bsize, total: s.blocks * s.bsize }
    } catch {
        return null
    }
}

async function removeEmptyDirs(dir, isRoot = true) {
    let entries
    try {
        entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
        return
    }
    for (const e of entries) {
        if (e.isDirectory()) await removeEmptyDirs(path.join(dir, e.name), false)
    }
    if (!isRoot) {
        try {
            await fs.rmdir(dir) // удалится только пустая
        } catch {
            // не пустая
        }
    }
}
