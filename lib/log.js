// Лог в stdout (уходит в journald) + последние строки в памяти для вкладки «Журнал».

import util from 'node:util'

const MAX_LINES = 500
const lines = []
let seq = 0

const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19)

function write(level, args) {
    const text = args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? a.stack || a.message : util.inspect(a, { depth: 4 }))).join(' ')
    const line = { id: ++seq, ts: Date.now(), level, text }
    lines.push(line)
    if (lines.length > MAX_LINES) lines.shift()
    const out = `${stamp()} [${level.toUpperCase()}] ${text}`
    if (level === 'error' || level === 'warn') console.error(out)
    else console.log(out)
}

export const log = {
    debugEnabled: process.env.PETKIT_DEBUG === '1',
    debug: (...a) => log.debugEnabled && write('debug', a),
    info: (...a) => write('info', a),
    warn: (...a) => write('warn', a),
    error: (...a) => write('error', a),
}

export function recentLogs(afterId = 0) {
    return lines.filter((l) => l.id > afterId)
}
