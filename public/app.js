// Фронт PetKit-панели. Без сборки и зависимостей; эфир — Agora Web SDK с нашего сервера (/vendor/agora.js).

const $ = (sel, root = document) => root.querySelector(sel)
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)]
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

const KIND_LABEL = { feeder: 'Кормушка', litter: 'Лоток', fountain: 'Поилка' }
let state = null
let eventTypes = {}
let tz = undefined

// ---------- API ----------

async function api(method, url, body) {
    const opts = { method, headers: { 'X-Panel': '1' } }
    if (body !== undefined) {
        if (body instanceof Blob) {
            opts.body = body
        } else {
            opts.headers['Content-Type'] = 'application/json'
            opts.body = JSON.stringify(body)
        }
    }
    const res = await fetch(url, opts)
    let data = null
    try {
        data = await res.json()
    } catch {
        // не JSON
    }
    if (res.status === 401 && url !== '/api/login') {
        showLogin()
        throw new Error('Нужен вход')
    }
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`)
    return data
}

// ---------- Форматирование ----------

function fmtTime(ts, withDate = true) {
    if (!ts) return '—'
    const d = new Date(ts * 1000)
    const today = new Date()
    const sameDay = d.toDateString() === today.toDateString()
    const opts = { hour: '2-digit', minute: '2-digit', timeZone: tz }
    if (withDate && !sameDay) Object.assign(opts, { day: '2-digit', month: '2-digit' })
    return new Intl.DateTimeFormat('ru-RU', opts).format(d)
}

function fmtDur(sec) {
    sec = Math.max(0, Math.round(sec))
    const m = Math.floor(sec / 60)
    const s = String(sec % 60).padStart(2, '0')
    return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${s}` : `${m}:${s}`
}

function fmtBytes(b) {
    if (!b) return '0'
    const u = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ']
    const i = Math.min(u.length - 1, Math.floor(Math.log(b) / Math.log(1024)))
    return `${(b / 1024 ** i).toFixed(i >= 3 ? 1 : 0)} ${u[i]}`
}

const evLabel = (t) => eventTypes[t] ?? { label: t, icon: '📹' }

/** «раз»: 1 раз, 2 раза, 5 раз (и другие слова по трём формам). */
function plural(n, [one, few, many]) {
    const c = Math.abs(n) % 100
    const d = c % 10
    return c >= 11 && c <= 14 ? many : d === 1 ? one : d >= 2 && d <= 4 ? few : many
}

function fmtAgo(ts) {
    const sec = Math.max(0, Date.now() / 1000 - ts)
    if (sec < 3600) return `${Math.max(1, Math.round(sec / 60))} мин назад`
    if (sec < 48 * 3600) return `${Math.round(sec / 3600)} ч назад`
    return `${Math.round(sec / 86400)} дн. назад`
}

/** innerHTML только если разметка поменялась (не сбивать наведение и фокус). */
function setHtml(el, html) {
    if (el.dataset.sig === html) return
    el.dataset.sig = html
    el.innerHTML = html
}

let toastTimer = null
function toast(text, bad = false) {
    let t = $('#toast')
    if (!t) {
        t = document.createElement('div')
        t.id = 'toast'
        document.body.append(t)
    }
    t.textContent = text
    t.className = `toast${bad ? ' bad' : ''}`
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => t.classList.add('hidden'), bad ? 7000 : 3500)
}

/** Секунды с начала местных суток в поясе панели. */
function secOfDayNow() {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date())
    const get = (t) => Number(parts.find((p) => p.type === t)?.value ?? 0)
    return get('hour') * 3600 + get('minute') * 60 + get('second')
}

const hhmm = (sec) => `${String(Math.floor(sec / 3600)).padStart(2, '0')}:${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}`

// ---------- Вход ----------

function showLogin() {
    stopAllLive(true)
    $('#app').classList.add('hidden')
    $('#login').classList.remove('hidden')
    $('#loginPass').focus()
}

$('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault()
    $('#loginErr').textContent = ''
    try {
        await api('POST', '/api/login', { password: $('#loginPass').value })
        $('#loginPass').value = ''
        boot()
    } catch (err) {
        $('#loginErr').textContent = err.message
    }
})

$('#logout').addEventListener('click', async () => {
    await api('POST', '/api/logout').catch(() => null)
    showLogin()
})

// ---------- Вкладки ----------

function openTab(name) {
    for (const b of $$('#tabs button')) b.classList.toggle('active', b.dataset.tab === name)
    for (const s of $$('main > section')) s.classList.toggle('hidden', s.id !== `tab-${name}`)
    if (name === 'media') loadMedia(true)
    if (name === 'health') loadHealth()
    if (name === 'settings') loadSettings()
    if (name === 'logs') loadLogs()
    history.replaceState(null, '', `#${name}`)
}
for (const b of $$('#tabs button')) b.addEventListener('click', () => openTab(b.dataset.tab))

// ---------- Состояние и камеры ----------

async function refreshState() {
    try {
        state = await api('GET', '/api/state')
    } catch {
        return
    }
    tz = state.timezone || undefined
    renderStatus()
    renderNotice()
    renderCams()
    fillDeviceSelects()
}

function renderStatus() {
    const s = state.sync
    const parts = []
    if (s.running) parts.push(`синхронизация: ${esc(s.phase || 'идёт')}…`)
    else if (s.lastEnd) parts.push(`синхр. ${fmtTime(s.lastEnd / 1000)}, след. ${fmtTime(s.nextRun / 1000, false)}`)
    if (s.lastError) parts.push('<span class="bad">ошибка синхронизации</span>')
    if (state.disk) parts.push(`свободно ${fmtBytes(state.disk.free)}`)
    parts.push(`записей ${state.store.total}`)
    setHtml($('#status'), parts.map((p) => `<span>${p}</span>`).join(''))
}

function renderNotice() {
    const notes = []
    if (!state.petkitConfigured) notes.push(['bad', 'Не указан аккаунт PetKit — откройте «Настройки».'])
    if (state.sync.lastError) notes.push(['bad', `Синхронизация: ${state.sync.lastError}`])
    if (!state.agora) notes.push(['bad', 'На сервере не установлен agora-rtc-sdk-ng — прямой эфир недоступен.'])
    if (!state.devices.length && state.petkitConfigured && !state.sync.lastError) notes.push(['', state.sync.lastEnd ? 'На аккаунте нет устройств с камерой.' : 'Ждём первую синхронизацию…'])
    for (const a of state.alerts ?? []) notes.push([a.level === 'bad' ? 'bad' : '', a.text, `${a.key}@${a.since}`])
    // Закрытое крестиком не показываем, пока не начнётся новая тревога (другой since) или не поменяется текст
    const keyed = notes.map(([cls, t, key]) => ({ cls, t, key: key || t }))
    const live = new Set(keyed.map((n) => n.key))
    for (const k of dismissed) if (!live.has(k)) dismissed.delete(k)
    saveDismissed()
    setHtml(
        $('#notice'),
        keyed
            .filter((n) => !dismissed.has(n.key))
            .map((n) => `<div class="note ${n.cls}"><span>${esc(n.t)}</span><button class="ghost small" data-dismiss="${esc(n.key)}" title="Скрыть">✕</button></div>`)
            .join('')
    )
    const n = (state.alerts ?? []).length
    $('#tabs [data-tab="health"]').innerHTML = n ? `Здоровье <span class="count">${n}</span>` : 'Здоровье'
}

