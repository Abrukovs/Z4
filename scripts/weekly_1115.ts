/**
 * Итог недели ПН 09.11 – ВС 15.11 (МСК) для «Ставка Дня».
 * Методика как в src/lib/express-history.ts:
 *  - одиночки: won → stake×(odds−1), lost → −stake, void → 0
 *  - экспресс: 10 ед.; состав заморожен в ExpressDay по dateKey (МСК),
 *    иначе топ-3 по уверенности (desc), тай-брейк — ранний матч;
 *    зашёл → 10×(эфф.кэф−1), где возвраты выбрасываются из кэфа;
 *    есть проигравшая нога → −10; все возвраты → 0.
 * Запуск: cd /home/z/my-project && bun scripts/weekly_1115.ts
 */
import { db } from '../src/lib/db'

const MSK = 3 * 3600e3
const dayKey = (t: number) => new Date(t + MSK).toISOString().slice(0, 10)
const mskHM = (t: number) =>
  new Date(t + MSK).toISOString().slice(11, 16)
const r2 = (v: number) => Math.round(v * 100) / 100

// Границы недели по МСК-дням. Константы из задачи смещены:
// 1793912400000 = 06.11 00:00 МСК, 1794775200000 = 15.11 23:40 МСК.
// Верные границы: 09.11 00:00 МСК = 1794171600000, 16.11 00:00 МСК = 1794776400000.
const WEEK_FROM = '2026-11-09'
const WEEK_TO = '2026-11-15'
const CUM_FROM = '2026-11-03'
const CUT_14 = '2026-11-13' // срез «на 14.11 утро»: матчи по 13.11 МСК включительно

type B = Awaited<ReturnType<typeof db.bet.findMany>>[number]

const weekBets = (
  await db.bet.findMany({
    include: { tipster: { select: { name: true } } },
    orderBy: { matchDate: 'asc' },
  })
).filter((b) => {
  const k = dayKey(b.matchDate.getTime())
  return k >= WEEK_FROM && k <= WEEK_TO
})
const frozenRows = await db.expressDay.findMany()
const frozen = new Map<string, string[]>()
for (const row of frozenRows) {
  try {
    const ids = JSON.parse(row.legIds) as unknown
    if (Array.isArray(ids) && ids.length >= 2) frozen.set(row.dateKey, ids as string[])
  } catch {}
}
const byIdAll = new Map<string, B>(weekBets.map((b) => [b.id, b]))

const EXPRESS_STAKE = 10
const singleProfit = (b: B) =>
  b.status === 'won' ? b.stake * (b.odds - 1) : b.status === 'lost' ? -b.stake : 0

// ── Группировка по МСК-дням ──────────────────────────────────────────
const days = new Map<string, B[]>()
for (const b of weekBets) {
  const k = dayKey(b.matchDate.getTime())
  ;(days.get(k) ?? days.set(k, []).get(k)!).push(b)
}

interface DayRow {
  date: string
  w: number; l: number; v: number; p: number
  sdStatus: string | null; sdProfit: number; sdPick: string
  exStatus: string; exProfit: number; exOdds: number; exLegs: string[]
  total: number; pending: number
}
const rows: DayRow[] = []

for (const date of [...days.keys()].sort()) {
  const list = days.get(date)!
  const singles = list.filter((b) => !b.isBetOfDay)
  const sds = list.filter((b) => b.isBetOfDay) // в дне может быть 2 СД (вечерняя ротация)
  const w = singles.filter((b) => b.status === 'won').length
  const l = singles.filter((b) => b.status === 'lost').length
  const v = singles.filter((b) => b.status === 'void').length
  const pending = singles.filter((b) => b.status === 'pending').length
  const p = singles.filter((b) => b.status !== 'pending').reduce((s, b) => s + singleProfit(b), 0)

  // Экспресс дня: замороженный состав, иначе топ-3 по уверенности без СД
  const frozenIds = frozen.get(date)
  const frozenLegs = (frozenIds ?? [])
    .map((id) => byIdAll.get(id))
    .filter((b): b is B => !!b && dayKey(b.matchDate.getTime()) === date)
  const legs =
    frozenLegs.length >= 2
      ? frozenLegs
      : singles
          .slice()
          .sort((a, b) => b.confidence - a.confidence || a.matchDate.getTime() - b.matchDate.getTime())
          .slice(0, 3)
  let exStatus = 'none', exProfit = 0, exOdds = 0
  if (legs.length >= 2) {
    exOdds = r2(legs.reduce((x, g) => x * g.odds, 1))
    if (legs.some((g) => g.status === 'pending')) exStatus = 'pending'
    else if (legs.some((g) => g.status === 'lost')) { exStatus = 'lost'; exProfit = -EXPRESS_STAKE }
    else {
      const eff = legs.filter((g) => g.status === 'won').reduce((x, g) => x * g.odds, 1)
      if (eff > 1) { exStatus = 'won'; exProfit = r2(EXPRESS_STAKE * (eff - 1)) }
      else exStatus = 'void'
    }
  }
  const sdProfit = r2(sds.reduce((s, b) => s + (b.status === 'pending' ? 0 : singleProfit(b)), 0))
  const sdSettled = sds.filter((b) => b.status !== 'pending')
  const sdPending = sds.filter((b) => b.status === 'pending')
  rows.push({
    date,
    w, l, v, p: r2(p),
    sdStatus: sdSettled.length || sdPending.length ? sds.map((b) => b.status).join('+') : null,
    sdProfit,
    sdPick: sds.map((b) => `${b.selection.split('—')[0].trim()} @${b.odds} → ${b.status}`).join('; '),
    exStatus, exProfit, exOdds,
    exLegs: legs.map((g) => `${(g.homeTeam ?? '').split(' (')[0]} — ${(g.awayTeam ?? '').split(' (')[0]} [${g.selection.split('—')[0].trim()} @${g.odds} → ${g.status}]`),
    total: r2(p + exProfit + sdProfit),
    pending: pending + sdPending.length + (exStatus === 'pending' ? 1 : 0),
  })
}

