// Веб-панель: HTTPS (самоподписанный сертификат из data/tls), вход по паролю,
// API для фронта, отдача записей с поддержкой Range (перемотка видео).

import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import { createRequire } from 'node:module'
import path from 'node:path'
import { dayStartSec, errMessage } from '../petkit.js'
import { APP_DIR, DATA_DIR, EVENT_TYPES, MEDIA_DIR, hashPassword, verifyPassword } from './config.js'
import { ACTIONS, ControlError, FEED_LIMITS, availableActions, backupPlan, mealsToPlan, planToMeals } from './control.js'
import { ffmpegVersion } from './ffmpeg.js'
import { recentLogs } from './log.js'
import { deviceStatus, isDualHopper } from './status.js'
import { diskInfo } from './store.js'

const PUBLIC_DIR = path.join(APP_DIR, 'public')
const LIVE_DIR = path.join(DATA_DIR, 'live')
const COOKIE = 'pk_session'
const SESSION_DAYS = 30
const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.mp4': 'video/mp4',
    '.json': 'application/json',
    '.webmanifest': 'application/manifest+json',
    '.ico': 'image/x-icon',
}

const require = createRequire(import.meta.url)
function agoraSdkPath() {
    try {
        return require.resolve('agora-rtc-sdk-ng')
    } catch {
        return null
    }
}

// ---------- Мелочи HTTP ----------

class HttpError extends Error {
    constructor(status, message) {
        super(message)
        this.status = status
    }
}

function send(res, status, body, headers = {}) {
    const isBuf = Buffer.isBuffer(body)
    const data = isBuf || typeof body === 'string' ? body : JSON.stringify(body)
    res.writeHead(status, {
        'Content-Type': isBuf ? 'application/octet-stream' : typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...headers,
    })
    res.end(data)
}

function readBody(req, limit = 1024 * 1024) {
    return new Promise((resolve, reject) => {
        const chunks = []
        let size = 0
        req.on('data', (c) => {
            size += c.length
            if (size > limit) {
                reject(new HttpError(413, 'Слишком большой запрос'))
                req.destroy()
                return
            }
            chunks.push(c)
        })
        req.on('end', () => resolve(Buffer.concat(chunks)))
        req.on('error', reject)
    })
}

async function readJson(req) {
    const buf = await readBody(req)
    if (!buf.length) return {}
    try {
        return JSON.parse(buf.toString('utf8'))
    } catch {
        throw new HttpError(400, 'Неверный JSON')
    }
}

function parseCookies(req) {
    const out = {}
    for (const part of String(req.headers.cookie ?? '').split(';')) {
        const i = part.indexOf('=')
        if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim())
    }
    return out
}

const clientIp = (req) => req.socket.remoteAddress?.replace(/^::ffff:/, '') ?? ''

/** Файл с поддержкой Range. root — каталог, за пределы которого выходить нельзя. */
async function sendFile(req, res, root, rel, { cache = 'private, max-age=3600', download = false } = {}) {
    const file = path.resolve(root, rel)
    if (!file.startsWith(path.resolve(root) + path.sep)) throw new HttpError(403, 'Нельзя')
    let st
    try {
        st = await fsp.stat(file)
    } catch {
        throw new HttpError(404, 'Файл не найден')
    }
    if (!st.isFile()) throw new HttpError(404, 'Файл не найден')
    const type = MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream'
    const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': cache, 'Last-Modified': st.mtime.toUTCString() }
    if (download) headers['Content-Disposition'] = `attachment; filename="${path.basename(file)}"`

    const range = String(req.headers.range ?? '').match(/^bytes=(\d*)-(\d*)$/)
    if (range && (range[1] || range[2])) {
        let start = range[1] ? Number(range[1]) : st.size - Number(range[2])
        let end = range[1] && range[2] ? Number(range[2]) : st.size - 1
        start = Math.max(0, start)
        end = Math.min(st.size - 1, end)
        if (start > end) {
            res.writeHead(416, { 'Content-Range': `bytes */${st.size}` })
            res.end()
            return
        }
        res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 })
        if (req.method === 'HEAD') return res.end()
        fs.createReadStream(file, { start, end }).pipe(res)
        return
    }
    res.writeHead(200, { ...headers, 'Content-Length': st.size })
    if (req.method === 'HEAD') return res.end()
    fs.createReadStream(file).pipe(res)
}