const dismissed = new Set()
try {
    for (const k of JSON.parse(localStorage.getItem('pk_dismissed') || '[]')) dismissed.add(k)
} catch {
    // хранилище недоступно — просто не помним
}
function saveDismissed() {
    try {
        localStorage.setItem('pk_dismissed', JSON.stringify([...dismissed]))
    } catch {
        // не страшно
    }
}
$('#notice').addEventListener('click', (e) => {
    const b = e.target.closest('[data-dismiss]')
    if (!b) return
    dismissed.add(b.dataset.dismiss)
    saveDismissed()
    b.closest('.note').remove()
    $('#notice').dataset.sig = ''
})

/** Кнопка управления устройством (уборка, промывка…). */
async function runAction(id, btn) {
    if (btn.dataset.confirm && !confirm(btn.dataset.confirm)) return
    const label = btn.textContent
    btn.disabled = true
    btn.textContent = '…'
    try {
        await api('POST', `/api/devices/${id}/action`, { action: btn.dataset.act })
        toast(`«${label}» — команда отправлена`)
        setTimeout(refreshState, 6000)
        setTimeout(refreshState, 17000)
    } catch (err) {
        toast(err.message, true)
    } finally {
        btn.disabled = false
        btn.textContent = label
    }
}

function camCard(d) {
    const el = document.createElement('div')
    el.className = 'cam'
    el.dataset.id = d.deviceId
    el.innerHTML = `
        <div class="cam-video">
            <div class="placeholder">нет снимка</div>
            <img class="preview hidden" alt="">
            <div class="player"></div>
            <span class="badge hidden"></span>
            <button class="play" title="Смотреть эфир">▶</button>
            <div class="overlay"></div>
        </div>
        <div class="cam-foot">
            <div class="cam-title"><b class="name"></b><span class="muted small kind"></span></div>
            <div class="chips"></div>
            <div class="muted small info"></div>
            <div class="actions">
                <button class="small act-live">Эфир</button>
                <button class="small ghost act-sound hidden" title="Звук">🔇</button>
                <button class="small ghost act-full hidden" title="Во весь экран">⛶</button>
                <button class="small ghost act-shot hidden" title="Сохранить кадр">📷</button>
                <button class="small ghost act-rec hidden" title="Записать эфир в файл">⏺ Запись</button>
                <button class="small ghost act-media">Записи</button>
            </div>
            <div class="actions dev-actions"></div>
        </div>`
    $('.play', el).addEventListener('click', () => toggleLive(d.deviceId))
    $('.act-live', el).addEventListener('click', () => toggleLive(d.deviceId))
    $('.act-rec', el).addEventListener('click', () => lives.get(d.deviceId)?.toggleRecord())
    $('.dev-actions', el).addEventListener('click', (e) => {
        const b = e.target.closest('[data-act]')
        if (!b) return
        if (b.dataset.act === 'feeding') openFeeding(d.deviceId)
        else runAction(d.deviceId, b)
    })
    $('.act-sound', el).addEventListener('click', () => lives.get(d.deviceId)?.toggleSound())
    $('.act-full', el).addEventListener('click', () => {
        const v = $('.cam-video', el)
        if (document.fullscreenElement) document.exitFullscreen()
        else (v.requestFullscreen || v.webkitRequestFullscreen)?.call(v)
    })
    $('.act-shot', el).addEventListener('click', () => lives.get(d.deviceId)?.snapshot(false))
    $('.act-media', el).addEventListener('click', () => {
        $('#fDevice').value = d.deviceId
        openTab('media')
    })
    return el
}

function renderCams() {
    const root = $('#cams')
    const ids = new Set(state.devices.map((d) => d.deviceId))
    for (const el of $$('.cam', root)) if (!ids.has(el.dataset.id)) el.remove()
    for (const d of state.devices) {
        let el = $(`.cam[data-id="${CSS.escape(d.deviceId)}"]`, root)
        if (!el) root.append((el = camCard(d)))
        $('.name', el).textContent = d.name
        $('.kind', el).textContent = `${KIND_LABEL[d.kind] ?? ''} ${d.deviceType.toUpperCase()}`
        const info = [`последнее событие ${fmtTime(d.lastEventTs)}`]
        info.push(d.carePlus ? `Care+ до ${new Date(d.carePlusUntil).toLocaleDateString('ru-RU')}` : 'без Care+ — видео событий нет, только снимки')
        if (d.error) info.push(`ошибка: ${d.error}`)
        $('.info', el).textContent = info.join(' · ')
        setHtml(
            $('.chips', el),
            [...(d.busy ? [{ t: d.busy, lvl: 'busy' }] : []), ...(d.chips ?? [])].map((c) => `<span class="chip ${esc(c.lvl)}">${esc(c.t)}</span>`).join('')
        )
        const acts = [...(d.canFeed ? [{ id: 'feeding', label: '🥣 Кормление', confirm: '' }] : []), ...(d.actions ?? [])]
        setHtml(
            $('.dev-actions', el),
            acts.map((a) => `<button class="small ghost" data-act="${esc(a.id)}" data-confirm="${esc(a.confirm)}">${esc(a.label)}</button>`).join('')
        )
        const img = $('.preview', el)
        if (d.preview && img.dataset.src !== d.preview) {
            img.dataset.src = d.preview
            img.src = d.preview
            img.onload = () => {
                img.classList.remove('hidden')
                $('.placeholder', el).classList.add('hidden')
            }
        }
        if (!lives.has(d.deviceId)) {
            const badge = $('.badge', el)
            badge.classList.toggle('hidden', !d.previewTs)
            badge.classList.remove('live')
            badge.textContent = d.previewTs ? `снимок ${fmtTime(d.previewTs)}` : ''
        }
    }
}

function fillDeviceSelects() {
    const sel = $('#fDevice')
    const cur = sel.value
    const opts = ['<option value="">Все устройства</option>', ...state.devices.map((d) => `<option value="${esc(d.deviceId)}">${esc(d.name)}</option>`)]
    if (sel.options.length !== opts.length) {
        sel.innerHTML = opts.join('')
        sel.value = cur
    }
}

$('#syncNow').addEventListener('click', async () => {
    const ok = await api('POST', '/api/sync').catch((err) => alert(err.message))
    if (ok && !ok.ok) alert('Синхронизация уже идёт')
    setTimeout(refreshState, 1000)
})

// ---------- Прямой эфир (Agora) ----------

let agoraPromise = null
function loadAgora() {
    if (window.AgoraRTC) return Promise.resolve(window.AgoraRTC)
    agoraPromise ??= new Promise((resolve, reject) => {
        const s = document.createElement('script')
        s.src = '/vendor/agora.js'
        s.onload = () => {
            window.AgoraRTC.setLogLevel(3) // только предупреждения и ошибки
            window.AgoraRTC.disableLogUpload?.() // не отправлять логи в Agora
            resolve(window.AgoraRTC)
        }
        s.onerror = () => {
            agoraPromise = null
            reject(new Error('Не загрузился Agora SDK'))
        }
        document.head.append(s)
    })
    return agoraPromise
}

const lives = new Map()

class LivePlayer {
    constructor(deviceId) {
        this.id = deviceId
        this.el = $(`.cam[data-id="${CSS.escape(deviceId)}"]`)
        this.client = null
        this.sid = null
        this.muted = true
        this.stopped = false
        this.videoTrack = null
        this.audioTrack = null
        this.since = 0
    }

