/**
 * PetKit API на Node.js + axios (порт нужных частей pypetkitapi).
 *
 * Устройства с камерой: кормушки D4H/D4SH, лотки T5/T6/T7, поилка W7H.
 * Видео событий отдаются только при активной Care+, снимки — всегда.
 * Прямой эфир — через Agora (см. lib/live.js), здесь только запрос токенов.
 *
 * ВАЖНО: PetKit держит одну сессию на аккаунт — логин отсюда выкинет
 * приложение на телефоне. Лучше завести второй аккаунт и расшарить на него устройства.
 */

import axios from 'axios'
import crypto from 'node:crypto'

// ======================= Константы API =======================

const API_VERSION = '13.2.1'
const APP_CLIENT = {
    platform: 'android',
    osVersion: '16.1',
    model: '23127PN0CG',
    source: 'app.petkit-android',
    brand: 'Xiaomi',
    locale: 'en-US',
}
const PASSPORT_URL = 'https://passport.petkt.com/'
const CHINA_GATEWAY = 'https://api.petkit.cn/6/'
const REQUEST_TIMEOUT_MS = 30_000

export const FEEDER_WITH_CAMERA = ['d4h', 'd4sh']
export const LITTER_WITH_CAMERA = ['t5', 't6', 't7']
export const FOUNTAIN_WITH_CAMERA = ['w7h']
/** Устройства, которым перед эфиром можно «временно открыть камеру». */
export const TEMP_CAMERA_TYPES = ['d4h', 'd4sh', 't5', 't6']
const FEEDER_RECORD_TYPES = ['eat', 'feed', 'move', 'pet']

// PetKit шифрует медиа AES-CBC с фиксированным IV из 16 символов "a"
const AES_IV = Buffer.alloc(16, 0x61)

const API_ERRORS = {
    1: 'Сервер занят',
    5: 'Сессия истекла',
    122: 'Неверный логин или пароль',
    125: 'Email не зарегистрирован',
    703: 'Устройство не найдено',
}

// ======================= Утилиты =======================

let logger = {
    debug: () => undefined, // отладка выключена, пока не подставлен свой логгер
    info: (...a) => console.log(...a),
    warn: (...a) => console.warn(...a),
    error: (...a) => console.error(...a),
}
export function setLogger(l) {
    logger = l
}

export class PetkitApiError extends Error {
    constructor(message, code = null) {
        super(message)
        this.name = 'PetkitApiError'
        this.code = code
    }
}

/** Есть значение (не null и не undefined). */
const has = (v) => v !== null && v !== undefined

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const md5 = (s) => crypto.createHash('md5').update(String(s), 'utf8').digest('hex')

/** Смещение пояса tz от UTC в секундах в момент date. */
export function tzOffsetSec(tz, date = new Date()) {
    try {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: tz,
            timeZoneName: 'longOffset',
        }).formatToParts(date)
        const name = parts.find((p) => p.type === 'timeZoneName')?.value ?? 'GMT'
        const m = name.match(/GMT([+-])(\d{1,2}):?(\d{2})?/)
        if (!m) return 0
        return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 3600 + Number(m[3] ?? 0) * 60)
    } catch (err) {
        logger.warn(`Не удалось определить смещение для "${tz}": ${err.message}`)
        return 0
    }
}

/** Начало местных суток (секунды), в которые попадает момент sec. */
export function dayStartSec(sec, tz) {
    const off = tzOffsetSec(tz, new Date(sec * 1000))
    return Math.floor((sec + off) / 86400) * 86400 - off
}

/** Смещение часового пояса в формате Python str(float): "3.0", "5.5", "-3.5". */
function timezoneOffset(tz) {
    const hours = tzOffsetSec(tz) / 3600
    return Number.isInteger(hours) ? hours.toFixed(1) : String(hours)
}

/** Дата YYYYMMDD в заданном часовом поясе. */
export function ymd(date, tz) {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    })
        .format(date)
        .replaceAll('-', '')
}

/** Таймстемп PetKit (секунды, на всякий случай понимает и миллисекунды) → секунды. */
export const tsToSec = (ts) => (Number(ts) > 1e12 ? Math.floor(Number(ts) / 1000) : Math.floor(Number(ts)))
export const tsToDate = (ts) => new Date(tsToSec(ts) * 1000)

