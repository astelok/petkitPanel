// ffmpeg из пакета ffmpeg-static: перепаковка HLS (.ts) в mp4 и превью.
// Ничего не перекодируем, кроме звука в крайнем случае: сервер на 1 CPU.

import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import ffmpegStatic from 'ffmpeg-static'

export const FFMPEG = process.env.FFMPEG_PATH || ffmpegStatic

// Статический ffmpeg падает (SIGSEGV) на чтении MPEG-TS в Ubuntu 26.04: демуксер зовёт iconv,
// а статическая glibc подгружает системные gconv-модули от другой glibc. Без gconv iconv
// просто не находит кодировку, и ffmpeg работает дальше.
const FFMPEG_ENV = { ...process.env, GCONV_PATH: process.env.GCONV_PATH ?? '/nonexistent-gconv' }

function run(args, timeoutMs = 120_000) {
    return new Promise((resolve, reject) => {
        const proc = spawn(FFMPEG, ['-hide_banner', '-nostdin', ...args], { stdio: ['ignore', 'ignore', 'pipe'], env: FFMPEG_ENV })
        let stderr = ''
        const timer = setTimeout(() => proc.kill('SIGKILL'), timeoutMs)
        proc.stderr.on('data', (d) => {
            stderr += d
            if (stderr.length > 200_000) stderr = stderr.slice(-100_000)
        })
        proc.on('error', (err) => {
            clearTimeout(timer)
            reject(err)
        })
        proc.on('close', (code, signal) => {
            clearTimeout(timer)
            if (code === 0) resolve(stderr)
            else reject(new Error(`ffmpeg: ${signal ? `сигнал ${signal}` : `код ${code}`}: ${stderr.trim().split('\n').slice(-3).join(' | ')}`))
        })
    })
}

/** Длительность и размер кадра из вывода ffmpeg -i. */
function parseInfo(stderr) {
    const info = { duration: 0, width: 0, height: 0, vcodec: '' }
    const d = stderr.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/)
    if (d) info.duration = Math.round(Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]))
    const v = stderr.match(/Video: (\w+)[^\n]*?, (\d{2,5})x(\d{2,5})/)
    if (v) {
        info.vcodec = v[1]
        info.width = Number(v[2])
        info.height = Number(v[3])
    }
    return info
}

export async function ffmpegVersion() {
    const out = await new Promise((resolve, reject) => {
        const proc = spawn(FFMPEG, ['-version'], { stdio: ['ignore', 'pipe', 'ignore'], env: FFMPEG_ENV })
        let s = ''
        proc.stdout.on('data', (d) => (s += d))
        proc.on('error', reject)
        proc.on('close', () => resolve(s))
    })
    return out.split('\n')[0].trim()
}

/**
 * input (.ts или .mp4) → mp4 с faststart. Сначала без перекодирования;
 * если звук не влезает в mp4 (G.711 и т.п.) — звук в AAC; если и так нет — без звука.
 * Возвращает { duration, width, height, vcodec }.
 */
export async function remuxToMp4(input, output) {
    const tmp = `${output}.part.mp4`
    const variants = [
        ['-c', 'copy', '-bsf:a', 'aac_adtstoasc'],
        ['-c:v', 'copy', '-c:a', 'aac', '-b:a', '64k'],
        ['-c:v', 'copy', '-an'],
    ]
    let lastErr
    for (const codec of variants) {
        try {
            const stderr = await run(['-y', '-i', input, '-map', '0:v:0?', '-map', '0:a:0?', ...codec, '-movflags', '+faststart', '-f', 'mp4', tmp])
            await fs.rename(tmp, output)
            return parseInfo(stderr)
        } catch (err) {
            lastErr = err
            await fs.rm(tmp, { force: true })
        }
    }
    throw lastErr
}

/** Превью ~480 px по ширине из видео (кадр на 1-й секунде) или из картинки. */
export async function makeThumb(input, output, { fromVideo = false } = {}) {
    const tmp = `${output}.part.jpg`
    const seek = fromVideo ? ['-ss', '1'] : []
    try {
        await run(['-y', ...seek, '-i', input, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '5', tmp], 30_000)
    } catch (err) {
        if (!fromVideo) throw err
        // Видео короче секунды — берём первый кадр
        await run(['-y', '-i', input, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '5', tmp], 30_000)
    }
    await fs.rename(tmp, output)
}