    setStatus(text, cls = '') {
        const o = $('.overlay', this.el)
        o.textContent = text
        o.className = `overlay ${cls}`
    }

    setUi(active) {
        $('.play', this.el).classList.toggle('hidden', active)
        $('.act-live', this.el).textContent = active ? 'Стоп' : 'Эфир'
        $('.act-live', this.el).classList.toggle('ghost', active)
        for (const c of ['.act-sound', '.act-full', '.act-shot']) $(c, this.el).classList.toggle('hidden', !active)
        $('.act-rec', this.el).classList.toggle('hidden', !active || typeof MediaRecorder === 'undefined')
    }

    /** Запись эфира в файл прямо в браузере (mp4, если браузер умеет, иначе webm). */
    toggleRecord() {
        if (this.rec) {
            this.rec.stop()
            return
        }
        const tracks = [this.videoTrack?.getMediaStreamTrack?.(), this.audioTrack?.getMediaStreamTrack?.()].filter(Boolean)
        if (!tracks.length) return toast('Видео ещё не пришло — запись начнётся, когда появится картинка', true)
        const type = ['video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t))
        let rec
        try {
            rec = new MediaRecorder(new MediaStream(tracks), type ? { mimeType: type } : undefined)
        } catch (err) {
            return toast(`Запись не поддерживается: ${err.message}`, true)
        }
        const chunks = []
        const btn = $('.act-rec', this.el)
        const name = state?.devices.find((d) => d.deviceId === this.id)?.name || this.id
        rec.ondataavailable = (e) => e.data.size && chunks.push(e.data)
        rec.onstop = () => {
            clearInterval(this.recTick)
            this.rec = null
            btn.textContent = '⏺ Запись'
            btn.classList.remove('rec-on')
            if (!chunks.length) return
            const blob = new Blob(chunks, { type: rec.mimeType })
            const ext = rec.mimeType.includes('mp4') ? 'mp4' : 'webm'
            const a = document.createElement('a')
            a.href = URL.createObjectURL(blob)
            a.download = `${name}_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${ext}`
            a.click()
            setTimeout(() => URL.revokeObjectURL(a.href), 60_000)
            toast(`Запись сохранена: ${a.download}`)
        }
        rec.start(1000)
        this.rec = rec
        const since = Date.now()
        btn.classList.add('rec-on')
        const tick = () => (btn.textContent = `⏹ ${fmtDur((Date.now() - since) / 1000)}`)
        tick()
        this.recTick = setInterval(tick, 1000)
    }

    async start() {
        this.setUi(true)
        this.setStatus('Будим камеру…')
        try {
            const AgoraRTC = await loadAgora()
            const info = await api('POST', `/api/live/${this.id}/start`)
            if (this.stopped) return api('POST', '/api/live/stop', { sid: info.sid })
            this.sid = info.sid
            this.info = info
            this.client = AgoraRTC.createClient({ mode: 'live', codec: 'h264' })
            this.client.on('user-published', (user, type) => this.onPublished(user, type))
            this.client.on('user-unpublished', (user, type) => {
                if (type === 'video') this.setStatus('Камера прервала видео…', 'warn')
            })
            this.client.on('connection-state-change', (cur, prev, reason) => {
                if (this.stopped) return
                if (cur === 'DISCONNECTED') this.fail(`Связь с Agora потеряна${reason ? ` (${reason})` : ''}`)
                else if (cur === 'RECONNECTING') this.setStatus('Переподключение…', 'warn')
                else if (cur === 'CONNECTED' && this.videoTrack) this.setStatus('')
            })
            this.client.on('token-privilege-will-expire', () => this.renew())
            await this.client.setClientRole('host')
            this.setStatus('Подключаемся к видео…')
            await this.client.join(info.appId, info.channel, info.token, info.uid)
            this.keepTimer = setInterval(() => this.keepalive(), 5000)
            this.waitTimer = setTimeout(() => {
                if (!this.videoTrack && !this.stopped) this.setStatus('Камера не присылает видео. Возможно, она спит или включена приватность.', 'warn')
            }, 20000)
        } catch (err) {
            this.fail(err.message)
        }
    }

    async onPublished(user, type) {
        try {
            await this.client.subscribe(user, type)
        } catch (err) {
            this.setStatus(`Не удалось подписаться на ${type}: ${err.message}`, 'bad')
            return
        }
        if (type === 'video') {
            this.videoTrack = user.videoTrack
            this.videoTrack.play($('.player', this.el), { fit: 'contain' })
            $('.preview', this.el).classList.add('hidden')
            $('.placeholder', this.el).classList.add('hidden')
            this.setStatus('')
            if (!this.since) {
                this.since = Date.now()
                this.tick = setInterval(() => this.updateBadge(), 1000)
                this.updateBadge()
                // Кадр эфира — новое превью карточки
                setTimeout(() => this.snapshot(true), 4000)
            }
        }
        if (type === 'audio') {
            this.audioTrack = user.audioTrack
            if (!this.muted) this.audioTrack.play()
        }
    }

    updateBadge() {
        const b = $('.badge', this.el)
        b.classList.remove('hidden')
        b.classList.add('live')
        b.textContent = `● ${fmtDur((Date.now() - this.since) / 1000)}`
        b.classList.add('mono')
    }

    async keepalive() {
        if (!this.sid) return
        try {
            const r = await api('POST', '/api/live/keepalive', { sid: this.sid })
            if (!r.ok) this.fail(r.error || 'Эфир закрыт сервером')
        } catch (err) {
            this.setStatus(`Нет связи с панелью: ${err.message}`, 'warn')
        }
    }

    async renew() {
        try {
            const r = await api('POST', '/api/live/renew', { sid: this.sid })
            if (r.sameChannel && r.uid === this.info.uid) await this.client.renewToken(r.token)
            else this.restart()
        } catch (err) {
            this.setStatus(`Токен не обновлён: ${err.message}`, 'warn')
        }
    }

    async restart() {
        await this.stop(true)
        startLive(this.id)
    }

    toggleSound() {
        this.muted = !this.muted
        $('.act-sound', this.el).textContent = this.muted ? '🔇' : '🔊'
        if (!this.audioTrack) return
        if (this.muted) this.audioTrack.stop()
        else this.audioTrack.play()
    }

    /** Кадр из эфира: auto — тихо отправить на сервер как превью; иначе ещё и скачать. */
    async snapshot(auto) {
        if (!this.videoTrack) return
        const frame = this.videoTrack.getCurrentFrameData?.()
        if (!frame) return
        const c = document.createElement('canvas')
        c.width = frame.width
        c.height = frame.height
        c.getContext('2d').putImageData(frame, 0, 0)
        const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85))
        if (!blob) return
        api('POST', `/api/devices/${this.id}/snapshot`, blob).catch(() => null)
        if (!auto) {
            const a = document.createElement('a')
            a.href = URL.createObjectURL(blob)
            a.download = `petkit_${this.id}_${new Date().toISOString().replace(/[:.]/g, '-')}.jpg`
            a.click()
            setTimeout(() => URL.revokeObjectURL(a.href), 5000)
        }
    }

    fail(msg) {
        this.stop(false).then(() => this.setStatus(msg, 'bad'))
    }

    async stop(silent) {
        if (this.stopped && !this.client) return
        this.stopped = true
        if (this.rec) this.rec.stop() // сохранить то, что успели записать
        clearInterval(this.keepTimer)
        clearInterval(this.tick)
        clearTimeout(this.waitTimer)
        lives.delete(this.id)
        const sid = this.sid
        this.sid = null
        try {
            this.audioTrack?.stop()
            this.videoTrack?.stop()
            await this.client?.leave()
        } catch {
            // уже отключены
        }
        this.client = null
        if (sid) {
            if (silent === 'beacon') navigator.sendBeacon('/api/live/stop-beacon', JSON.stringify({ sid }))
            else api('POST', '/api/live/stop', { sid }).catch(() => null)
        }
        if (!this.el?.isConnected) return
        $('.player', this.el).innerHTML = ''
        const img = $('.preview', this.el)
        if (img.dataset.src) img.classList.remove('hidden')
        else $('.placeholder', this.el).classList.remove('hidden')
        this.setUi(false)
        this.setStatus('')
        $('.act-sound', this.el).textContent = '🔇'
        refreshState()
    }
}