// ---------- Сессии и защита от перебора ----------

function makeToken(secret, passwordHash) {
    const exp = Date.now() + SESSION_DAYS * 86400_000
    const nonce = crypto.randomBytes(8).toString('hex')
    const payload = `${exp}.${nonce}`
    // Хеш пароля в подписи: смена пароля разлогинивает всех
    const sig = crypto.createHmac('sha256', secret).update(`${payload}.${passwordHash}`).digest('base64url')
    return `${payload}.${sig}`
}

function checkToken(token, secret, passwordHash) {
    const [exp, nonce, sig] = String(token ?? '').split('.')
    if (!exp || !nonce || !sig || Number(exp) < Date.now()) return false
    const expected = crypto.createHmac('sha256', secret).update(`${exp}.${nonce}.${passwordHash}`).digest('base64url')
    const a = Buffer.from(sig)
    const b = Buffer.from(expected)
    return a.length === b.length && crypto.timingSafeEqual(a, b)
}

const loginFails = new Map() // ip → { count, until }
function loginBlocked(ip) {
    const f = loginFails.get(ip)
    return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 60_000) : 0
}
function loginFailed(ip) {
    const f = loginFails.get(ip) ?? { count: 0, until: 0 }
    f.count++
    if (f.count >= 5) {
        f.until = Date.now() + 15 * 60_000
        f.count = 0
    }
    loginFails.set(ip, f)
}

// ---------- Представление данных для фронта ----------

function publicRecord(r) {
    return {
        key: r.key,
        eventType: r.eventType,
        deviceId: r.deviceId,
        deviceType: r.deviceType,
        deviceName: r.deviceName,
        ts: r.ts,
        petName: r.petName,
        info: r.info,
        image: r.image ? `/media/${r.image}` : null,
        thumb: r.thumb ? `/media/${r.thumb}` : r.image ? `/media/${r.image}` : null,
        video: r.video ? `/media/${r.video}` : null,
        videoStatus: r.videoStatus,
        duration: r.duration || 0,
        bytes: r.bytes || 0,
        tg: r.tg ? { sent: Boolean(r.tg.sent), error: r.tg.error || '' } : null,
    }
}

function settingsView(config) {
    const c = config.data
    return {
        petkit: { username: c.petkit.username, hasPassword: Boolean(c.petkit.password), region: c.petkit.region, timezone: c.petkit.timezone },
        sync: { ...c.sync },
        health: { ...c.health },
        telegram: {
            enabled: c.telegram.enabled,
            hasToken: Boolean(c.telegram.token),
            tokenHint: c.telegram.token ? `${c.telegram.token.split(':')[0]}:••••` : '',
            chatId: c.telegram.chatId,
            events: c.telegram.events,
            devices: c.telegram.devices,
            photoFallback: c.telegram.photoFallback,
            sendSince: c.telegram.sendSince,
        },
        eventTypes: EVENT_TYPES,
    }
}

const clampNum = (v, min, max, def) => {
    const n = Number(v)
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def
}

// ---------- Сервер ----------

/** Кормушка в виде для окна «Кормление». */
function feedingView(dev) {
    const dual = isDualHopper(dev.deviceType)
    const s = dev.detail?.settings ?? {}
    return {
        dual,
        hoppers: dual ? [s.bucketName1 || 'Бункер 1', s.bucketName2 || 'Бункер 2'] : ['Корм'],
        ...planToMeals(dev),
        today: dev.todayFeeds ?? [],
        limits: FEED_LIMITS,
    }
}