/** Python repr(dict) — сервер ждёт поле client именно в таком виде. */
function pyDictRepr(obj) {
    const esc = (s) => String(s).replaceAll('\\', '\\\\').replaceAll("'", "\\'")
    return `{${Object.entries(obj)
        .map(([k, v]) => `'${esc(k)}': '${esc(v)}'`)
        .join(', ')}}`
}

/** Склейка как в pypetkitapi: base + path без лишних слэшей; абсолютный URL — как есть. */
function joinUrl(base, p) {
    if (/^https?:\/\//i.test(p)) return p
    return [base, p].map((s) => String(s).replace(/^\/+|\/+$/g, '')).join('/')
}

function resolveUrl(u, base) {
    if (/^https?:\/\//i.test(u)) return u
    try {
        return new URL(u, base).toString()
    } catch {
        return u
    }
}

/** Параллельная обработка с лимитом. Порядок результатов совпадает с порядком входа. */
export async function mapLimit(items, limit, fn) {
    const results = new Array(items.length)
    let next = 0
    const worker = async () => {
        while (next < items.length) {
            const i = next++
            try {
                results[i] = { ok: true, value: await fn(items[i], i) }
            } catch (error) {
                results[i] = { ok: false, error }
            }
        }
    }
    const workers = Math.max(1, Math.min(limit, items.length))
    await Promise.all(Array.from({ length: workers }, worker))
    return results
}

function isRetryable(err) {
    if (err instanceof PetkitApiError) return err.code === 1
    if (axios.isAxiosError(err)) {
        if (!err.response) return true // таймаут или сеть
        return [502, 503, 504].includes(err.response.status)
    }
    return false
}

/** Повторы с экспоненциальной паузой 1, 2, 4, 8, 16 с (как tenacity в оригинале). */
async function withRetry(fn, label, attempts = 5) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await fn()
        } catch (err) {
            if (attempt >= attempts || !isRetryable(err)) throw err
            const wait = Math.min(16_000, 1000 * 2 ** (attempt - 1))
            logger.debug(`Повтор ${attempt}/${attempts} (${label}) через ${wait} мс: ${err.message}`)
            await sleep(wait)
        }
    }
}

export function errMessage(err) {
    if (axios.isAxiosError(err) && err.response) {
        // URL без query: там бывают идентификаторы и токены
        const url = String(err.config?.url ?? '').split('?')[0]
        return `HTTP ${err.response.status} ${url}`.trim()
    }
    return err?.message ?? String(err)
}

// ======================= Крипто и HLS =======================

function pkcs7Unpad(buf) {
    const pad = buf[buf.length - 1]
    if (!pad || pad > 16 || pad > buf.length) return buf
    for (let i = buf.length - pad; i < buf.length; i++) {
        if (buf[i] !== pad) return buf
    }
    return buf.subarray(0, buf.length - pad)
}

/** AES-CBC, ключ — строка из API (16/24/32 символа), IV = "aaaaaaaaaaaaaaaa". */
export function decryptAes(data, keyStr) {
    const key = Buffer.from(String(keyStr).replace(/\n$/, ''), 'utf8')
    const algo = { 16: 'aes-128-cbc', 24: 'aes-192-cbc', 32: 'aes-256-cbc' }[key.length]
    if (!algo) throw new Error(`Неверная длина AES-ключа: ${key.length}`)
    const decipher = crypto.createDecipheriv(algo, key, AES_IV)
    decipher.setAutoPadding(false)
    return pkcs7Unpad(Buffer.concat([decipher.update(data), decipher.final()]))
}

/** Мини-парсер m3u8: нужен только URI ключа и список сегментов. */
function parseM3u8(text, baseUrl) {
    let keyUri = null
    const segments = []
    for (const raw of String(text).split(/\r?\n/)) {
        const line = raw.trim()
        if (!line) continue
        if (line.startsWith('#EXT-X-KEY')) {
            const uri = line.match(/URI="([^"]+)"/)
            if (uri && !keyUri) keyUri = resolveUrl(uri[1], baseUrl)
        } else if (!line.startsWith('#')) {
            segments.push(resolveUrl(line, baseUrl))
        }
    }
    return { keyUri, segments }
}

