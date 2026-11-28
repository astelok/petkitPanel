// Прямой эфир. Как в интеграции PetKit для Home Assistant:
//  1) GET {type}/start/live → channelId, rtcToken, rtmToken, appRtmUserId, devRtmUserId;
//  2) через Agora RTM (REST) камере уходит start_live, затем live_heartbeat каждые 0,5 с;
//  3) браузер подключается к каналу Agora через Agora Web SDK и показывает видео.
// Пока вкладка шлёт keepalive, сервер держит heartbeat; потом stop_live.

import axios from 'axios'
import crypto from 'node:crypto'
import { TEMP_CAMERA_TYPES, errMessage, sleep } from '../petkit.js'

export const AGORA_APP_ID = '244c49951296440cbc1e3b937bf5e410'
const RTM_HOSTS = ['https://api.agora.io', 'https://api.sd-rtn.com']
const HEARTBEAT_MS = 500
const IDLE_TIMEOUT_MS = 20_000
const RTM_REFRESH_MS = 20 * 60_000
const SENT = ['message_sent', 'message_delivered']

const feedReady = (f) => Boolean(f?.channelId && f?.rtcToken && f?.rtmToken && f?.appRtmUserId && f?.devRtmUserId)

function rtcUid(feed, fallback) {
    if (feed.uid) return Number(feed.uid)
    const n = Number(String(feed.appRtmUserId).split('_')[1])
    return Number.isFinite(n) && n > 0 ? n : Number(fallback) || 0
}

class RtmSignal {
    constructor(feed) {
        this.feed = feed
        this.host = 0
        this.http = axios.create({ timeout: 10_000, validateStatus: () => true })
    }

    async send(message, { waitAck = false, ok = SENT } = {}) {
        const f = this.feed
        const body = {
            destination: f.devRtmUserId,
            enable_offline_messaging: false,
            enable_historical_messaging: false,
            payload: JSON.stringify(message),
        }
        const headers = {
            'Content-Type': 'application/json',
            'x-agora-token': f.rtmToken,
            'x-agora-uid': f.appRtmUserId,
            Authorization: `agora token=${f.rtmToken}`,
        }
        let lastErr
        for (let i = 0; i < RTM_HOSTS.length; i++) {
            const idx = (this.host + i) % RTM_HOSTS.length
            const url = `${RTM_HOSTS[idx]}/dev/v2/project/${AGORA_APP_ID}/rtm/users/${encodeURIComponent(f.appRtmUserId)}/peer_messages${waitAck ? '?wait_for_ack=true' : ''}`
            try {
                const res = await this.http.post(url, body, { headers })
                const d = res.data ?? {}
                if (res.status === 200 && d.result === 'success' && ok.includes(d.code)) {
                    this.host = idx
                    return d.code
                }
                lastErr = new Error(`RTM ${message.cmd}: HTTP ${res.status} ${d.code || d.message || ''}`.trim())
            } catch (err) {
                lastErr = new Error(`RTM ${message.cmd}: ${err.code || err.message}`)
            }
        }
        throw lastErr
    }
}

class LiveSession {
    constructor(manager, dev, feed) {
        this.manager = manager
        this.dev = dev
        this.feed = feed
        this.uid = rtcUid(feed, dev.userId)
        this.sid = crypto.randomUUID()
        this.rtm = new RtmSignal(feed)
        this.lastSeen = Date.now()
        this.startedAt = Date.now()
        this.fails = 0
        this.inFlight = false
        this.closed = false
        this.closeReason = ''
    }

    info() {
        return {
            sid: this.sid,
            deviceId: this.dev.deviceId,
            appId: AGORA_APP_ID,
            channel: this.feed.channelId,
            token: this.feed.rtcToken,
            uid: this.uid,
            startedAt: this.startedAt,
        }
    }

    async begin() {
        let lastErr
        for (let attempt = 1; attempt <= 5; attempt++) {
            try {
                await this.rtm.send({ cmd: 'start_live', payload: { isSD: 0 } }, { waitAck: true })
                lastErr = null
                break
            } catch (err) {
                lastErr = err
                await sleep(1000)
            }
        }
        if (lastErr) throw lastErr
        this.hbTimer = setInterval(() => this.beat(), HEARTBEAT_MS)
        this.refreshTimer = setInterval(() => this.refresh(), RTM_REFRESH_MS)
    }