// ── Итоги недели ─────────────────────────────────────────────────────
const singlesAll = weekBets.filter((b) => !b.isBetOfDay && b.status !== 'pending')
const sdAll = weekBets.filter((b) => b.isBetOfDay)
const sW = singlesAll.filter((b) => b.status === 'won').length
const sL = singlesAll.filter((b) => b.status === 'lost').length
const sV = singlesAll.filter((b) => b.status === 'void').length
const sProfit = r2(singlesAll.reduce((s, b) => s + singleProfit(b), 0))
const sdW = sdAll.filter((b) => b.status === 'won').length
const sdL = sdAll.filter((b) => b.status === 'lost').length
const sdV = sdAll.filter((b) => b.status === 'void').length
const sdProfit = r2(sdAll.filter((b) => b.status !== 'pending').reduce((s, b) => s + singleProfit(b), 0))
const exWon = rows.filter((r) => r.exStatus === 'won').length
const exLost = rows.filter((r) => r.exStatus === 'lost').length
const exVoid = rows.filter((r) => r.exStatus === 'void').length
const exPend = rows.filter((r) => r.exStatus === 'pending').length
const exProfit = r2(rows.reduce((s, r) => s + (r.exStatus === 'pending' ? 0 : r.exProfit), 0))
const weekProfit = r2(sProfit + sdProfit + exProfit)
const settled = rows.filter((r) => r.pending === 0)
const best = settled.slice().sort((a, b) => b.total - a.total)[0]
const worst = settled.slice().sort((a, b) => a.total - b.total)[0]
// Самый результативный пик недели (одиночка с max профитом)
const bestPick = singlesAll
  .filter((b) => b.status === 'won')
  .sort((a, b) => singleProfit(b) - singleProfit(a))[0]

// ── Эксперты недели ──────────────────────────────────────────────────
const tip = new Map<string, { w: number; l: number; v: number; p: number }>()
for (const b of weekBets) {
  if (b.status === 'pending') continue
  const n = b.tipster?.name ?? '—'
  const t = tip.get(n) ?? { w: 0, l: 0, v: 0, p: 0 }
  if (b.status === 'won') { t.w++; t.p += singleProfit(b) }
  else if (b.status === 'lost') { t.l++; t.p += singleProfit(b) }
  else t.v++
  tip.set(n, t)
}

// ── Кумулятив с 03.11 ────────────────────────────────────────────────
const cumBets = (
  await db.bet.findMany({ include: { tipster: { select: { name: true } } } })
).filter((b) => dayKey(b.matchDate.getTime()) >= CUM_FROM)
const cumFroz = frozen // та же карта (ExpressDay на всю историю)
const cumById = new Map(cumBets.map((b) => [b.id, b]))
function cumProfit(endDay: string) {
  let singles = 0
  const byDay = new Map<string, B[]>()
  for (const b of cumBets) {
    const k = dayKey(b.matchDate.getTime())
    if (k > endDay) continue
    if (b.status !== 'pending') singles += singleProfit(b)
    if (!b.isBetOfDay) (byDay.get(k) ?? byDay.set(k, []).get(k)!).push(b)
  }
  let ex = 0
  for (const [k, list] of byDay) {
    const fIds = cumFroz.get(k)
    const fLegs = (fIds ?? []).map((id) => cumById.get(id)).filter((b): b is B => !!b && dayKey(b.matchDate.getTime()) === k)
    const legs = fLegs.length >= 2
      ? fLegs
      : list.slice().sort((a, b) => b.confidence - a.confidence || a.matchDate.getTime() - b.matchDate.getTime()).slice(0, 3)
    if (legs.length < 2) continue
    if (legs.some((g) => g.status === 'pending')) continue
    if (legs.some((g) => g.status === 'lost')) { ex -= EXPRESS_STAKE; continue }
    const eff = legs.filter((g) => g.status === 'won').reduce((x, g) => x * g.odds, 1)
    if (eff > 1) ex += EXPRESS_STAKE * (eff - 1)
  }
  return { singles: r2(singles), ex: r2(ex), total: r2(singles + ex) }
}
const cumTo14 = cumProfit(CUT_14) // срез «как в прошлой сводке»
const cumTo16 = cumProfit(WEEK_TO) // актуальный кумулятив с 03.11