/** ts — MPEG-TS (sync byte 0x47 каждые 188 байт), mp4 — есть ftyp. */
function detectContainer(buf) {
    if (buf.length >= 189 && buf[0] === 0x47 && buf[188] === 0x47) return 'ts'
    if (buf.length >= 8 && buf.subarray(4, 8).toString('latin1') === 'ftyp') return 'mp4'
    return 'unknown'
}

// ======================= Клиент PetKit API =======================

export class PetkitClient {
    constructor({ username, password, region, timezone }) {
        this.username = username
        this.password = password
        this.region = String(region || '').trim().toLowerCase()
        this.timezone = timezone || 'UTC'
        this.baseUrl = PASSPORT_URL
        this.session = null
        this.loginPromise = null
        this.http = axios.create({
            timeout: REQUEST_TIMEOUT_MS,
            responseType: 'text',
            transformResponse: [(d) => d], // JSON разбираем сами
        })
        this.binHttp = axios.create({ timeout: REQUEST_TIMEOUT_MS, responseType: 'arraybuffer' })
    }

    get userId() {
        return this.session?.userId ?? null
    }

    baseHeaders() {
        return {
            Accept: '*/*',
            'Accept-Language': 'en-US;q=1, it-US;q=0.9',
            'Accept-Encoding': 'gzip, deflate',
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': 'okhttp/3.14.9',
            'X-Img-Version': '1',
            'X-Locale': APP_CLIENT.locale,
            'X-Client': `${APP_CLIENT.platform}(${APP_CLIENT.osVersion};${APP_CLIENT.model})`,
            'X-Hour': '24',
            'X-TimezoneId': this.timezone,
            'X-Api-Version': API_VERSION,
            'X-Timezone': timezoneOffset(this.timezone),
        }
    }

    /**
     * Запрос к API. Возвращает поле result из JSON
     * или сырой текст, если ответ не JSON (m3u8, ключ).
     */
    async request(method, url, { params, data, auth = true, fullUrl = false } = {}) {
        const doRequest = async () => {
            const headers = this.baseHeaders()
            if (auth) {
                await this.ensureSession()
                headers['F-Session'] = this.session.id
                headers['X-Session'] = this.session.id
            }
            const target = fullUrl ? url : joinUrl(this.baseUrl, url)
            logger.debug(method, target.split('?')[0])
            const res = await this.http.request({
                method,
                url: target,
                params,
                headers,
                data: data === undefined ? undefined : typeof data === 'string' ? data : new URLSearchParams(data).toString(),
            })
            return this.handleResponse(res, target.split('?')[0])
        }

        try {
            return await withRetry(doRequest, url)
        } catch (err) {
            if (auth && err instanceof PetkitApiError && err.code === 5) {
                logger.warn('PetKit: сессия истекла — перелогиниваюсь (не открыт ли тот же аккаунт в приложении?)')
                this.session = null
                return withRetry(doRequest, url)
            }
            throw err
        }
    }

    handleResponse(res, url) {
        const contentType = String(res.headers['content-type'] ?? '')
        if (!contentType.includes('application/json')) return String(res.data ?? '')

        let json
        try {
            json = JSON.parse(res.data)
        } catch {
            throw new PetkitApiError(`Ответ не является JSON: ${url}`)
        }
        if (json?.error) {
            const code = Number(json.error.code ?? 0)
            const msg = json.error.msg ?? 'Unknown error'
            throw new PetkitApiError(`${API_ERRORS[code] ?? `Ошибка ${code}`}: ${msg} (${url})`, code)
        }
        if (json && 'result' in json) return json.result
        throw new PetkitApiError(`Неожиданный формат ответа: ${url}`)
    }

    async fetchBinary(url) {
        const res = await withRetry(() => this.binHttp.get(url), 'binary')
        return Buffer.from(res.data)
    }

    // ---------- Авторизация ----------

    async ensureSession() {
        if (this.session && Date.now() < this.session.expiresAt) return
        if (!this.loginPromise) {
            this.loginPromise = this.login().finally(() => {
                this.loginPromise = null
            })
        }
        await this.loginPromise
    }

