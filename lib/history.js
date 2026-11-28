// История событий для статистики здоровья: data/history.json.
// Хранит компактные события всех типов (не только с медиа) и не зависит от удаления записей.

import fs from 'node:fs/promises'
import path from 'node:path'
import { DATA_DIR } from './config.js'
import { log } from './log.js'

const FILE = path.join(DATA_DIR, 'history.json')
const KEEP_DAYS = 120

export class History {
    constructor() {
        this.events = new Map() // k → { k, ts, dev, t, pet?, w?, d?, a1?, a2?, src? }
        this.meta = { backfilledDays: 0 }
        this.saveTimer = null
        this.saving = Promise.resolve()
    }

    async load() {
        try {
            const data = JSON.parse(await fs.readFile(FILE, 'utf8'))
            for (const ev of data.events ?? []) this.events.set(ev.k, ev)
            this.meta = { ...this.meta, ...data.meta }
        } catch (err) {
            if (err.code !== 'ENOENT') log.warn(`История событий не прочитана (${err.message}) — начинаю с пустой`)
        }
        return this
    }

    /** Добавить события; возвращает, сколько новых. */
    addMany(list) {
        let added = 0
        for (const ev of list) {
            const old = this.events.get(ev.k)
            if (!old) added++
            else if (JSON.stringify(old) === JSON.stringify(ev)) continue
            this.events.set(ev.k, ev)
        }
        this.scheduleSave()
        return added
    }

    /** События за [from, to) в секундах, по возрастанию времени. */
    range(from, to = Infinity, filter = () => true) {
        const out = []
        for (const ev of this.events.values()) if (ev.ts >= from && ev.ts < to && filter(ev)) out.push(ev)
        return out.sort((a, b) => a.ts - b.ts)
    }

    /** Последнее событие под фильтр. */
    last(filter) {
        let best = null
        for (const ev of this.events.values()) if (filter(ev) && (!best || ev.ts > best.ts)) best = ev
        return best
    }

    prune() {
        const cutoff = Date.now() / 1000 - KEEP_DAYS * 86400
        for (const [k, ev] of this.events) if (ev.ts < cutoff) this.events.delete(k)
    }

    scheduleSave() {
        if (this.saveTimer) return
        this.saveTimer = setTimeout(() => {
            this.saveTimer = null
            this.flush()
        }, 2000)
    }

    flush() {
        this.prune()
        const data = JSON.stringify({ meta: this.meta, events: [...this.events.values()] })
        this.saving = this.saving
            .then(async () => {
                const tmp = `${FILE}.part`
                await fs.writeFile(tmp, data)
                await fs.rename(tmp, FILE)
            })
            .catch((err) => log.error(`Не сохранена история событий: ${err.message}`))
        return this.saving
    }
}