// ── Вывод ────────────────────────────────────────────────────────────
console.log('=== ПО ДНЯМ (МСК) ===')
for (const r of rows) {
  console.log(
    `${r.date}: одиночки ${r.w}-${r.l}-${r.v}${r.pending ? ` +${r.pending} pending` : ''} = ${r.p > 0 ? '+' : ''}${r.p} ед.`
    + ` | СД: ${r.sdStatus ?? '—'} ${r.sdProfit ? (r.sdProfit > 0 ? '+' : '') + r.sdProfit : ''} ${r.sdPick}`
    + ` | экспресс ${r.exStatus} ${r.exOdds ? '@' + r.exOdds : ''} ${r.exProfit ? (r.exProfit > 0 ? '+' : '') + r.exProfit : ''} → день ${r.total > 0 ? '+' : ''}${r.total}`,
  )
  for (const lg of r.exLegs) console.log('    нога:', lg)
}
console.log('\n=== ИТОГИ НЕДЕЛИ ===')
console.log(`Одиночки (без СД): ${sW}-${sL}-${sV}, винрейт ${((sW / (sW + sL)) * 100).toFixed(1)}%, профит ${sProfit}`)
console.log(`СД отдельно: ${sdW}-${sdL}-${sdV}, профит ${sdProfit}`)
console.log(`Экспрессы: зашло ${exWon}, мимо ${exLost}, возврат ${exVoid}${exPend ? `, в игре ${exPend}` : ''}, профит ${exProfit}`)
console.log(`НЕДЕЛЯ ИТОГО: ${weekProfit > 0 ? '+' : ''}${weekProfit} ед.`)
if (best) console.log(`Лучший день: ${best.date} (${best.total > 0 ? '+' : ''}${best.total}) | Худший: ${worst.date} (${worst.total > 0 ? '+' : ''}${worst.total})`)
if (bestPick) console.log(`Лучший пик: ${bestPick.homeTeam} — ${bestPick.awayTeam} | ${bestPick.selection} @${bestPick.odds} стейк ${bestPick.stake} → +${r2(singleProfit(bestPick))} ед. (${bestPick.tipster?.name}, ${dayKey(bestPick.matchDate.getTime())} ${mskHM(bestPick.matchDate.getTime())} МСК)`)
console.log('\n=== ЭКСПЕРТЫ НЕДЕЛИ (рассчитанные пики) ===')
for (const [n, t] of tip) console.log(`${n}: ${t.w}-${t.l}-${t.v}, винрейт ${t.w + t.l ? ((t.w / (t.w + t.l)) * 100).toFixed(0) : '—'}%, профит ${t.p > 0 ? '+' : ''}${r2(t.p)} ед.`)
console.log('\n=== КУМУЛЯТИВ С 03.11 ===')
console.log(`Срез на 14.11 утро (как в прошлой сводке): одиночки ${cumTo14.singles} + экспрессы ${cumTo14.ex} = ${cumTo14.total > 0 ? '+' : ''}${cumTo14.total} ед. (владельцу рапортовали +30.93)`)
console.log(`Сейчас (по 15.11 вкл.): одиночки ${cumTo16.singles} + экспрессы ${cumTo16.ex} = ${cumTo16.total > 0 ? '+' : ''}${cumTo16.total} ед.`)
const pendWeek = weekBets.filter((b) => b.status === 'pending')
console.log(`\nPending в неделе: ${pendWeek.length}`)
for (const b of pendWeek) console.log(`  ${dayKey(b.matchDate.getTime())} ${mskHM(b.matchDate.getTime())} МСК | ${b.homeTeam} — ${b.awayTeam} | ${b.selection} @${b.odds} | СД: ${b.isBetOfDay}`)
process.exit(0)