    async resolveGateway() {
        if (this.region === 'cn' || this.region === 'china') {
            this.baseUrl = CHINA_GATEWAY
            return
        }
        this.baseUrl = PASSPORT_URL
        const res = await this.request('GET', 'v1/regionservers', { auth: false })
        for (const server of res?.list ?? []) {
            const id = String(server.id ?? '').toLowerCase()
            const name = String(server.name ?? '').toLowerCase()
            if (id === this.region || name === this.region) {
                this.region = id
                this.baseUrl = server.gateway
                logger.info(`PetKit: регион ${server.name} (${server.id}) → ${server.gateway}`)
                return
            }
        }
        throw new Error(`Регион "${this.region}" не найден в списке серверов PetKit`)
    }

    async login() {
        if (!this.username || !this.password) throw new Error('Не заданы логин и пароль PetKit (Настройки → PetKit)')
        await this.resolveGateway()
        logger.info('PetKit: логин...')

        const clientInfo = {
            locale: APP_CLIENT.locale,
            name: APP_CLIENT.model,
            osVersion: APP_CLIENT.osVersion,
            phoneBrand: APP_CLIENT.brand,
            platform: APP_CLIENT.platform,
            source: APP_CLIENT.source,
            version: API_VERSION,
            timezoneId: this.timezone,
            timezone: timezoneOffset(this.timezone),
        }

        const res = await this.request('POST', 'user/login', {
            auth: false,
            data: {
                oldVersion: API_VERSION,
                client: pyDictRepr(clientInfo),
                encrypt: '1',
                region: this.region,
                username: this.username,
                password: md5(this.password),
            },
        })

        const s = res?.session
        if (!s?.id) throw new PetkitApiError('Логин: в ответе нет session')
        const ttlMs = Number(s.expiresIn ?? 0) * 1000
        this.session = {
            id: s.id,
            userId: s.userId,
            expiresAt: Date.now() + Math.max(60_000, ttlMs - 60_000),
        }
        logger.info('PetKit: логин успешен')
    }

    // ---------- Устройства ----------

    async getDevices() {
        const groups = await this.request('GET', 'group/family/list')
        const devices = new Map()

        for (const group of Array.isArray(groups) ? groups : []) {
            let list = group?.deviceList ?? []
            if (!list.length && has(group?.groupId)) {
                list = await this.getSharedDevices(group.groupId)
            }
            for (const d of list) {
                if (!has(d?.deviceId) || !d?.deviceType) continue
                devices.set(String(d.deviceId), {
                    deviceId: d.deviceId,
                    deviceType: String(d.deviceType).toLowerCase(),
                    typeCode: d.typeCode ?? 0,
                    name: d.deviceName || '',
                })
            }
        }
        return [...devices.values()]
    }

    /** Расшаренные на аккаунт устройства (в family/list их нет). */
    async getSharedDevices(groupId) {
        try {
            const res = await this.request('POST', 'discovery/device_roster_v2', {
                data: `day=${ymd(new Date(), this.timezone)}&groupId=${groupId}`,
            })
            return (res?.devices ?? [])
                .filter((d) => has(d?.id) && d?.type)
                .map((d) => ({ deviceId: d.id, deviceType: d.type, typeCode: d.typeCode ?? 0, deviceName: d.name }))
        } catch (err) {
            logger.warn(`PetKit: не удалось получить расшаренные устройства группы ${groupId}: ${errMessage(err)}`)
            return []
        }
    }

    /** Питомцы аккаунта: Map(petId → { id, name, weightKg, female }). */
    async getPets() {
        const res = await this.request('GET', 'user/details2')
        const pets = new Map()
        for (const p of res?.user?.dogs ?? []) {
            if (!has(p?.id)) continue
            const id = String(p.id)
            pets.set(id, { id, name: p.name || '', weightKg: Number(p.weight) || null, female: Number(p.gender) === 2 })
        }
        return pets
    }

    async getDeviceDetail(device) {
        return this.request('POST', `${device.deviceType}/device_detail`, {
            params: { id: device.deviceId },
        })
    }

