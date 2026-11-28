// Конфиг панели: data/config.json (права 600). При первом запуске
// подхватывает PETKIT_* и PANEL_PASSWORD из .env рядом с server.js.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const APP_DIR = path.resolve(import.meta.dirname, '..')
export const DATA_DIR = path.join(APP_DIR, 'data')
export const MEDIA_DIR = path.join(DATA_DIR, 'media')
export const CONFIG_FILE = path.join(DATA_DIR, 'config.json')

/** Типы событий: подпись для панели и Telegram. */
export const EVENT_TYPES = {
    eat: { label: 'Питомец покушал', icon: '🍽', kind: 'feeder' },
    feed: { label: 'Выдача корма', icon: '🥣', kind: 'feeder' },
    move: { label: 'Движение у кормушки', icon: '👀', kind: 'feeder' },
    pet: { label: 'Питомец рядом', icon: '🐾', kind: 'any' },
    dish_before: { label: 'Миска до еды', icon: '📷', kind: 'feeder' },
    dish_after: { label: 'Миска после еды', icon: '📷', kind: 'feeder' },
    toileting: { label: 'Питомец сходил в лоток', icon: '🚽', kind: 'litter' },
    clean: { label: 'Уборка лотка', icon: '🧹', kind: 'litter' },
    waste_check: { label: 'Снимок лотка', icon: '📷', kind: 'litter' },
    drink_over: { label: 'Питомец попил воды', icon: '💧', kind: 'fountain' },
    pet_detect: { label: 'Питомец у поилки', icon: '🐾', kind: 'fountain' },
}

const DEFAULTS = {
    panel: {
        port: 8443,
        host: '0.0.0.0',
        passwordHash: '',
        sessionSecret: '',
        tlsCert: 'data/tls/cert.pem',
        tlsKey: 'data/tls/key.pem',
    },
    petkit: {
        username: '',
        password: '',
        region: 'RU',
        timezone: 'Europe/Moscow',
    },
    sync: {
        intervalMin: 5,
        retentionDays: 30,
        minFreeGb: 0.5,
        parallel: 2,
        // Сколько ждать загрузки видео в облако, прежде чем считать, что его нет
        videoWaitHours: 6,
        // Частые события без особой ценности: удалять раньше общего срока
        shortHours: 12,
        shortEvents: { pet: true, pet_detect: true },
    },
    health: {
        telegram: true, // тревоги — сообщением в тот же чат
        noToiletHours: 24, // питомец не ходил в лоток (0 — не следить)
        manyToiletPerDay: 8, // походов в лоток за сутки больше этого
        weightChangePct: 10, // вес отличается от среднего за 2 недели
        noDrinkHours: 12, // к поилке не подходили
        noEatHours: 14, // у кормушки никто не ел
        offlineMinutes: 15, // устройство не в сети
        deviceWarnings: true, // нет корма, полный бак лотка, мало воды и т. п.
        syncFailMinutes: 30, // панель не может достучаться до PetKit
    },
    telegram: {
        enabled: false,
        token: '',
        chatId: '',
        events: { eat: true, toileting: true },
        devices: {}, // deviceId → false, чтобы не слать с устройства
        photoFallback: true, // нет видео (нет Care+ или так и не появилось) — прислать снимок
        sendSince: 0, // мс: старее этого момента не шлём (чтобы при включении не прилетел весь архив)
    },
}

function isObj(v) {
    return v && typeof v === 'object' && !Array.isArray(v)
}

function deepMerge(base, over) {
    const out = { ...base }
    for (const [k, v] of Object.entries(over ?? {})) {
        out[k] = isObj(v) && isObj(base[k]) ? deepMerge(base[k], v) : v
    }
    return out
}

function readDotEnv() {
    const file = path.join(APP_DIR, '.env')
    const env = {}
    try {
        for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
            const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/)
            if (!m) continue
            let v = m[2]
            if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
            env[m[1]] = v
        }
    } catch {
        // .env необязателен
    }
    return { ...env, ...process.env }
}

// ---------- Пароль панели ----------

export function hashPassword(password) {
    const salt = crypto.randomBytes(16)
    const hash = crypto.scryptSync(String(password), salt, 32)
    return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`
}

export function verifyPassword(password, stored) {
    const [scheme, saltHex, hashHex] = String(stored || '').split('$')
    if (scheme !== 'scrypt' || !saltHex || !hashHex) return false
    const expected = Buffer.from(hashHex, 'hex')
    const actual = crypto.scryptSync(String(password ?? ''), Buffer.from(saltHex, 'hex'), expected.length)
    return crypto.timingSafeEqual(actual, expected)
}

// ---------- Загрузка и сохранение ----------

export class Config {
    constructor() {
        this.data = structuredClone(DEFAULTS)
        this.listeners = []
    }

    load() {
        fs.mkdirSync(DATA_DIR, { recursive: true })
        fs.mkdirSync(MEDIA_DIR, { recursive: true })
        let saved = {}
        try {
            saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
        } catch (err) {
            if (err.code !== 'ENOENT') throw new Error(`Не читается ${CONFIG_FILE}: ${err.message}`)
        }
        this.data = deepMerge(DEFAULTS, saved)

        const env = readDotEnv()
        const p = this.data.petkit
        let changed = false
        const seed = (obj, key, envKey) => {
            if (!obj[key] && env[envKey]) {
                obj[key] = env[envKey]
                changed = true
            }
        }
        seed(p, 'username', 'PETKIT_USER')
        seed(p, 'password', 'PETKIT_PASS')
        if (!saved.petkit?.region && env.PETKIT_REGION) {
            p.region = env.PETKIT_REGION
            changed = true
        }
        if (!saved.petkit?.timezone && env.PETKIT_TZ) {
            p.timezone = env.PETKIT_TZ
            changed = true
        }
        // Конфиги до 28.11.2026: запас свободного места 1 ГБ → 0,5 ГБ
        if (saved.sync && saved.sync.shortHours === undefined && saved.sync.minFreeGb === 1) {
            this.data.sync.minFreeGb = 0.5
            changed = true
        }
        if (!this.data.panel.sessionSecret) {
            this.data.panel.sessionSecret = crypto.randomBytes(32).toString('hex')
            changed = true
        }
        if (!this.data.panel.passwordHash) {
            const pw = env.PANEL_PASSWORD || crypto.randomBytes(9).toString('base64url')
            this.data.panel.passwordHash = hashPassword(pw)
            if (!env.PANEL_PASSWORD) {
                const file = path.join(DATA_DIR, 'initial_password.txt')
                fs.writeFileSync(file, `${pw}\n`, { mode: 0o600 })
                console.log(`Пароль панели создан и записан в ${file}`)
            }
            changed = true
        }
        if (changed || !fs.existsSync(CONFIG_FILE)) this.save()
        return this
    }

    save() {
        const tmp = `${CONFIG_FILE}.part`
        fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 })
        fs.renameSync(tmp, CONFIG_FILE)
        for (const fn of this.listeners) {
            try {
                fn(this.data)
            } catch (err) {
                console.error('Ошибка обработчика конфига:', err)
            }
        }
    }

    onChange(fn) {
        this.listeners.push(fn)
    }

    get panel() {
        return this.data.panel
    }
    get petkit() {
        return this.data.petkit
    }
    get sync() {
        return this.data.sync
    }
    get telegram() {
        return this.data.telegram
    }
    get health() {
        return this.data.health
    }

    resolve(p) {
        return path.isAbsolute(p) ? p : path.join(APP_DIR, p)
    }
}
