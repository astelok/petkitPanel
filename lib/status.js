// Состояние устройства для карточки (плашки) и предупреждения для тревог.
// Поля — из {type}/device_detail: state.*, settings.* (значения — по pypetkitapi и HA-интеграции).

const n = (v) => (v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Number(v))

/** «раз»: 1 раз, 2 раза, 5 раз. */
export function times(count) {
    const c = Math.abs(count) % 100
    const word = c % 10 >= 2 && c % 10 <= 4 && (c < 12 || c > 14) ? 'раза' : 'раз'
    return `${count} ${word}`
}

function hopperLevel(v) {
    if (v === 0) return { text: 'пусто', lvl: 'bad' }
    if (v === 1) return { text: 'мало', lvl: 'warn' }
    return { text: 'есть', lvl: '' }
}

/** «01 бункер» → «Бункер 1»; своё имя оставляем как есть. */
function hopperName(name, i) {
    const s = String(name || '').trim()
    if (!s || /^0?\d\s*бункер$/i.test(s)) return `Бункер ${i}`
    return s
}

export const isDualHopper = (type) => ['d4s', 'd4sh'].includes(type)

/**
 * { online, busy, chips: [{ t, lvl }], warnings: [{ key, text }] }
 * lvl: '' — просто факт, warn — пора заняться, bad — проблема.
 */
export function deviceStatus(dev) {
    const d = dev.detail
    const chips = []
    const warnings = []
    if (!d) return { online: null, busy: '', chips, warnings }
    const s = d.state ?? {}
    const online = n(s.pim) === null ? null : n(s.pim) !== 0
    let busy = ''
    if (online === false) chips.push({ t: 'не в сети', lvl: 'bad' })
    if (s.errorMsg) {
        chips.push({ t: String(s.errorMsg), lvl: 'bad' })
        warnings.push({ key: 'error', text: `ошибка: ${s.errorMsg}` })
    }

    if (dev.kind === 'feeder') {
        const names = [hopperName(d.settings?.bucketName1, 1), hopperName(d.settings?.bucketName2, 2)]
        const levels = isDualHopper(dev.deviceType) ? [n(s.food1), n(s.food2)] : [n(s.food ?? s.food1)]
        levels.forEach((v, i) => {
            if (v === null) return
            const l = hopperLevel(v)
            chips.push({ t: levels.length > 1 ? `${names[i]}: ${l.text}` : `Корм: ${l.text}`, lvl: l.lvl })
            if (v === 0) warnings.push({ key: `food${i + 1}`, text: levels.length > 1 ? `${names[i]}: закончился корм` : 'закончился корм' })
        })
        const fs = s.feedState ?? {}
        const given = (n(fs.realAmountTotal1) ?? 0) + (n(fs.realAmountTotal2) ?? 0) + (isDualHopper(dev.deviceType) ? 0 : (n(fs.realAmountTotal) ?? 0))
        if (given) chips.push({ t: `выдано сегодня ${given} порц.`, lvl: '' })
        if (n(fs.eatCount)) chips.push({ t: `ели ${times(fs.eatCount)}`, lvl: '' })
        const desiccant = n(s.desiccantLeftDays)
        if (desiccant > 0) chips.push({ t: `осушитель ${desiccant} дн.`, lvl: desiccant <= 3 ? 'warn' : '' })
        if (n(s.feeding)) busy = 'выдаёт корм'
    }

    if (dev.kind === 'litter') {
        const ws = s.workState
        if (ws && typeof ws === 'object') {
            const stage = Math.floor((n(ws.workProcess) ?? 0) / 10)
            busy = stage === 2 || stage === 4 ? 'пауза' : stage === 3 ? 'возврат в исходное' : 'работает'
        }
        if (n(s.sandPercent) > 0) chips.push({ t: `наполнитель ${s.sandPercent}%`, lvl: s.sandLack ? 'warn' : '' })
        else if (s.sandLack) chips.push({ t: 'мало наполнителя', lvl: 'warn' })
        if (s.sandLack) warnings.push({ key: 'sand', text: 'мало наполнителя' })
        if (s.boxFull) {
            chips.push({ t: 'бак для отходов полон', lvl: 'bad' })
            warnings.push({ key: 'box', text: 'бак для отходов полон' })
        }
        const bagsLeft = n(d.packageTotalCount) > 0 ? n(d.packageTotalCount) - (n(d.packageUsedCount) ?? 0) : null
        if (bagsLeft !== null) chips.push({ t: `пакетов ${bagsLeft}`, lvl: bagsLeft <= 2 ? 'warn' : '' })
        if (n(s.sprayLeftDays) > 0) chips.push({ t: `освежитель ${s.sprayLeftDays} дн.`, lvl: s.sprayLeftDays <= 3 ? 'warn' : '' })
        if (n(s.deodorantLeftDays) > 0) chips.push({ t: `дезодорант ${s.deodorantLeftDays} дн.`, lvl: s.deodorantLeftDays <= 3 ? 'warn' : '' })
        if (n(s.purificationLeftDays) > 0) chips.push({ t: `очиститель ${s.purificationLeftDays} дн.`, lvl: s.purificationLeftDays <= 3 ? 'warn' : '' })
        if (s.liquidEmpty) {
            chips.push({ t: 'закончилась жидкость', lvl: 'bad' })
            warnings.push({ key: 'liquid', text: 'закончилась жидкость дезодоранта' })
        } else if (s.liquidLack) chips.push({ t: 'мало жидкости', lvl: 'warn' })
        if (n(d.inTimes)) chips.push({ t: `походов сегодня ${d.inTimes}`, lvl: '' })
    }

    if (dev.kind === 'fountain') {
        const cwt = n(s.cwtState)
        if (n(s.cwtInstall) === 0) chips.push({ t: 'бак воды снят', lvl: 'warn' })
        else if (cwt === 2) {
            chips.push({ t: 'нет воды', lvl: 'bad' })
            warnings.push({ key: 'water', text: 'в баке закончилась чистая вода' })
        } else if (cwt === 3) {
            chips.push({ t: 'мало воды', lvl: 'warn' })
            warnings.push({ key: 'water', text: 'мало чистой воды в баке' })
        } else if (cwt === 0) chips.push({ t: 'вода есть', lvl: '' })
        if (n(s.wtState) === 2) {
            chips.push({ t: 'бак слива полон', lvl: 'bad' })
            warnings.push({ key: 'waste', text: 'бак для слива полон' })
        }
        if (n(s.filterLeftDays) > 0) chips.push({ t: `фильтр ${s.filterLeftDays} дн.`, lvl: s.filterLeftDays <= 3 ? 'warn' : '' })
        if (n(s.heatInstall) && n(s.heatRealTemp)) chips.push({ t: `${(s.heatRealTemp / 10).toFixed(0)} °C`, lvl: '' })
        if (n(d.drinkCount)) chips.push({ t: `пили сегодня ${times(d.drinkCount)}${n(d.drinkTimeAvg) ? `, в среднем ${d.drinkTimeAvg} с` : ''}`, lvl: '' })
        const next = String(d.nextWaterChangeTime || '').match(/^\d{4}\/(\d{2})\/(\d{2}) (\d{2}:\d{2})$/)
        if (next) chips.push({ t: `смена воды ${next[2]}.${next[1]} ${next[3]}`, lvl: '' })
        if (n(s.flushState)) busy = 'промывка'
        else if (n(s.addWaterState)) busy = 'доливает воду'
    }

    return { online, busy, chips, warnings }
}