function startLive(id) {
    if (lives.has(id)) return
    const p = new LivePlayer(id)
    lives.set(id, p)
    p.start()
}

function toggleLive(id) {
    if (lives.has(id)) lives.get(id).stop()
    else startLive(id)
}

function stopAllLive(beacon) {
    for (const p of [...lives.values()]) p.stop(beacon ? 'beacon' : false)
}

$('#allLive').addEventListener('click', () => {
    openTab('cams') // кнопка в боковом меню — эфир смотрят на «Камерах»
    for (const d of state?.devices ?? []) startLive(d.deviceId)
})
$('#stopAll').addEventListener('click', () => stopAllLive(false))
window.addEventListener('pagehide', () => stopAllLive(true))

// ---------- Записи ----------

let mediaItems = []
let mediaTotal = 0
let modalIndex = -1

function fillTypeSelect() {
    const sel = $('#fType')
    if (sel.options.length > 1) return
    sel.innerHTML = `<option value="">Все события</option>${Object.entries(eventTypes)
        .map(([k, v]) => `<option value="${k}">${v.icon} ${esc(v.label)}</option>`)
        .join('')}`
}

async function loadMedia(reset) {
    if (reset) {
        mediaItems = []
        $('#media').innerHTML = ''
    }
    const q = new URLSearchParams({ limit: 60, offset: mediaItems.length })
    if ($('#fDevice').value) q.set('device', $('#fDevice').value)
    if ($('#fType').value) q.set('type', $('#fType').value)
    const day = $('#fDate').value
    if (day) q.set('day', day)
    else if ($('#fPeriod').value) q.set('from', Math.floor(Date.now() / 1000 - Number($('#fPeriod').value) * 86400))
    $('#fPeriod').disabled = Boolean(day)
    $('#fDateClear').classList.toggle('hidden', !day)
    if ($('#fVideo').checked) q.set('video', '1')
    let r
    try {
        r = await api('GET', `/api/media?${q}`)
    } catch (err) {
        $('#mediaCount').textContent = err.message
        return
    }
    mediaTotal = r.total
    const start = mediaItems.length
    mediaItems.push(...r.items)
    $('#media').insertAdjacentHTML('beforeend', r.items.map((it, i) => mediaCard(it, start + i)).join(''))
    $('#mediaCount').textContent = mediaTotal ? `${mediaTotal} шт.` : 'Записей нет'
    $('#more').classList.toggle('hidden', mediaItems.length >= mediaTotal)
}

function statusText(it) {
    if (it.video) return it.duration ? fmtDur(it.duration) : 'видео'
    return { pending: 'видео ждём', no_care: 'фото', none: 'фото', error: 'ошибка видео', na: 'фото' }[it.videoStatus] ?? 'фото'
}

function mediaCard(it, i) {
    const ev = evLabel(it.eventType)
    return `<div class="item" data-i="${i}">
        <div class="thumb">
            ${it.thumb ? `<img loading="lazy" src="${esc(it.thumb)}" alt="">` : ''}
            <span class="dur mono">${it.video ? '▶ ' : ''}${esc(statusText(it))}</span>
            ${it.tg?.sent ? '<span class="tg" title="Отправлено в Telegram">✈</span>' : ''}
        </div>
        <div class="meta">
            <div class="line"><span>${ev.icon} ${esc(ev.label)}</span><span class="muted mono">${fmtTime(it.ts)}</span></div>
            <div class="muted small">${esc(it.deviceName)}${it.petName ? ` · ${esc(it.petName)}` : ''}</div>
        </div>
    </div>`
}

$('#media').addEventListener('click', (e) => {
    const card = e.target.closest('.item')
    if (card) openModal(Number(card.dataset.i))
})
$('#more').addEventListener('click', () => loadMedia(false))
for (const id of ['#fDevice', '#fType', '#fPeriod', '#fVideo', '#fDate']) $(id).addEventListener('change', () => loadMedia(true))
$('#fDateClear').addEventListener('click', () => {
    $('#fDate').value = ''
    loadMedia(true)
})

// Скорость воспроизведения: ролики по 1–2 минуты, большую часть времени в кадре пусто
let playRate = 1
try {
    playRate = Number(localStorage.getItem('pk_rate')) || 1
} catch {
    // хранилище недоступно
}
function applyRate() {
    const v = $('#modalMedia video')
    if (v) v.playbackRate = playRate
    for (const b of $$('#mSpeed button')) b.classList.toggle('active', Number(b.dataset.rate) === playRate)
}
$('#mSpeed').addEventListener('click', (e) => {
    const b = e.target.closest('[data-rate]')
    if (!b) return
    playRate = Number(b.dataset.rate)
    try {
        localStorage.setItem('pk_rate', String(playRate))
    } catch {
        // не страшно
    }
    applyRate()
})

function openModal(i) {
    const it = mediaItems[i]
    if (!it) return
    modalIndex = i
    const ev = evLabel(it.eventType)
    $('#modalMedia').innerHTML = it.video
        ? `<video src="${esc(it.video)}" controls autoplay playsinline ${it.thumb ? `poster="${esc(it.thumb)}"` : ''}></video>`
        : `<img src="${esc(it.image || it.thumb)}" alt="">`
    $('#mSpeed').classList.toggle('hidden', !it.video)
    const v = $('#modalMedia video')
    if (v) v.addEventListener('loadedmetadata', applyRate, { once: true })
    applyRate()
    const extra = []
    if (it.petName) extra.push(`🐱 ${esc(it.petName)}`)
    if (it.info?.weightG > 0) extra.push(`⚖️ ${(it.info.weightG / 1000).toFixed(2)} кг`)
    if (it.info?.durationSec > 0) extra.push(`⏱ ${fmtDur(it.info.durationSec)}`)
    if (!it.video && it.videoStatus === 'pending') extra.push('видео ещё не загружено в облако')
    if (!it.video && it.videoStatus === 'no_care') extra.push('видео нет: не активна Care+')
    if (it.tg?.error && !it.tg.sent) extra.push(`Telegram: ${esc(it.tg.error)}`)
    $('#modalInfo').innerHTML = `<div><b>${ev.icon} ${esc(ev.label)}</b> · ${esc(it.deviceName)} · <span class="mono">${fmtTime(it.ts)}</span></div>
        <div class="muted small">${extra.join(' · ')}${it.bytes ? ` · ${fmtBytes(it.bytes)}` : ''}</div>`
    $('#mDownload').href = `${it.video || it.image}?dl=1`
    $('#mTelegram').disabled = false
    $('#mTelegram').textContent = it.tg?.sent ? 'В Telegram ещё раз' : 'В Telegram'
    $('#mPrev').disabled = i <= 0
    $('#mNext').disabled = i >= mediaItems.length - 1
    $('#modal').classList.remove('hidden')
}