    /**
     * События за день, в который попадает date. Библиотека-оригинал спрашивает
     * только «сегодня»; для вчерашнего дня передаём другую дату/таймстемп.
     */
    async getRecords(device, date = new Date()) {
        const { deviceType, deviceId, typeCode } = device

        if (FEEDER_WITH_CAMERA.includes(deviceType)) {
            return this.request('POST', `${deviceType}/getDeviceRecord`, {
                params: { days: ymd(date, this.timezone), deviceId },
            })
        }

        // T5/T6 → getDeviceRecordRelease, T7 и W7H → getDeviceRecord
        const endpoint = ['t5', 't6'].includes(deviceType) ? 'getDeviceRecordRelease' : 'getDeviceRecord'
        const res = await this.request('POST', `${deviceType}/${endpoint}`, {
            params: { timestamp: Math.floor(date.getTime() / 1000), deviceId, type: typeCode },
        })
        if (Array.isArray(res)) return res
        return Array.isArray(res?.list) ? res.list : []
    }

    /**
     * События с fromSec по toSec. Кормушка отдаёт сутки целиком (по дате) — тогда результат
     * массив суточных ответов. Лотки и поилки отдают не больше 15 последних событий суток
     * до timestamp — листаем назад, результат — общий массив событий.
     */
    async getRecordsSince(device, fromSec, toSec = Math.floor(Date.now() / 1000)) {
        const days = []
        for (let start = dayStartSec(toSec, this.timezone); start + 86400 > fromSec && days.length < 62; start = dayStartSec(start - 1, this.timezone)) {
            days.push(start)
        }
        if (FEEDER_WITH_CAMERA.includes(device.deviceType)) {
            const out = []
            for (const start of days) out.push(await this.getRecords(device, new Date((start + 43200) * 1000)))
            return out
        }
        const byId = new Map()
        for (const start of days) {
            let ts = Math.min(toSec, start + 86399)
            for (let page = 0; page < 40; page++) {
                const res = await this.getRecords(device, new Date(ts * 1000))
                if (!res.length) break
                let min = Infinity
                for (const r of res) {
                    const t = tsToSec(r?.timestamp)
                    if (t < min) min = t
                    byId.set(String(r?.eventId ?? `${r?.timestamp}_${r?.eventType}`), r)
                }
                if (!(min < ts) || min <= fromSec) break
                ts = min - 1
            }
        }
        return [...byId.values()]
    }

    // ---------- Видео событий ----------

    /** Ссылка на m3u8 из облака. null — нет Care+ или видео ещё не загружено. */
    async getCloudVideo(videoUrl) {
        const res = await this.request('POST', videoUrl)
        return Array.isArray(res) && res.length ? res[0] : null
    }

    async getM3u8(mediaApi) {
        const text = await this.request('GET', mediaApi)
        return { text: String(text), url: joinUrl(this.baseUrl, mediaApi) }
    }

    async getVideoKey(keyUri) {
        return String(await this.request('GET', keyUri, { fullUrl: true }))
    }

    /** Снимок события: скачать и расшифровать. */
    async downloadImage(item) {
        return decryptAes(await this.fetchBinary(item.image), item.aesKey)
    }

    /**
     * Видео события: { status: 'none' } — облако пока ничего не отдало,
     * иначе { status: 'ok', data, container } — склеенные расшифрованные сегменты.
     */
    async downloadVideo(item, parallelSegments = 4) {
        const cloud = await this.getCloudVideo(item.videoUrl)
        if (!cloud) return { status: 'none' }
        if (!cloud.mediaApi) throw new Error('В ответе cloud/video нет mediaApi')

        const playlist = await this.getM3u8(cloud.mediaApi)
        const { keyUri, segments } = parseM3u8(playlist.text, playlist.url)
        if (!keyUri || !segments.length) return { status: 'none' }

        const aesKey = await this.getVideoKey(keyUri)
        const results = await mapLimit(segments, parallelSegments, async (url) => decryptAes(await this.fetchBinary(url), aesKey))
        const parts = []
        let failed = 0
        for (const r of results) {
            if (r.ok) parts.push(r.value)
            else failed++
        }
        if (!parts.length) throw new Error('Не скачан ни один сегмент видео')
        if (failed) logger.warn(`Видео ${item.eventId}: не скачано сегментов ${failed} из ${segments.length}`)

        return { status: 'ok', data: Buffer.concat(parts), container: parts.length === 1 ? detectContainer(parts[0]) : 'ts' }
    }