    async beat() {
        if (this.inFlight || this.closed) return
        if (Date.now() - this.lastSeen > IDLE_TIMEOUT_MS) {
            this.manager.close(this, 'зритель ушёл')
            return
        }
        this.inFlight = true
        try {
            await this.rtm.send({ cmd: 'live_heartbeat', payload: { isSD: 0 } })
            this.fails = 0
        } catch (err) {
            if (++this.fails >= 10) this.manager.close(this, `камера не отвечает (${err.message})`)
        } finally {
            this.inFlight = false
        }
    }

    /** Свежие токены (RTM для heartbeat, RTC — для браузера, если канал тот же). */
    async refresh() {
        try {
            const f = await this.manager.sync.getClient().getLiveFeed(this.dev)
            if (!feedReady(f)) return false
            const sameChannel = f.channelId === this.feed.channelId
            this.feed = f
            this.rtm.feed = f
            this.uid = rtcUid(f, this.dev.userId)
            return sameChannel
        } catch (err) {
            this.manager.log.warn(`Эфир ${this.dev.name}: токены не обновлены: ${errMessage(err)}`)
            return false
        }
    }

    async dispose() {
        this.closed = true
        clearInterval(this.hbTimer)
        clearInterval(this.refreshTimer)
        try {
            await this.rtm.send({ cmd: 'stop_live' }, { ok: [...SENT, 'message_offline'] })
        } catch {
            // камера сама прекратит эфир без heartbeat
        }
    }
}

export class LiveManager {
    constructor({ sync, log }) {
        this.sync = sync
        this.log = log
        this.sessions = new Map() // deviceId → LiveSession
        this.starting = new Map() // deviceId → Promise
    }

    async start(deviceId) {
        const id = String(deviceId)
        const existing = this.sessions.get(id)
        if (existing && !existing.closed) {
            existing.lastSeen = Date.now()
            return existing.info()
        }
        if (this.starting.has(id)) return this.starting.get(id)
        const p = this.doStart(id).finally(() => this.starting.delete(id))
        this.starting.set(id, p)
        return p
    }

    async doStart(id) {
        const dev = this.sync.getDevice(id)
        if (!dev) throw new Error('Устройство не найдено (дождитесь первой синхронизации)')
        const client = this.sync.getClient()

        let feed = await client.getLiveFeed(dev)
        if (!feedReady(feed) && TEMP_CAMERA_TYPES.includes(dev.deviceType)) {
            this.log.info(`Эфир ${dev.name}: камера закрыта — временно открываю`)
            try {
                await client.openCameraTemporarily(dev)
            } catch (err) {
                this.log.warn(`Эфир ${dev.name}: temporary/open/camera: ${errMessage(err)}`)
            }
            await sleep(3000)
            feed = await client.getLiveFeed(dev)
        }
        if (!feedReady(feed)) throw new Error('PetKit не выдал данные для эфира: камера выключена (приватность) или устройство не в сети')

        const s = new LiveSession(this, dev, feed)
        try {
            await s.begin()
        } catch (err) {
            await s.dispose()
            throw new Error(`Камера не приняла команду эфира: ${err.message}`)
        }
        this.sessions.set(id, s)
        this.log.info(`Эфир ${dev.name}: начат`)
        return s.info()
    }

    bySid(sid) {
        for (const s of this.sessions.values()) if (s.sid === sid) return s
        return null
    }

    keepalive(sid) {
        const s = this.bySid(sid)
        if (!s || s.closed) return { ok: false, error: s?.closeReason || 'Эфир закрыт' }
        s.lastSeen = Date.now()
        return { ok: true }
    }

    /** Новый RTC-токен для браузера (по событию token-privilege-will-expire). */
    async renew(sid) {
        const s = this.bySid(sid)
        if (!s || s.closed) throw new Error('Эфир закрыт')
        s.lastSeen = Date.now()
        const sameChannel = await s.refresh()
        return { ...s.info(), sameChannel }
    }

    async close(s, reason) {
        if (s.closed) return
        s.closeReason = reason
        if (this.sessions.get(String(s.dev.deviceId)) === s) this.sessions.delete(String(s.dev.deviceId))
        this.log.info(`Эфир ${s.dev.name}: остановлен — ${reason}`)
        await s.dispose()
    }

    async stop(sid) {
        const s = this.bySid(sid)
        if (s) await this.close(s, 'остановлен в панели')
    }

    async stopAll() {
        await Promise.all([...this.sessions.values()].map((s) => this.close(s, 'панель выключается')))
    }

    activeIds() {
        return [...this.sessions.keys()]
    }
}