export function startWeb({ config, store, sync, live, telegram, health, log }) {
    /** Команда устройству: выполнить, записать в журнал, через несколько секунд перечитать состояние. */
    async function deviceCommand(id, label, fn) {
        const dev = sync.getDevice(id)
        if (!dev) throw new HttpError(404, 'Нет такого устройства')
        try {
            await fn(sync.getClient(), dev)
        } catch (err) {
            if (err instanceof ControlError) throw new HttpError(400, err.message)
            log.warn(`«${dev.name}»: ${label} — ошибка: ${errMessage(err)}`)
            throw new HttpError(502, `PetKit: ${errMessage(err)}`)
        }
        log.info(`«${dev.name}»: ${label} — отправлено`)
        for (const ms of [4000, 15000]) {
            setTimeout(() => sync.refreshDevice(id).catch((err) => log.debug(`Обновление «${dev.name}»: ${errMessage(err)}`)), ms)
        }
        return dev
    }

    const agoraFile = agoraSdkPath()
    if (!agoraFile) log.warn('Пакет agora-rtc-sdk-ng не установлен — прямой эфир в панели работать не будет')
    let ffmpegInfo = ''
    ffmpegVersion()
        .then((v) => {
            ffmpegInfo = v
            log.info(`ffmpeg: ${v}`)
        })
        .catch((err) => log.error(`ffmpeg не запускается: ${err.message}`))

    const authed = (req) => checkToken(parseCookies(req)[COOKIE], config.panel.sessionSecret, config.panel.passwordHash)

    const cookieHeader = (value, maxAgeSec, secure) =>
        `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`

    async function handleApi(req, res, url, secure) {
        const p = url.pathname
        const m = req.method

        if (p === '/api/login' && m === 'POST') {
            const ip = clientIp(req)
            const wait = loginBlocked(ip)
            if (wait) throw new HttpError(429, `Слишком много попыток, подождите ${wait} мин`)
            const { password } = await readJson(req)
            if (!verifyPassword(password, config.panel.passwordHash)) {
                loginFailed(ip)
                log.warn(`Неверный пароль панели с ${ip}`)
                throw new HttpError(401, 'Неверный пароль')
            }
            loginFails.delete(ip)
            log.info(`Вход в панель с ${ip}`)
            const token = makeToken(config.panel.sessionSecret, config.panel.passwordHash)
            return send(res, 200, { ok: true }, { 'Set-Cookie': cookieHeader(token, SESSION_DAYS * 86400, secure) })
        }
        if (p === '/api/logout' && m === 'POST') {
            return send(res, 200, { ok: true }, { 'Set-Cookie': cookieHeader('', 0, secure) })
        }
        if (!authed(req)) throw new HttpError(401, 'Нужен вход')
        // Защита от CSRF: изменяющие запросы — только с нашим заголовком.
        // Исключение — stop-beacon: sendBeacon при закрытии вкладки заголовков не шлёт, а остановка эфира безвредна
        if (m !== 'GET' && m !== 'HEAD' && req.headers['x-panel'] !== '1' && p !== '/api/live/stop-beacon') {
            throw new HttpError(403, 'Нет заголовка X-Panel')
        }

        // --- Состояние ---
        if (p === '/api/state' && m === 'GET') {
            const devices = [...sync.devices.values()].map((d) => {
                const latest = store.latestImage(d.deviceId)
                let liveShot = 0
                try {
                    liveShot = fs.statSync(path.join(LIVE_DIR, `${d.deviceId}.jpg`)).mtimeMs
                } catch {
                    // снимка эфира ещё нет
                }
                const st = deviceStatus(d)
                return {
                    deviceId: d.deviceId,
                    deviceType: d.deviceType,
                    kind: d.kind,
                    name: d.name,
                    carePlus: d.carePlus,
                    carePlusUntil: d.carePlusUntil,
                    lastEventTs: d.lastEventTs,
                    error: d.error,
                    online: st.online,
                    busy: st.busy,
                    chips: st.chips,
                    actions: availableActions(d),
                    canFeed: d.kind === 'feeder' && Boolean(d.detail),
                    live: live.activeIds().includes(d.deviceId),
                    preview: liveShot > (latest?.ts ?? 0) * 1000 ? `/api/devices/${d.deviceId}/live.jpg?t=${Math.floor(liveShot)}` : latest ? `/media/${latest.thumb || latest.image}` : null,
                    previewTs: Math.max(liveShot / 1000, latest?.ts ?? 0),
                }
            })
            return send(res, 200, {
                devices,
                sync: sync.state,
                syncIntervalMin: config.sync.intervalMin,
                store: store.stats(),
                disk: await diskInfo(),
                ffmpeg: ffmpegInfo,
                agora: Boolean(agoraFile),
                telegram: { ready: telegram.ready },
                timezone: config.petkit.timezone,
                petkitConfigured: Boolean(config.petkit.username && config.petkit.password),
                alerts: health.alertList(),
            })
        }
        if (p === '/api/health' && m === 'GET') {
            return send(res, 200, health.summary())
        }
        if (p === '/api/sync' && m === 'POST') {
            return send(res, 200, { ok: sync.runNow() })
        }
        if (p === '/api/logs' && m === 'GET') {
            return send(res, 200, recentLogs(Number(url.searchParams.get('after')) || 0))
        }

        // --- Записи ---
        if (p === '/api/media' && m === 'GET') {
            const q = url.searchParams
            let from = Number(q.get('from')) || undefined
            let to = Number(q.get('to')) || undefined
            // day=YYYY-MM-DD — местные сутки в поясе PetKit
            const day = String(q.get('day') || '').match(/^(\d{4})-(\d{2})-(\d{2})$/)
            if (day) {
                from = dayStartSec(Date.UTC(+day[1], +day[2] - 1, +day[3], 12) / 1000, config.petkit.timezone)
                to = dayStartSec(from + 86400 + 3600, config.petkit.timezone)
            }
            const r = store.list({
                deviceId: q.get('device') || undefined,
                type: q.get('type') || undefined,
                from,
                to,
                hasVideo: q.get('video') === '1',
                limit: clampNum(q.get('limit'), 1, 200, 60),
                offset: clampNum(q.get('offset'), 0, 1e9, 0),
            })
            return send(res, 200, { total: r.total, items: r.items.map(publicRecord) })
        }
        let mm = p.match(/^\/api\/media\/(.+)\/telegram$/)
        if (mm && m === 'POST') {
            await sync.sendToTelegram(decodeURIComponent(mm[1]))
            return send(res, 200, { ok: true })
        }
        mm = p.match(/^\/api\/media\/(.+)$/)
        if (mm && m === 'DELETE') {
            const ok = await store.remove(decodeURIComponent(mm[1]))
            return send(res, ok ? 200 : 404, { ok })
        }

        // --- Превью и снимки эфира ---
        mm = p.match(/^\/api\/devices\/(\w+)\/live\.jpg$/)
        if (mm && m === 'GET') {
            return sendFile(req, res, LIVE_DIR, `${mm[1]}.jpg`, { cache: 'private, max-age=60' })
        }
        mm = p.match(/^\/api\/devices\/(\w+)\/snapshot$/)
        if (mm && m === 'POST') {
            if (!sync.getDevice(mm[1])) throw new HttpError(404, 'Нет такого устройства')
            const buf = await readBody(req, 5 * 1024 * 1024)
            if (buf.length < 100 || buf[0] !== 0xff || buf[1] !== 0xd8) throw new HttpError(400, 'Ожидается JPEG')
            await fsp.mkdir(LIVE_DIR, { recursive: true })
            const file = path.join(LIVE_DIR, `${mm[1]}.jpg`)
            await fsp.writeFile(`${file}.part`, buf)
            await fsp.rename(`${file}.part`, file)
            return send(res, 200, { ok: true })
        }

        // --- Управление ---
        mm = p.match(/^\/api\/devices\/(\w+)\/action$/)
        if (mm && m === 'POST') {
            const { action } = await readJson(req)
            const a = ACTIONS[action]
            const dev = sync.getDevice(mm[1])
            if (!a || !dev || !a.available(dev)) throw new HttpError(400, 'Это действие сейчас недоступно')
            await deviceCommand(mm[1], a.label, (c, d) => a.run(c, d))
            return send(res, 200, { ok: true })
        }
        mm = p.match(/^\/api\/devices\/(\w+)\/feeding$/)
        if (mm && m === 'GET') {
            const dev = sync.getDevice(mm[1])
            if (!dev || dev.kind !== 'feeder' || !dev.detail) throw new HttpError(404, 'Кормушка не найдена')
            if (url.searchParams.get('fresh') === '1') await sync.refreshDevice(mm[1]).catch((err) => log.warn(`Кормушка «${dev.name}»: ${errMessage(err)}`))
            return send(res, 200, feedingView(dev))
        }
        mm = p.match(/^\/api\/devices\/(\w+)\/feed$/)
        if (mm && m === 'POST') {
            const b = await readJson(req)
            const dev = sync.getDevice(mm[1])
            if (!dev || dev.kind !== 'feeder') throw new HttpError(404, 'Кормушка не найдена')
            const portion = (v) => {
                const x = Math.trunc(Number(v) || 0)
                if (x < 0 || x > FEED_LIMITS.maxPortions) throw new HttpError(400, `Порций — от 0 до ${FEED_LIMITS.maxPortions}`)
                return x
            }
            const amounts = isDualHopper(dev.deviceType) ? { amount1: portion(b.amount1), amount2: portion(b.amount2) } : { amount: portion(b.amount) * (Number(dev.detail?.settings?.factor) || 10) }
            if (!Object.values(amounts).some((v) => v > 0)) throw new HttpError(400, 'Укажите хотя бы одну порцию')
            const what = isDualHopper(dev.deviceType) ? `${amounts.amount1} + ${amounts.amount2} порц.` : `${b.amount} порц.`
            await deviceCommand(mm[1], `выдать корм ${what}`, (c, d) => c.manualFeed(d, amounts))
            return send(res, 200, { ok: true })
        }
        mm = p.match(/^\/api\/devices\/(\w+)\/plan$/)
        if (mm && m === 'POST') {
            const b = await readJson(req)
            const dev = sync.getDevice(mm[1])
            if (!dev || dev.kind !== 'feeder' || !dev.detail) throw new HttpError(404, 'Кормушка не найдена')
            let plan
            try {
                plan = mealsToPlan(dev, b.meals, Boolean(b.suspended))
            } catch (err) {
                if (err instanceof ControlError) throw new HttpError(400, err.message)
                throw err
            }
            const backup = await backupPlan(dev)
            await deviceCommand(mm[1], `сохранить расписание (копия прежнего: ${backup ? path.basename(backup) : 'нет'})`, (c, d) => c.saveFeedPlan(d, plan))
            await sync.refreshDevice(mm[1]).catch((err) => log.warn(`Кормушка «${dev.name}»: ${errMessage(err)}`))
            const view = feedingView(dev)
            const want = JSON.stringify(planToMeals({ ...dev, detail: { ...dev.detail, multiFeedItem: { feedDailyList: plan } } }))
            const got = JSON.stringify({ meals: view.meals, suspended: view.suspended })
            if (want !== got) log.warn(`«${dev.name}»: расписание после сохранения отличается от отправленного`)
            return send(res, 200, { ...view, verified: want === got })
        }
        mm = p.match(/^\/api\/devices\/(\w+)\/daily\/([\w-]+)\/(skip|restore)$/)
        if (mm && m === 'POST') {
            const dev = sync.getDevice(mm[1])
            if (!dev || dev.kind !== 'feeder') throw new HttpError(404, 'Кормушка не найдена')
            const item = (dev.todayFeeds ?? []).find((f) => f.id === mm[2])
            if (!item || item.src !== 1) throw new HttpError(400, 'Кормление не найдено в сегодняшнем расписании')
            if (item.done) throw new HttpError(400, 'Это кормление уже выдано')
            const skip = mm[3] === 'skip'
            await deviceCommand(mm[1], `${skip ? 'пропустить' : 'вернуть'} кормление ${item.name || item.id}`, (c, d) => (skip ? c.removeDailyFeed(d, item.id) : c.restoreDailyFeed(d, item.id)))
            await sync.refreshDevice(mm[1]).catch(() => null)
            return send(res, 200, feedingView(dev))
        }

        // --- Эфир ---
        mm = p.match(/^\/api\/live\/(\w+)\/start$/)
        if (mm && m === 'POST') {
            return send(res, 200, await live.start(mm[1]))
        }
        if (p === '/api/live/keepalive' && m === 'POST') {
            const { sid } = await readJson(req)
            return send(res, 200, live.keepalive(String(sid ?? '')))
        }
        if (p === '/api/live/renew' && m === 'POST') {
            const { sid } = await readJson(req)
            return send(res, 200, await live.renew(String(sid ?? '')))
        }
        if ((p === '/api/live/stop' || p === '/api/live/stop-beacon') && m === 'POST') {
            let sid = ''
            try {
                sid = JSON.parse((await readBody(req, 4096)).toString('utf8'))?.sid ?? ''
            } catch {
                // пустое тело
            }
            await live.stop(String(sid))
            return send(res, 200, { ok: true })
        }

        // --- Настройки ---
        if (p === '/api/settings' && m === 'GET') {
            return send(res, 200, settingsView(config))
        }
        if (p === '/api/settings' && m === 'POST') {
            const body = await readJson(req)
            const c = config.data
            if (body.petkit) {
                const b = body.petkit
                if (typeof b.username === 'string') c.petkit.username = b.username.trim()
                if (typeof b.password === 'string' && b.password) c.petkit.password = b.password
                if (typeof b.region === 'string' && b.region.trim()) c.petkit.region = b.region.trim()
                if (typeof b.timezone === 'string' && b.timezone.trim()) {
                    try {
                        new Intl.DateTimeFormat('en-US', { timeZone: b.timezone.trim() })
                    } catch {
                        throw new HttpError(400, `Неизвестный часовой пояс: ${b.timezone}`)
                    }
                    c.petkit.timezone = b.timezone.trim()
                }
            }
            if (body.sync) {
                const b = body.sync
                c.sync.intervalMin = clampNum(b.intervalMin, 1, 720, c.sync.intervalMin)
                c.sync.retentionDays = clampNum(b.retentionDays, 1, 3650, c.sync.retentionDays)
                c.sync.minFreeGb = clampNum(b.minFreeGb, 0.2, 1000, c.sync.minFreeGb)
                c.sync.videoWaitHours = clampNum(b.videoWaitHours, 1, 23, c.sync.videoWaitHours)
                if (b.shortHours !== undefined) c.sync.shortHours = clampNum(b.shortHours, 1, 720, c.sync.shortHours)
                if (b.shortEvents && typeof b.shortEvents === 'object') {
                    c.sync.shortEvents = Object.fromEntries(Object.keys(EVENT_TYPES).map((k) => [k, Boolean(b.shortEvents[k])]))
                }
            }
            if (body.health) {
                const b = body.health
                const h = c.health
                for (const [k, max] of [
                    ['noToiletHours', 168],
                    ['manyToiletPerDay', 50],
                    ['weightChangePct', 50],
                    ['noDrinkHours', 168],
                    ['noEatHours', 168],
                    ['offlineMinutes', 1440],
                    ['syncFailMinutes', 1440],
                ]) {
                    if (b[k] !== undefined) h[k] = clampNum(b[k], 0, max, h[k])
                }
                if (typeof b.telegram === 'boolean') h.telegram = b.telegram
                if (typeof b.deviceWarnings === 'boolean') h.deviceWarnings = b.deviceWarnings
            }
            if (body.telegram) {
                const b = body.telegram
                const wasReady = telegram.ready
                if (typeof b.token === 'string' && b.token.trim()) {
                    const token = b.token.trim()
                    if (!/^\d+:[\w-]{30,}$/.test(token)) throw new HttpError(400, 'Токен бота выглядит неверно (должен быть вида 123456:ABC…)')
                    c.telegram.token = token
                }
                if (b.clearToken) c.telegram.token = ''
                if (typeof b.chatId === 'string' || typeof b.chatId === 'number') c.telegram.chatId = String(b.chatId).trim()
                if (typeof b.enabled === 'boolean') c.telegram.enabled = b.enabled
                if (typeof b.photoFallback === 'boolean') c.telegram.photoFallback = b.photoFallback
                if (b.events && typeof b.events === 'object') {
                    c.telegram.events = Object.fromEntries(Object.keys(EVENT_TYPES).map((k) => [k, Boolean(b.events[k])]))
                }
                if (b.devices && typeof b.devices === 'object') {
                    c.telegram.devices = Object.fromEntries(Object.entries(b.devices).map(([k, v]) => [String(k), Boolean(v)]))
                }
                // Только что включили отправку — не присылать накопленный архив
                if (!wasReady && telegram.ready) c.telegram.sendSince = Date.now()
            }
            config.save()
            return send(res, 200, settingsView(config))
        }
        if (p === '/api/password' && m === 'POST') {
            const { current, next } = await readJson(req)
            if (!verifyPassword(current, config.panel.passwordHash)) throw new HttpError(400, 'Текущий пароль неверный')
            if (String(next ?? '').length < 8) throw new HttpError(400, 'Новый пароль — не короче 8 символов')
            config.panel.passwordHash = hashPassword(next)
            config.save()
            fs.rmSync(path.join(DATA_DIR, 'initial_password.txt'), { force: true })
            log.info('Пароль панели изменён')
            const token = makeToken(config.panel.sessionSecret, config.panel.passwordHash)
            return send(res, 200, { ok: true }, { 'Set-Cookie': cookieHeader(token, SESSION_DAYS * 86400, secure) })
        }

        // --- Telegram ---
        if (p === '/api/telegram/chats' && m === 'POST') {
            const { token } = await readJson(req)
            const t = String(token || '').trim() || config.telegram.token
            const [me, chats] = await Promise.all([telegram.botInfo(t), telegram.findChats(t)])
            return send(res, 200, { bot: me?.username ? `@${me.username}` : '', chats })
        }
        if (p === '/api/telegram/test' && m === 'POST') {
            if (!config.telegram.token || !config.telegram.chatId) throw new HttpError(400, 'Сначала сохраните токен и chat id')
            await telegram.sendMessage('✅ PetKit-панель на связи. Сюда будут приходить видео по выбранным событиям.')
            return send(res, 200, { ok: true })
        }

        throw new HttpError(404, 'Нет такого метода')
    }

    async function handle(req, res, secure) {
        const url = new URL(req.url, 'http://x')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.setHeader('Referrer-Policy', 'no-referrer')
        res.setHeader('X-Frame-Options', 'DENY')
        try {
            if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url, secure)

            if (url.pathname.startsWith('/media/')) {
                if (!authed(req)) throw new HttpError(401, 'Нужен вход')
                const rel = decodeURIComponent(url.pathname.slice('/media/'.length))
                return await sendFile(req, res, MEDIA_DIR, rel, { download: url.searchParams.get('dl') === '1' })
            }
            if (url.pathname === '/vendor/agora.js') {
                if (!agoraFile) throw new HttpError(404, 'Agora SDK не установлен')
                return await sendFile(req, res, path.dirname(agoraFile), path.basename(agoraFile), { cache: 'public, max-age=86400' })
            }
            // Статика фронта; всё неизвестное — index.html
            const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1)
            if (/^[\w.-]+$/.test(rel) && fs.existsSync(path.join(PUBLIC_DIR, rel))) {
                return await sendFile(req, res, PUBLIC_DIR, rel, { cache: 'no-cache' })
            }
            return await sendFile(req, res, PUBLIC_DIR, 'index.html', { cache: 'no-cache' })
        } catch (err) {
            const status = err instanceof HttpError ? err.status : 500
            if (status === 500) log.error(`${req.method} ${url.pathname}: ${errMessage(err)}`)
            if (!res.headersSent) send(res, status, { error: status === 500 ? errMessage(err) : err.message })
            else res.destroy()
        }
    }

    const certFile = config.resolve(config.panel.tlsCert)
    const keyFile = config.resolve(config.panel.tlsKey)
    let server
    let secure = false
    if (fs.existsSync(certFile) && fs.existsSync(keyFile)) {
        server = https.createServer({ cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) }, (req, res) => handle(req, res, true))
        secure = true
    } else {
        log.warn(`Нет сертификата ${certFile} — панель работает по HTTP (пароль пойдёт открытым текстом, эфир может не работать)`)
        server = http.createServer((req, res) => handle(req, res, false))
    }
    server.requestTimeout = 0 // длинные отдачи видео
    server.headersTimeout = 30_000
    server.listen(config.panel.port, config.panel.host, () => {
        log.info(`Панель: ${secure ? 'https' : 'http'}://${config.panel.host}:${config.panel.port}/`)
    })
    return server
}