    // ---------- Прямой эфир ----------

    /** Токены Agora для эфира: channelId, rtcToken, rtmToken, appRtmUserId, devRtmUserId. */
    async getLiveFeed(device) {
        const res = await this.request('GET', `${device.deviceType}/start/live`, {
            params: { definition: 2, deviceId: device.deviceId },
        })
        return res && typeof res === 'object' ? res : null
    }

    /** «Временно открыть камеру» (D4H, D4SH, T5, T6) — если камера выключена приватностью. */
    async openCameraTemporarily(device) {
        return this.request('POST', `${device.deviceType}/temporary/open/camera`, {
            data: { deviceId: device.deviceId },
        })
    }

    // ---------- Управление (как send_api_request в pypetkitapi: POST, форма, вложенное — JSON-строкой) ----------

    async command(device, endpoint, data) {
        const form = {}
        for (const [k, v] of Object.entries(data)) form[k] = v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v)
        return this.request('POST', `${device.deviceType}/${endpoint}`, { data: form })
    }

    /** Выдать корм сейчас. Двухбункерные (D4S, D4SH) — amount1/amount2 в порциях, D4H — amount. */
    manualFeed(device, { amount, amount1, amount2 }) {
        const portions = device.deviceType === 'd4h' ? { amount } : { amount1, amount2 }
        return this.command(device, 'saveDailyFeed', { day: ymd(new Date(), this.timezone), deviceId: device.deviceId, name: '', time: '-1', ...portions })
    }

    /** Пропустить сегодняшнее кормление по расписанию (id — из событий за сегодня, например "s36000"). */
    removeDailyFeed(device, id) {
        return this.command(device, 'removeDailyFeed', { deviceId: device.deviceId, day: ymd(new Date(), this.timezone), id })
    }

    restoreDailyFeed(device, id) {
        return this.command(device, 'restoreDailyFeed', { deviceId: device.deviceId, day: ymd(new Date(), this.timezone), id })
    }

    /** Сохранить недельное расписание: 7 дней (repeats 1 = воскресенье … 7 = суббота). */
    saveFeedPlan(device, feedDailyList) {
        return this.command(device, 'saveFeed', { deviceId: device.deviceId, feedDailyList })
    }

    /** controlDevice лотков и поилки W7H: kv = { start_action: 0 } и т. п. */
    controlDevice(device, kv) {
        return this.command(device, 'controlDevice', { id: device.deviceId, kv, type: Object.keys(kv)[0].split('_')[0] })
    }
}

// ======================= Сбор медиа из событий =======================

export const isCameraDevice = (type) =>
    FEEDER_WITH_CAMERA.includes(type) || LITTER_WITH_CAMERA.includes(type) || FOUNTAIN_WITH_CAMERA.includes(type)

export function deviceKind(type) {
    if (FEEDER_WITH_CAMERA.includes(type)) return 'feeder'
    if (LITTER_WITH_CAMERA.includes(type)) return 'litter'
    if (FOUNTAIN_WITH_CAMERA.includes(type)) return 'fountain'
    return 'other'
}

export function carePlusUntil(detail) {
    const until = Number(detail?.cloudProduct?.workIndate ?? 0)
    return until > 0 ? tsToDate(until) : null
}

/** URL запроса облачного видео — так же, как construct_video_url в оригинале. */
function buildVideoUrl(deviceType, record, userId, carePlus) {
    if (!record?.mediaApi || !userId || !carePlus) return null
    let q
    try {
        q = new URL(record.mediaApi, 'http://placeholder').searchParams
    } catch {
        return null
    }
    const params = new URLSearchParams({
        startTime: q.get('startTime') ?? '',
        deviceId: q.get('deviceId') ?? '',
        userId: String(userId),
        mark: q.get('mark') ?? '',
    })
    if (record.eatEndTime) params.set('endTime', String(record.eatEndTime)) // видео еды
    return `/${deviceType}/cloud/video?${params}`
}

const num = (v) => (!has(v) || v === '' || Number.isNaN(Number(v)) ? null : Number(v))

