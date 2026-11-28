// Telegram Bot API через axios. Отправка строго по очереди, с паузой и учётом 429.

import axios from 'axios'
import fs from 'node:fs'
import path from 'node:path'
import { EVENT_TYPES, MEDIA_DIR } from './config.js'
import { sleep } from '../petkit.js'

const API = 'https://api.telegram.org'
const MAX_UPLOAD = 49 * 1024 * 1024 // лимит Bot API на загрузку — 50 МБ

export const escapeHtml = (s) => String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

function fmtDuration(sec) {
    sec = Math.round(Number(sec) || 0)
    if (sec <= 0) return ''
    const m = Math.floor(sec / 60)
    const s = sec % 60
    return m ? `${m} мин${s ? ` ${s} с` : ''}` : `${s} с`
}

/** Подпись к видео/снимку. */
export function buildCaption(item, timezone) {
    const ev = EVENT_TYPES[item.eventType] ?? { label: item.eventType, icon: '📹' }
    const when = new Intl.DateTimeFormat('ru-RU', {
        timeZone: timezone || 'UTC',
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
    }).format(new Date(item.ts * 1000))
    const lines = [`${ev.icon} <b>${escapeHtml(ev.label)}</b>`, `${escapeHtml(item.deviceName || item.deviceType?.toUpperCase() || 'Устройство')} · ${when}`]
    const extra = []
    if (item.petName) extra.push(`🐱 ${escapeHtml(item.petName)}`)
    if (item.info?.weightG > 0) extra.push(`⚖️ ${(item.info.weightG / 1000).toFixed(2)} кг`)
    if (item.info?.durationSec > 0) extra.push(`⏱ ${fmtDuration(item.info.durationSec)}`)
    if (item.info?.amount > 0 && item.eventType === 'feed') extra.push(`🥣 ${item.info.amount} г`)
    if (extra.length) lines.push(extra.join(' · '))
    return lines.join('\n')
}

export class Telegram {
    constructor(config, log) {
        this.config = config
        this.log = log
        this.queue = Promise.resolve()
        this.http = axios.create({ timeout: 120_000, maxBodyLength: Infinity, maxContentLength: Infinity, validateStatus: () => true })
    }

    get cfg() {
        return this.config.telegram
    }

    get ready() {
        return Boolean(this.cfg.enabled && this.cfg.token && this.cfg.chatId)
    }

    /** Вызов метода Bot API. Токен в ошибки и лог не попадает. */
    async call(method, payload, { token = this.cfg.token, timeout } = {}) {
        if (!token) throw new Error('Не задан токен бота')
        for (let attempt = 1; ; attempt++) {
            let res
            try {
                res = await this.http.post(`${API}/bot${token}/${method}`, payload, timeout ? { timeout } : undefined)
            } catch (err) {
                const reason = err.code || err.message
                if (attempt < 3) {
                    await sleep(3000 * attempt)
                    continue
                }
                throw new Error(`Telegram ${method}: нет связи (${reason})`)
            }
            if (res.data?.ok) return res.data.result
            const retry = Number(res.data?.parameters?.retry_after ?? 0)
            if (res.status === 429 && retry && attempt < 4) {
                await sleep((retry + 1) * 1000)
                continue
            }
            throw new Error(`Telegram ${method}: ${res.data?.description || `HTTP ${res.status}`}`)
        }
    }

    /** Ставит отправку в общую очередь, между отправками пауза 1,2 с. */
    enqueue(fn) {
        const p = this.queue.then(fn)
        this.queue = p.catch(() => null).then(() => sleep(1200)) // ошибка отправки не должна ломать очередь
        return p
    }

    sendMessage(text, { chatId = this.cfg.chatId, token } = {}) {
        return this.enqueue(() => this.call('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML' }, { token }))
    }

    async fileBlob(rel, type) {
        return fs.openAsBlob(path.join(MEDIA_DIR, rel), { type })
    }

    /** Отправить запись: видео, если есть и влезает в лимит, иначе снимок. */
    sendItem(item, caption) {
        return this.enqueue(async () => {
            const chatId = this.cfg.chatId
            if (item.video) {
                const size = fs.statSync(path.join(MEDIA_DIR, item.video)).size
                if (size <= MAX_UPLOAD) {
                    const form = new FormData()
                    form.append('chat_id', String(chatId))
                    form.append('caption', caption)
                    form.append('parse_mode', 'HTML')
                    form.append('supports_streaming', 'true')
                    if (item.duration) form.append('duration', String(item.duration))
                    if (item.width && item.height) {
                        form.append('width', String(item.width))
                        form.append('height', String(item.height))
                    }
                    form.append('video', await this.fileBlob(item.video, 'video/mp4'), path.basename(item.video))
                    return this.call('sendVideo', form, { timeout: 300_000 })
                }
                caption += `\n⚠️ Видео ${(size / 1024 ** 2).toFixed(0)} МБ — больше лимита Telegram, оно есть в панели`
            }
            const photo = item.image || item.thumb
            if (!photo) throw new Error('Нет файла для отправки')
            const form = new FormData()
            form.append('chat_id', String(chatId))
            form.append('caption', caption)
            form.append('parse_mode', 'HTML')
            form.append('photo', await this.fileBlob(photo, 'image/jpeg'), path.basename(photo))
            return this.call('sendPhoto', form)
        })
    }

    /** Чаты, недавно писавшие боту (для выбора chat id). */
    async findChats(token = this.cfg.token) {
        const updates = await this.call('getUpdates', { limit: 100, allowed_updates: ['message', 'channel_post', 'my_chat_member'] }, { token, timeout: 20_000 })
        const chats = new Map()
        for (const u of updates ?? []) {
            const chat = u.message?.chat || u.channel_post?.chat || u.my_chat_member?.chat
            if (!chat) continue
            const title = chat.title || [chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || String(chat.id)
            chats.set(String(chat.id), { id: String(chat.id), title, type: chat.type, username: chat.username || '' })
        }
        return [...chats.values()]
    }

    async botInfo(token = this.cfg.token) {
        return this.call('getMe', {}, { token, timeout: 15_000 })
    }
}