function closeModal() {
    $('#modal').classList.add('hidden')
    $('#modalMedia').innerHTML = ''
    modalIndex = -1
}

$('#modalClose').addEventListener('click', closeModal)
$('#modal').addEventListener('click', (e) => {
    if (e.target.id === 'modal') closeModal()
})
$('#mPrev').addEventListener('click', () => openModal(modalIndex - 1))
$('#mNext').addEventListener('click', async () => {
    if (modalIndex >= mediaItems.length - 2 && mediaItems.length < mediaTotal) await loadMedia(false)
    openModal(modalIndex + 1)
})
document.addEventListener('keydown', (e) => {
    if (modalIndex < 0) return
    if (e.key === 'Escape') closeModal()
    if (e.key === 'ArrowLeft' && modalIndex > 0) openModal(modalIndex - 1)
    if (e.key === 'ArrowRight') $('#mNext').click()
})
$('#mTelegram').addEventListener('click', async () => {
    const it = mediaItems[modalIndex]
    const btn = $('#mTelegram')
    btn.disabled = true
    btn.textContent = 'Отправляю…'
    try {
        await api('POST', `/api/media/${encodeURIComponent(it.key)}/telegram`)
        it.tg = { sent: true }
        btn.textContent = 'Отправлено ✓'
    } catch (err) {
        btn.textContent = 'В Telegram'
        btn.disabled = false
        alert(err.message)
    }
})
$('#mDelete').addEventListener('click', async () => {
    const it = mediaItems[modalIndex]
    if (!confirm('Удалить запись с сервера?')) return
    try {
        await api('DELETE', `/api/media/${encodeURIComponent(it.key)}`)
        closeModal()
        loadMedia(true)
    } catch (err) {
        alert(err.message)
    }
})

// ---------- Настройки ----------

function flash(form, text, bad = false) {
    const m = $('.msg', form)
    m.textContent = text
    m.classList.toggle('bad', bad)
    if (!bad) setTimeout(() => m.textContent === text && (m.textContent = ''), 4000)
}

async function loadSettings() {
    let s
    try {
        s = await api('GET', '/api/settings')
    } catch {
        return
    }
    eventTypes = s.eventTypes
    const p = $('#sPetkit')
    p.username.value = s.petkit.username
    p.password.value = ''
    p.password.placeholder = s.petkit.hasPassword ? 'не менять' : 'не задан'
    p.region.value = s.petkit.region
    p.timezone.value = s.petkit.timezone

    const t = $('#sTelegram')
    t.enabled.checked = s.telegram.enabled
    t.token.value = ''
    t.token.placeholder = s.telegram.hasToken ? `${s.telegram.tokenHint} (сохранён, введите новый, чтобы заменить)` : '123456789:AA…'
    t.chatId.value = s.telegram.chatId
    t.photoFallback.checked = s.telegram.photoFallback
    $('#tgEvents').innerHTML = Object.entries(s.eventTypes)
        .map(([k, v]) => `<label class="chk"><input type="checkbox" data-ev="${k}" ${s.telegram.events[k] ? 'checked' : ''}> ${v.icon} ${esc(v.label)}</label>`)
        .join('')
    $('#tgDevices').innerHTML =
        (state?.devices ?? [])
            .map((d) => `<label class="chk"><input type="checkbox" data-dev="${esc(d.deviceId)}" ${s.telegram.devices[d.deviceId] !== false ? 'checked' : ''}> ${esc(d.name)}</label>`)
            .join('') || '<span class="muted small">Устройства появятся после первой синхронизации</span>'

    const y = $('#sSync')
    for (const k of SYNC_FIELDS) y[k].value = s.sync[k]
    $('#shortEvents').innerHTML = Object.entries(s.eventTypes)
        .map(([k, v]) => `<label class="chk"><input type="checkbox" data-short="${k}" ${s.sync.shortEvents?.[k] ? 'checked' : ''}> ${v.icon} ${esc(v.label)}</label>`)
        .join('')

    const h = $('#sHealth')
    for (const k of HEALTH_FIELDS) h[k].value = s.health[k]
    h.telegram.checked = s.health.telegram
    h.deviceWarnings.checked = s.health.deviceWarnings
    renderSysInfo()
}

const SYNC_FIELDS = ['intervalMin', 'retentionDays', 'minFreeGb', 'videoWaitHours', 'shortHours']
const HEALTH_FIELDS = ['noToiletHours', 'manyToiletPerDay', 'weightChangePct', 'noDrinkHours', 'noEatHours', 'offlineMinutes', 'syncFailMinutes']

$('#sHealth').addEventListener('submit', async (e) => {
    e.preventDefault()
    const f = e.target
    try {
        await api('POST', '/api/settings', {
            health: { ...Object.fromEntries(HEALTH_FIELDS.map((k) => [k, Number(f[k].value)])), telegram: f.telegram.checked, deviceWarnings: f.deviceWarnings.checked },
        })
        flash(f, 'Сохранено')
    } catch (err) {
        flash(f, err.message, true)
    }
})

function renderSysInfo() {
    if (!state) return
    const lines = [
        `ffmpeg: ${state.ffmpeg || 'не найден'}`,
        `Agora SDK для эфира: ${state.agora ? 'есть' : 'не установлен'}`,
        state.disk ? `Диск: свободно ${fmtBytes(state.disk.free)} из ${fmtBytes(state.disk.total)}` : '',
        `Архив: ${state.store.videos} видео, ${state.store.images} снимков, ${fmtBytes(state.store.bytes)}`,
    ]
    $('#sysInfo').innerHTML = lines
        .filter(Boolean)
        .map((l) => `<div>${esc(l)}</div>`)
        .join('')
}

$('#sPetkit').addEventListener('submit', async (e) => {
    e.preventDefault()
    const f = e.target
    try {
        await api('POST', '/api/settings', {
            petkit: { username: f.username.value, password: f.password.value, region: f.region.value, timezone: f.timezone.value },
        })
        flash(f, 'Сохранено, синхронизация запущена')
        f.password.value = ''
        setTimeout(refreshState, 1500)
    } catch (err) {
        flash(f, err.message, true)
    }
})

function telegramPayload(f) {
    return {
        enabled: f.enabled.checked,
        token: f.token.value,
        chatId: f.chatId.value,
        photoFallback: f.photoFallback.checked,
        events: Object.fromEntries($$('#tgEvents input').map((i) => [i.dataset.ev, i.checked])),
        devices: Object.fromEntries($$('#tgDevices input').map((i) => [i.dataset.dev, i.checked])),
    }
}

$('#sTelegram').addEventListener('submit', async (e) => {
    e.preventDefault()
    const f = e.target
    try {
        await api('POST', '/api/settings', { telegram: telegramPayload(f) })
        flash(f, 'Сохранено')
        loadSettings()
        refreshState()
    } catch (err) {
        flash(f, err.message, true)
    }
})