function collectFeederMedia(device, records, ctx) {
    const out = []
    if (!records || Array.isArray(records)) return out

    for (const type of FEEDER_RECORD_TYPES) {
        for (const group of records[type] ?? []) {
            for (const it of group?.items ?? []) {
                // Нет eventId/aesKey — будущая кормёжка или ещё не загружено
                if (!it?.eventId || !it?.aesKey) continue
                const ts = it.timestamp || it.completedAt || it.eatStartTime || it.eatEndTime || it.startTime || it.endTime || it.time
                if (!ts) continue

                const start = num(it.eatStartTime)
                const end = num(it.eatEndTime)
                const common = {
                    eventId: String(it.eventId),
                    deviceId: device.deviceId,
                    aesKey: it.aesKey,
                    timestamp: tsToSec(ts),
                    ...petOf(it, ctx),
                    info: {
                        durationSec: start && end && end > start ? tsToSec(end) - tsToSec(start) : num(it.duration),
                        amount: num(it.amount ?? it.state?.realAmount),
                    },
                }

                out.push({ ...common, eventType: type, image: it.preview || null, videoUrl: buildVideoUrl(device.deviceType, it, ctx.userId, ctx.carePlus) })

                if (type === 'eat') {
                    if (it.preview1) out.push({ ...common, eventType: 'dish_before', image: it.preview1, videoUrl: null })
                    if (it.preview2) out.push({ ...common, eventType: 'dish_after', image: it.preview2, videoUrl: null })
                }
            }
        }
    }
    return out
}

/** Питомец события: petId 0 и -1 — не распознан. */
function petOf(r, ctx) {
    const raw = String(r?.petId ?? r?.content?.petId ?? '')
    const petId = raw && raw !== '0' && raw !== '-1' ? raw : ''
    return { petId, petName: r?.petName || (petId ? ctx.pets.get(petId)?.name || '' : '') }
}

function litterInfo(r) {
    const c = r?.content ?? {}
    const timeIn = num(c.timeIn)
    const timeOut = num(c.timeOut)
    return {
        weightG: num(c.petWeight),
        durationSec: timeIn && timeOut && timeOut > timeIn ? timeOut - timeIn : null,
    }
}

// pet_out — питомец вышел из лотка (вес, время внутри); clean_over — лоток убрался
const LITTER_EVENTS = { pet_out: 'toileting', clean_over: 'clean', pet_detect: 'pet' }

function collectLitterMedia(device, records, ctx) {
    const out = []
    const seenPics = new Set()
    for (const r of records ?? []) {
        if (!r?.timestamp) continue
        const eventId = `${device.deviceId}_${r.timestamp}`
        const pet = petOf(r, ctx)
        const eventType = LITTER_EVENTS[r.enumEventType]
        if (eventType && r.eventId && r.aesKey) {
            out.push({
                eventId,
                eventType,
                deviceId: device.deviceId,
                image: r.preview || null,
                videoUrl: buildVideoUrl(device.deviceType, r, ctx.userId, ctx.carePlus),
                aesKey: r.aesKey,
                timestamp: tsToSec(r.timestamp),
                ...pet,
                info: eventType === 'toileting' ? litterInfo(r) : {},
            })
        }

        // Снимок проверки отходов: третий из shitPictures — в событии уборки или во вложенных
        for (const src of [r, ...(r.subContent ?? [])]) {
            const list = src?.shitPictures ?? []
            const pic = list[2] ?? list.at(-1)
            const picKey = pic?.picId || pic?.shitPicture
            if (!pic?.shitPicture || !pic?.shitAesKey || seenPics.has(picKey)) continue
            seenPics.add(picKey)
            out.push({
                eventId,
                eventType: 'waste_check',
                deviceId: device.deviceId,
                image: pic.shitPicture,
                videoUrl: null,
                aesKey: pic.shitAesKey,
                timestamp: tsToSec(r.timestamp),
                ...pet,
                info: {},
            })
        }
    }
    return out
}

function fountainInfo(r) {
    const c = r?.content ?? {}
    const start = num(c.eventStart)
    const end = num(c.eventEnd)
    return { durationSec: num(c.drinkTime) ?? (start && end && end > start ? end - start : null) }
}

