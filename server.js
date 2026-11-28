#!/usr/bin/env node
/**
 * PetKit-панель: прямой эфир с камер, архив видео событий в mp4, отправка в Telegram.
 *
 *   node server.js                     — запуск (порт и прочее — data/config.json)
 *   node server.js --password НОВЫЙ    — задать пароль панели и выйти
 *
 * Первый запуск создаёт data/config.json и пароль в data/initial_password.txt
 * (или берёт PANEL_PASSWORD; логин PetKit — из PETKIT_USER/PETKIT_PASS в .env).
 */

import { Config, hashPassword } from './lib/config.js'
import { HealthMonitor } from './lib/health.js'
import { History } from './lib/history.js'
import { LiveManager } from './lib/live.js'
import { log } from './lib/log.js'
import { MediaStore } from './lib/store.js'
import { SyncEngine } from './lib/sync.js'
import { Telegram } from './lib/telegram.js'
import { startWeb } from './lib/web.js'
import { setLogger } from './petkit.js'

const config = new Config().load()

const pwIdx = process.argv.indexOf('--password')
if (pwIdx !== -1) {
    const pw = process.argv[pwIdx + 1] ?? ''
    if (pw.length < 8) {
        console.error('Пароль — не короче 8 символов')
        process.exit(1)
    }
    config.panel.passwordHash = hashPassword(pw)
    config.save()
    console.log('Пароль панели обновлён')
    process.exit(0)
}

setLogger(log)

const store = await new MediaStore().load()
const history = await new History().load()
const telegram = new Telegram(config, log)
const sync = new SyncEngine({ config, store, history, telegram, log })
const health = await new HealthMonitor({ config, history, sync, telegram, log }).load()
sync.health = health
const live = new LiveManager({ sync, log })
const server = startWeb({ config, store, sync, live, telegram, health, log })

// Сменили логин PetKit или интервал — синхронизация сразу
let lastKey = JSON.stringify([config.petkit, config.sync.intervalMin])
config.onChange(() => {
    const key = JSON.stringify([config.petkit, config.sync.intervalMin])
    if (key !== lastKey) {
        lastKey = key
        sync.runNow() || sync.schedule(sync.intervalMs())
    }
})

sync.start()

let stopping = false
async function shutdown(signal) {
    if (stopping) return
    stopping = true
    log.info(`Получен ${signal}, останавливаюсь`)
    sync.stop()
    server.close()
    await Promise.race([live.stopAll(), new Promise((r) => setTimeout(r, 3000))])
    await Promise.all([store.flush(), history.flush()])
    process.exit(0)
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('unhandledRejection', (err) => log.error('unhandledRejection:', err))