$('#tgFind').addEventListener('click', async () => {
    const f = $('#sTelegram')
    $('#tgChats').innerHTML = '<span class="muted small">Ищу…</span>'
    try {
        const r = await api('POST', '/api/telegram/chats', { token: f.token.value })
        $('#tgChats').innerHTML = r.chats.length
            ? `<span class="muted small">Бот ${esc(r.bot)}. Выберите чат:</span>${r.chats
                  .map((c) => `<button type="button" class="ghost" data-chat="${esc(c.id)}">${esc(c.title)} <span class="muted">${esc(c.id)}</span></button>`)
                  .join('')}`
            : `<span class="muted small">Бот ${esc(r.bot)} пока не получал сообщений — напишите ему что-нибудь и нажмите ещё раз.</span>`
    } catch (err) {
        $('#tgChats').innerHTML = `<span class="err small">${esc(err.message)}</span>`
    }
})
$('#tgChats').addEventListener('click', (e) => {
    const b = e.target.closest('[data-chat]')
    if (b) $('#sTelegram').chatId.value = b.dataset.chat
})
$('#tgTest').addEventListener('click', async () => {
    const f = $('#sTelegram')
    try {
        // Сначала сохраняем то, что введено, — тест идёт по сохранённым настройкам
        await api('POST', '/api/settings', { telegram: telegramPayload(f) })
        await api('POST', '/api/telegram/test')
        flash(f, 'Тестовое сообщение отправлено')
        loadSettings()
    } catch (err) {
        flash(f, err.message, true)
    }
})

$('#sSync').addEventListener('submit', async (e) => {
    e.preventDefault()
    const f = e.target
    try {
        await api('POST', '/api/settings', {
            sync: {
                ...Object.fromEntries(SYNC_FIELDS.map((k) => [k, Number(f[k].value)])),
                shortEvents: Object.fromEntries($$('#shortEvents input').map((i) => [i.dataset.short, i.checked])),
            },
        })
        flash(f, 'Сохранено')
    } catch (err) {
        flash(f, err.message, true)
    }
})

$('#sPassword').addEventListener('submit', async (e) => {
    e.preventDefault()
    const f = e.target
    try {
        await api('POST', '/api/password', { current: f.current.value, next: f.next.value })
        f.reset()
        flash(f, 'Пароль изменён')
    } catch (err) {
        flash(f, err.message, true)
    }
})

// ---------- Графики (SVG, без библиотек) ----------

const CH_W = 280
const CH_H = 64

/** Столбики одного ряда: скругление сверху, основание ровное, зазор 2 px, подсказка на всю высоту. */
function barChart(values, tips, { height = CH_H } = {}) {
    const n = values.length
    const max = Math.max(1, ...values)
    const slot = CH_W / n
    const w = Math.max(2, slot - 2)
    const bars = values
        .map((v, i) => {
            const x = i * slot + 1
            const h = v > 0 ? Math.max(3, (v / max) * (height - 4)) : 0
            const y = height - h
            const r = Math.min(4, w / 2, h)
            const bar = h ? `<path class="bar" d="M${x},${height} V${y + r} Q${x},${y} ${x + r},${y} H${x + w - r} Q${x + w},${y} ${x + w},${y + r} V${height} Z"/>` : ''
            return `${bar}<rect class="hit" x="${i * slot}" y="0" width="${slot}" height="${height}" data-tip="${esc(tips[i])}"/>`
        })
        .join('')
    return `<svg class="chart" viewBox="0 0 ${CH_W} ${height}" role="img"><line class="base" x1="0" x2="${CH_W}" y1="${height - 0.5}" y2="${height - 0.5}"/>${bars}</svg>`
}

/** Линия с точками; null — нет данных (разрыв). */
function lineChart(values, tips, { height = CH_H } = {}) {
    const pts = values.map((v, i) => (v === null ? null : { i, v }))
    const real = pts.filter(Boolean)
    if (!real.length) return '<div class="chart-empty muted small">пока нет данных</div>'
    let lo = Math.min(...real.map((p) => p.v))
    let hi = Math.max(...real.map((p) => p.v))
    if (hi - lo < 0.2) {
        lo -= 0.1
        hi += 0.1
    }
    const slot = CH_W / values.length
    const X = (i) => i * slot + slot / 2
    const Y = (v) => 6 + (1 - (v - lo) / (hi - lo)) * (height - 12)
    let d = ''
    let prev = null
    for (const p of pts) {
        if (!p) {
            prev = null
            continue
        }
        d += `${prev ? 'L' : 'M'}${X(p.i).toFixed(1)},${Y(p.v).toFixed(1)} `
        prev = p
    }
    const dots = real.map((p) => `<circle class="dot" cx="${X(p.i).toFixed(1)}" cy="${Y(p.v).toFixed(1)}" r="4"/>`).join('')
    const hits = values.map((v, i) => `<rect class="hit" x="${i * slot}" y="0" width="${slot}" height="${height}" data-tip="${esc(tips[i])}"/>`).join('')
    return `<svg class="chart" viewBox="0 0 ${CH_W} ${height}" role="img"><path class="line" d="${d}"/>${dots}${hits}</svg>`
}

function chartBlock(title, svg, left, right, extra = '') {
    return `<div class="chart-block"><div class="chart-title"><span>${esc(title)}</span><span class="muted mono">${extra}</span></div>${svg}<div class="chart-axis muted small"><span>${esc(left)}</span><span>${esc(right)}</span></div></div>`
}

// Подсказка у столбика/точки
document.addEventListener('pointerover', (e) => {
    const t = e.target.closest?.('[data-tip]')
    const tip = $('#tip')
    if (!t) return tip.classList.add('hidden')
    tip.textContent = t.dataset.tip
    tip.classList.remove('hidden')
    const r = t.getBoundingClientRect()
    const x = Math.min(window.innerWidth - tip.offsetWidth - 8, Math.max(8, r.left + r.width / 2 - tip.offsetWidth / 2))
    tip.style.left = `${x}px`
    tip.style.top = `${Math.max(8, r.top - tip.offsetHeight - 6)}px`
})
document.addEventListener('scroll', () => $('#tip').classList.add('hidden'), true)

// ---------- Здоровье ----------

const dayLabel = (d) => `${d.slice(6, 8)}.${d.slice(4, 6)}`
const TIMES = ['раз', 'раза', 'раз']
const TOILETS = ['поход в лоток', 'похода в лоток', 'походов в лоток']
/** «ели 7 раз», «5 походов в лоток», «пили 4 раза». */
function mainPhrase(main, n) {
    if (main === 'eat') return `ели ${n} ${plural(n, TIMES)}`
    if (main === 'drink') return `пили ${n} ${plural(n, TIMES)}`
    if (main === 'toilet') return `${n} ${plural(n, TOILETS)}`
    return `${n} ${plural(n, ['событие', 'события', 'событий'])}`
}