function collectFountainMedia(device, records, ctx) {
    const out = []
    for (const r of records ?? []) {
        if (!r?.eventId || !r?.aesKey || !r?.timestamp) continue
        if (!['pet_detect', 'drink_over'].includes(r.enumEventType)) continue
        out.push({
            eventId: `${device.deviceId}_${r.timestamp}`,
            eventType: r.enumEventType,
            deviceId: device.deviceId,
            image: r.preview || null,
            videoUrl: buildVideoUrl(device.deviceType, r, ctx.userId, ctx.carePlus),
            aesKey: r.aesKey,
            timestamp: tsToSec(r.timestamp),
            ...petOf(r, ctx),
            info: r.enumEventType === 'drink_over' ? fountainInfo(r) : {},
        })
    }
    return out
}

/**
 * Медиа событий. records — ответ getRecords: у кормушки объект суток, у остальных массив.
 * ctx: { userId, carePlus, pets: Map(petId → { name }) }
 */
export function collectMedia(device, records, ctx) {
    if (FEEDER_WITH_CAMERA.includes(device.deviceType)) return collectFeederMedia(device, records, ctx)
    if (LITTER_WITH_CAMERA.includes(device.deviceType)) return collectLitterMedia(device, records, ctx)
    if (FOUNTAIN_WITH_CAMERA.includes(device.deviceType)) return collectFountainMedia(device, records, ctx)
    return []
}

// ======================= События для истории (здоровье) =======================

/**
 * Компактные события для статистики — все, не только с медиа:
 * { k, ts, dev, t, pet?, w?, d?, a1?, a2?, src? }
 * t: eat, feed, pet (кормушка); toilet, clean, spray, pet (лоток); drink, pet (поилка).
 */
export function collectEvents(device, records, ctx) {
    const dev = String(device.deviceId)
    const out = new Map()
    const push = (t, ts, extra = {}) => {
        const sec = tsToSec(ts)
        if (!(sec > 0)) return
        const ev = { k: `${dev}:${t}:${sec}`, ts: sec, dev, t }
        for (const [key, v] of Object.entries(extra)) if (has(v) && v !== '') ev[key] = v
        out.set(ev.k, ev)
    }

    if (FEEDER_WITH_CAMERA.includes(device.deviceType)) {
        if (!records || Array.isArray(records)) return []
        for (const g of records.eat ?? []) {
            for (const it of g?.items ?? []) {
                const start = num(it.eatStartTime) ?? num(it.timestamp)
                const end = num(it.eatEndTime)
                push('eat', start, { d: start && end && end > start ? end - start : null, pet: petOf(it, ctx).petId })
            }
        }
        for (const g of records.feed ?? []) {
            for (const it of g?.items ?? []) {
                const st = it?.state
                if (!st) continue // ещё не выдавалось
                const done = num(it.completedAt) ?? (st.completedAt ? Math.floor(Date.parse(st.completedAt) / 1000) : null)
                push('feed', done ?? it.startTime, { a1: num(st.realAmount1), a2: num(st.realAmount2), src: num(it.src) })
            }
        }
        for (const g of records.pet ?? []) {
            for (const it of g?.items ?? []) push('pet', it.timestamp)
        }
        return [...out.values()]
    }

    const kind = LITTER_WITH_CAMERA.includes(device.deviceType) ? 'litter' : FOUNTAIN_WITH_CAMERA.includes(device.deviceType) ? 'fountain' : ''
    if (!kind) return []
    const handle = (r) => {
        const type = r?.enumEventType
        const pet = petOf(r, ctx).petId
        if (kind === 'litter') {
            if (type === 'pet_out') {
                const info = litterInfo(r)
                push('toilet', r.timestamp, { pet, w: info.weightG, d: info.durationSec })
            } else if (type === 'clean_over') push('clean', r.timestamp)
            else if (type === 'spray_over') push('spray', r.timestamp)
            else if (type === 'pet_detect') push('pet', r.timestamp, { pet })
        } else if (type === 'drink_over') push('drink', r.timestamp, { pet, d: fountainInfo(r).durationSec })
        else if (type === 'pet_detect') push('pet', r.timestamp, { pet })
    }
    for (const r of records ?? []) {
        handle(r)
        for (const sub of r?.subContent ?? []) handle(sub)
    }
    return [...out.values()]
}