async function loadHealth() {
    let h
    try {
        h = await api('GET', '/api/health')
    } catch (err) {
        $('#hNote').textContent = err.message
        return
    }
    const days = h.days
    const dl = days.map(dayLabel)
    setHtml($('#hAlerts'), (h.alerts ?? []).map((a) => `<div class="note ${a.level === 'bad' ? 'bad' : ''}">${esc(a.text)}</div>`).join(''))

    setHtml(
        $('#hPets'),
        h.pets
            .map((p) => {
                const w = p.weight
                const ch = w.change
                const t = p.toilet
                const facts = [
                    `за сутки ${mainPhrase('toilet', t.last24h)}`,
                    t.lastTs ? `последний ${fmtAgo(t.lastTs)}` : 'походов пока не видно',
                    t.avgDurSec ? `в среднем ${fmtDur(t.avgDurSec)}` : '',
                ].filter(Boolean)
                const weightTips = w.daily.map((v, i) => `${dl[i]}: ${v === null ? 'нет взвешиваний' : `${v.toFixed(2)} кг`}`)
                const toiletTips = t.perDay.map((v, i) => `${dl[i]}: ${mainPhrase('toilet', v)}`)
                const known = w.daily.filter((v) => v !== null)
                const range = known.length ? `${Math.min(...known).toFixed(2)}–${Math.max(...known).toFixed(2)}` : ''
                const chText = [range, ch ? `${ch.pct > 0 ? '+' : ''}${ch.pct}% за 2 нед.` : ''].filter(Boolean).join(' · ')
                return `<div class="card hcard">
                    <div class="hcard-head"><b>🐱 ${esc(p.name)}</b><span class="big mono">${w.latestKg ? `${w.latestKg.toFixed(2)} кг` : '—'}</span></div>
                    <div class="muted small">${esc(facts.join(' · '))}</div>
                    ${chartBlock('Вес по дням, кг', lineChart(w.daily, weightTips), dl[0], dl.at(-1), esc(chText))}
                    ${chartBlock('Походы в лоток по дням', barChart(t.perDay, toiletTips), dl[0], dl.at(-1), `макс ${Math.max(...t.perDay)}`)}
                </div>`
            })
            .join('')
    )
    $('#hPetsNote').textContent = h.unknownToilet24h ? `Лоток не узнал питомца: ${mainPhrase('toilet', h.unknownToilet24h)} за сутки.` : ''

    const hourLabels = (() => {
        const now = new Date()
        return Array.from({ length: 24 }, (_, i) => {
            const d = new Date(now.getTime() - (23 - i) * 3600_000)
            return new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', timeZone: tz }).format(d)
        })
    })()
    setHtml(
        $('#hDevices'),
        h.devices
            .map((d) => {
                const facts = [`за сутки ${mainPhrase(d.main, d.last24h)}`, d.lastTs ? `последний ${fmtAgo(d.lastTs)}` : '']
                if (d.avgDurSec) facts.push(`в среднем ${fmtDur(d.avgDurSec)}`)
                if (d.petsNear24h) facts.push(`питомец рядом ${d.petsNear24h} ${plural(d.petsNear24h, TIMES)}`)
                if (d.portionsPerDay) facts.push(`выдано сегодня ${d.portionsPerDay.at(-1)} порц.`)
                const dayTips = d.perDay.map((v, i) => `${dl[i]}: ${mainPhrase(d.main, v)}`)
                const hourTips = d.hourly.map((v, i) => `${hourLabels[i]}:00 — ${mainPhrase(d.main, v)}`)
                return `<div class="card hcard">
                    <div class="hcard-head"><b>${esc(d.name)}</b><span class="muted small">${esc(KIND_LABEL[d.kind] ?? '')}</span></div>
                    <div class="muted small">${esc(facts.filter(Boolean).join(' · '))}</div>
                    ${chartBlock('По часам, последние 24 ч', barChart(d.hourly, hourTips), `${hourLabels[0]}:00`, 'сейчас', `макс ${Math.max(...d.hourly)}`)}
                    ${chartBlock('По дням', barChart(d.perDay, dayTips), dl[0], dl.at(-1), `макс ${Math.max(...d.perDay)}`)}
                </div>`
            })
            .join('')
    )

    const note = []
    if (h.historyFrom) note.push(`История событий — с ${new Date(h.historyFrom * 1000).toLocaleDateString('ru-RU', { timeZone: tz })}.`)
    if (h.backfill?.running) note.push('Догружаю историю за 2 недели…')
    else if (h.backfill && !h.backfill.done) note.push('История за 2 недели ещё не догружена — графики заполнятся после следующей синхронизации.')
    note.push('Вес — медиана взвешиваний лотком за день (только распознанные визиты).')
    $('#hNote').textContent = note.join(' ')
}

// ---------- Кормление ----------

// repeats PetKit: 1 = воскресенье … 7 = суббота; показываем с понедельника
const WEEK = [
    [2, 'Пн'],
    [3, 'Вт'],
    [4, 'Ср'],
    [5, 'Чт'],
    [6, 'Пт'],
    [7, 'Сб'],
    [1, 'Вс'],
]
let feeding = null // { id, data }

async function openFeeding(id) {
    const dev = state?.devices.find((d) => d.deviceId === id)
    feeding = { id, data: null }
    $('#feedTitle').textContent = `Кормление — ${dev?.name ?? ''}`
    $('#feedNow').innerHTML = '<span class="muted small">Загружаю…</span>'
    $('#feedToday').innerHTML = ''
    $('#planRows').innerHTML = ''
    for (const m of ['#feedNowMsg', '#planMsg']) $(m).textContent = ''
    $('#feedModal').classList.remove('hidden')
    try {
        feeding.data = await api('GET', `/api/devices/${id}/feeding?fresh=1`)
        renderFeeding()
    } catch (err) {
        $('#feedNow').innerHTML = `<span class="err small">${esc(err.message)}</span>`
    }
}

function closeFeeding() {
    $('#feedModal').classList.add('hidden')
    feeding = null
}
$('#feedClose').addEventListener('click', closeFeeding)
$('#feedModal').addEventListener('click', (e) => {
    if (e.target.id === 'feedModal') closeFeeding()
})
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && feeding) closeFeeding()
})

const amountKeys = (d) => (d.dual ? ['amount1', 'amount2'] : ['amount'])
const fmtPortions = (d, it) => amountKeys(d).map((k) => it?.[k] ?? 0).join(' + ')

function renderFeeding() {
    const d = feeding.data
    const max = d.limits.maxPortions
    const keys = amountKeys(d)
    $('#feedNow').innerHTML = `${keys
        .map((k, i) => `<label>${esc(d.hoppers[i])}<input type="number" min="0" max="${max}" value="${i === keys.length - 1 ? 1 : 0}" data-now="${k}"></label>`)
        .join('')}<button id="feedNowBtn">Выдать</button>`
    $('#feedNowBtn').addEventListener('click', feedNow)
    renderToday()
    renderPlan(d.meals)
    $('#planPaused').checked = d.suspended
    $('#planLegend').textContent = d.dual ? `Порции: 1 — ${d.hoppers[0]}, 2 — ${d.hoppers[1]}.` : ''
}

function renderToday() {
    const d = feeding.data
    const nowSec = secOfDayNow()
    const rows = d.today.map((it) => {
        let status
        let btn = ''
        if (it.done) {
            const res = { 7: 'отменено', 8: 'не выдано: в миске ещё есть корм' }[it.result]
            status = res ? `<span class="warn-t">${res}</span>` : `<span class="ok-t">выдано ${fmtPortions(d, it.real)} порц.</span>`
        } else if (it.status === 1) {
            status = '<span class="muted">пропущено</span>'
            if (it.src === 1 && it.time > nowSec) btn = `<button class="small ghost" data-daily="${esc(it.id)}" data-do="restore">Вернуть</button>`
        } else if (it.status === 3) status = 'выдаётся…'
        else if (it.status === 2) status = '<span class="muted">перенесено на завтра</span>'
        else {
            status = it.time > nowSec ? 'ждёт' : '<span class="muted">время прошло</span>'
            if (it.src === 1 && it.time > nowSec) btn = `<button class="small ghost" data-daily="${esc(it.id)}" data-do="skip">Пропустить</button>`
        }
        const src = it.src === 1 ? esc(it.name || 'по расписанию') : it.src === 4 ? 'кнопкой на кормушке' : 'вручную'
        return `<div class="today-row"><span class="mono">${hhmm(it.time)}</span><span>${src}</span><span class="mono muted">${fmtPortions(d, it)} порц.</span><span>${status}</span><span>${btn}</span></div>`
    })
    $('#feedToday').innerHTML = rows.join('') || '<span class="muted small">Сегодня кормлений нет</span>'
}

$('#feedToday').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-daily]')
    if (!b || !feeding) return
    b.disabled = true
    try {
        feeding.data = await api('POST', `/api/devices/${feeding.id}/daily/${encodeURIComponent(b.dataset.daily)}/${b.dataset.do}`)
        renderToday()
        toast(b.dataset.do === 'skip' ? 'Кормление на сегодня пропущено' : 'Кормление возвращено')
    } catch (err) {
        b.disabled = false
        toast(err.message, true)
    }
})

async function feedNow() {
    const d = feeding.data
    const body = Object.fromEntries($$('#feedNow [data-now]').map((i) => [i.dataset.now, Number(i.value) || 0]))
    const total = Object.values(body).reduce((a, b) => a + b, 0)
    if (!total) return toast('Укажите хотя бы одну порцию', true)
    if (!confirm(`Выдать корм сейчас: ${fmtPortions(d, body)} порц.?`)) return
    const btn = $('#feedNowBtn')
    btn.disabled = true
    try {
        await api('POST', `/api/devices/${feeding.id}/feed`, body)
        $('#feedNowMsg').textContent = 'Команда отправлена — кормушка выдаёт корм'
        $('#feedNowMsg').classList.remove('bad')
        setTimeout(async () => {
            if (!feeding) return
            feeding.data = await api('GET', `/api/devices/${feeding.id}/feeding?fresh=1`).catch(() => feeding.data)
            renderToday()
        }, 8000)
    } catch (err) {
        $('#feedNowMsg').textContent = err.message
        $('#feedNowMsg').classList.add('bad')
    } finally {
        btn.disabled = false
    }
}

function planRow(m, d) {
    const max = d.limits.maxPortions
    const days = new Set(m.days)
    return `<div class="plan-row">
        <input type="time" value="${hhmm(m.time)}" data-f="time" required>
        <input type="text" value="${esc(m.name)}" maxlength="20" placeholder="Название" data-f="name">
        ${amountKeys(d)
            .map((k, i) => `<label class="amt" title="${esc(d.hoppers[i])}"><span class="muted small">${d.dual ? i + 1 : 'порц.'}</span><input type="number" min="0" max="${max}" value="${m[k] ?? 0}" data-f="${k}"></label>`)
            .join('')}
        <div class="days">${WEEK.map(([r, l]) => `<button type="button" class="day ${days.has(r) ? 'on' : ''}" data-day="${r}">${l}</button>`).join('')}</div>
        <button type="button" class="ghost small danger" data-del title="Удалить кормление">✕</button>
    </div>`
}

function renderPlan(meals) {
    const d = feeding.data
    $('#planRows').innerHTML =
        meals.map((m) => planRow(m, d)).join('') || '<span class="muted small" data-empty>Расписания нет — добавьте кормление</span>'
}

$('#planRows').addEventListener('click', (e) => {
    const day = e.target.closest('[data-day]')
    if (day) day.classList.toggle('on')
    const del = e.target.closest('[data-del]')
    if (del) del.closest('.plan-row').remove()
})

$('#planAdd').addEventListener('click', () => {
    if (!feeding?.data) return
    const d = feeding.data
    $('#planRows [data-empty]')?.remove()
    const m = { time: 12 * 3600, name: '', days: WEEK.map(([r]) => r) }
    for (const k of amountKeys(d)) m[k] = 0
    m[amountKeys(d).at(-1)] = 1
    $('#planRows').insertAdjacentHTML('beforeend', planRow(m, d))
})

$('#planSave').addEventListener('click', async () => {
    if (!feeding?.data) return
    const d = feeding.data
    const meals = $$('#planRows .plan-row').map((row) => {
        const [hh, mm] = ($('[data-f="time"]', row).value || '00:00').split(':').map(Number)
        const m = { time: hh * 3600 + mm * 60, name: $('[data-f="name"]', row).value.trim(), days: $$('.day.on', row).map((b) => Number(b.dataset.day)) }
        for (const k of amountKeys(d)) m[k] = Number($(`[data-f="${k}"]`, row).value) || 0
        return m
    })
    const msg = $('#planMsg')
    if (!confirm(`Сохранить расписание на кормушке (${meals.length} ${plural(meals.length, ['кормление', 'кормления', 'кормлений'])})?`)) return
    $('#planSave').disabled = true
    try {
        feeding.data = await api('POST', `/api/devices/${feeding.id}/plan`, { meals, suspended: $('#planPaused').checked })
        renderPlan(feeding.data.meals)
        $('#planPaused').checked = feeding.data.suspended
        renderToday()
        msg.textContent = feeding.data.verified ? 'Сохранено — кормушка подтвердила новое расписание' : 'Сохранено, но кормушка вернула другое расписание — проверьте'
        msg.classList.toggle('bad', !feeding.data.verified)
    } catch (err) {
        msg.textContent = err.message
        msg.classList.add('bad')
    } finally {
        $('#planSave').disabled = false
    }
})

// ---------- Журнал ----------

let logAfter = 0
async function loadLogs() {
    if ($('#tab-logs').classList.contains('hidden')) return
    try {
        const lines = await api('GET', `/api/logs?after=${logAfter}`)
        if (!lines.length) return
        logAfter = lines.at(-1).id
        const pre = $('#logs')
        const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20
        pre.insertAdjacentHTML(
            'beforeend',
            lines
                .map((l) => {
                    const t = new Date(l.ts).toLocaleTimeString('ru-RU', { timeZone: tz })
                    return `<div class="${l.level}">${t} ${esc(l.text)}</div>`
                })
                .join('')
        )
        if (atBottom) pre.scrollTop = pre.scrollHeight
    } catch {
        // повторим
    }
}

// ---------- Запуск ----------

let timers = []
async function boot() {
    try {
        const s = await api('GET', '/api/settings')
        eventTypes = s.eventTypes
    } catch {
        return // showLogin уже вызван
    }
    $('#login').classList.add('hidden')
    $('#app').classList.remove('hidden')
    fillTypeSelect()
    await refreshState()
    timers.forEach(clearInterval)
    timers = [setInterval(refreshState, 15000), setInterval(loadLogs, 3000), setInterval(() => !$('#tab-health').classList.contains('hidden') && loadHealth(), 60000)]
    const tab = location.hash.slice(1)
    openTab(['cams', 'health', 'media', 'settings', 'logs'].includes(tab) ? tab : 'cams')
}

boot()
