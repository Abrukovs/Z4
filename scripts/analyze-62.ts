/* Task 62: аналитика «что нам удаётся лучше» — БЕЗ СД, по ЭД + остальным ставкам.
 * Запуск: bun scripts/analyze-62.ts (только чтение).
 * Разрезы: 1) рейтинг видов спорта; 2) рынки внутри каждого спорта
 * (+ детализация по выборам П1/П2/Х, ТБ/ТМ); 3) ноги ЭД по видам спорта. */
import { PrismaClient } from '@prisma/client'
const db = new PrismaClient()

const MSK = 3 * 60 * 60 * 1000
const dayKey = (d: Date) => {
  const msk = new Date(d.getTime() + MSK)
  return `${msk.getUTCFullYear()}-${String(msk.getUTCMonth() + 1).padStart(2, '0')}-${String(msk.getUTCDate()).padStart(2, '0')}`
}
const round2 = (v: number) => Math.round(v * 100) / 100

const allBets = await db.bet.findMany({ where: { isRealMatch: true }, include: { tipster: true } })

// ЭД-ноги: замороженные составы из ExpressDay, иначе топ-3 по уверенности (без СД)
const frozenRows = await db.expressDay.findMany()
const frozen = new Map<string, string[]>()
for (const row of frozenRows) {
  try {
    const ids = JSON.parse(row.legIds)
    if (Array.isArray(ids) && ids.length >= 2) frozen.set(row.dateKey, ids)
  } catch { /* битая запись */ }
}
const byDay = new Map<string, typeof allBets>()
for (const b of allBets) {
  if (b.isBetOfDay) continue
  const key = dayKey(b.matchDate)
  const list = byDay.get(key)
  if (list) list.push(b)
  else byDay.set(key, [b])
}
const todayKey = dayKey(new Date())
const expressLegIds = new Set<string>()
const expressDaysInfo: { date: string; status: string; legs: typeof allBets }[] = []
for (const [key, dayBets] of byDay) {
  if (key >= todayKey) continue // только прошедшие/сегодняшние дни для ног
  const frozenIds = frozen.get(key)
  const byId = new Map(dayBets.map((b) => [b.id, b]))
  let legs: typeof allBets
  if (frozenIds) {
    legs = frozenIds.map((id) => byId.get(id)).filter((b): b is (typeof allBets)[number] => !!b)
  }
  if (!frozenIds || legs!.length < 2) {
    legs = [...dayBets]
      .sort((a, b) => b.confidence - a.confidence || a.matchDate.getTime() - b.matchDate.getTime())
      .slice(0, 3)
  }
  if (legs.length < 2) continue
  for (const l of legs) expressLegIds.add(l.id)
  const status = legs.some((l) => l.status === 'pending') ? 'pending'
    : legs.some((l) => l.status === 'lost') ? 'lost'
    : legs.some((l) => l.status === 'won') ? 'won' : 'void'
  expressDaysInfo.push({ date: key, status, legs })
}

// БЕЗ СД — анализ по ЭД + остальным ставкам (каждая нога ЭД считана один раз)
const pool = allBets.filter((b) => !b.isBetOfDay)
console.log('ПОПУЛЯЦИЯ (без СД):', pool.length, '| СД исключено:', allBets.length - pool.length)
console.log('Ног ЭД (за прошедшие дни):', expressLegIds.size, '| дней ЭД:', expressDaysInfo.length)

interface Agg {
  n: number; won: number; lost: number; void: number; pend: number
  profit: number; staked: number; oddsSum: number
}
const mk = (): Agg => ({ n: 0, won: 0, lost: 0, void: 0, pend: 0, profit: 0, staked: 0, oddsSum: 0 })
function add(a: Agg, b: (typeof pool)[number]) {
  a.n++
  if (b.status === 'won') { a.won++; a.profit += b.stake * (b.odds - 1) }
  else if (b.status === 'lost') { a.lost++; a.profit -= b.stake }
  else if (b.status === 'void') a.void++
  else a.pend++
  if (b.status !== 'pending') { a.staked += b.stake; a.oddsSum += b.odds }
}
function line(name: string, a: Agg, pad = 34) {
  const dec = a.won + a.lost
  const wr = dec ? ((a.won / dec) * 100).toFixed(1) : '—'
  const roi = a.staked ? ((a.profit / a.staked) * 100).toFixed(1) : '—'
  const avgO = dec ? (a.oddsSum / dec).toFixed(2) : '—'
  return `${name.padEnd(pad)} n=${String(a.n).padStart(3)} W/L/V/P=${a.won}/${a.lost}/${a.void}/${a.pend} WR=${wr}% ROI=${roi}% Profit=${round2(a.profit)} AvgO=${avgO}`
}

/* ---------- 1. Рейтинг видов спорта ---------- */
console.log('\n===== 1. РЕЙТИНГ ВИДОВ СПОРТА (без СД) =====')
const SPORTS = ['tennis', 'football', 'hockey', 'basketball'] as const
const sportAgg = new Map<string, Agg>()
for (const s of SPORTS) sportAgg.set(s, mk())
for (const b of pool) add(sportAgg.get(b.sport) ?? mk(), b)
const ranked = [...sportAgg.entries()].sort((a, b) => {
  const decA = a[1].won + a[1].lost, decB = b[1].won + b[1].lost
  const wrA = decA ? a[1].won / decA : 0, wrB = decB ? b[1].won / decB : 0
  return wrB - wrA
})
for (const [s, a] of ranked) console.log(line(s, a))

// То же, но только лента (без ног ЭД) — проверка устойчивости рейтинга
console.log('\n--- тот же рейтинг, но НОГИ ЭД ИСКЛЮЧЕНЫ (чистая лента) ---')
const sportFeed = new Map<string, Agg>()
for (const s of SPORTS) sportFeed.set(s, mk())
for (const b of pool) if (!expressLegIds.has(b.id)) add(sportFeed.get(b.sport) ?? mk(), b)
for (const [s, a] of [...sportFeed.entries()].sort((a, b) => {
  const decA = a[1].won + a[1].lost, decB = b[1].won + b[1].lost
  return (decB ? b[1].won / decB : 0) - (decA ? a[1].won / decA : 0)
})) console.log(line(s, a))

/* ---------- 2. Рынки внутри каждого спорта ---------- */
console.log('\n===== 2. РЫНКИ ПО ВИДАМ СПОРТА (без СД) =====')
for (const s of SPORTS) {
  console.log(`\n--- ${s} ---`)
  const byMarket = new Map<string, Agg>()
  for (const b of pool.filter((x) => x.sport === s)) {
    if (!byMarket.has(b.market)) byMarket.set(b.market, mk())
    add(byMarket.get(b.market)!, b)
  }
  for (const [m, a] of [...byMarket.entries()].sort((a, b) => b[1].n - a[1].n)) console.log(line(m, a))

  // детализация по выборам: П1/П2/Х, ТБ/ТМ
  const bySel = new Map<string, Agg>()
  for (const b of pool.filter((x) => x.sport === s)) {
    const sel = b.selection.split('—')[0].trim()
    if (!bySel.has(sel)) bySel.set(sel, mk())
    add(bySel.get(sel)!, b)
  }
  for (const [m, a] of [...bySel.entries()].sort((a, b) => b[1].n - a[1].n)) console.log('   · ' + line(m, a, 30))
}

/* ---------- 3. Ноги ЭД по видам спорта ---------- */
console.log('\n===== 3. НОГИ ЭД ПО ВИДАМ СПОРТА =====')
const exAgg = new Map<string, Agg>()
for (const s of SPORTS) exAgg.set(s, mk())
for (const b of pool) if (expressLegIds.has(b.id)) add(exAgg.get(b.sport) ?? mk(), b)
for (const [s, a] of exAgg) console.log(line(s, a))

// Итоги ЭД-дней по доминирующему спорту дня
console.log('\n--- Дни ЭД: статус (won/lost/void/pending) ---')
const daySt = new Map<string, number>()
for (const d of expressDaysInfo) daySt.set(d.status, (daySt.get(d.status) ?? 0) + 1)
console.log(Object.fromEntries(daySt))

/* ---------- 4. Динамика по месяцам (для контекста) ---------- */
console.log('\n===== 4. ДИНАМИКА ПО МЕСЯЦАМ (без СД, по дате матча, МСК) =====')
const byMonth = new Map<string, Agg>()
for (const b of pool) {
  const key = dayKey(b.matchDate).slice(0, 7) // YYYY-MM
  if (!byMonth.has(key)) byMonth.set(key, mk())
  add(byMonth.get(key)!, b)
}
for (const [m, a] of [...byMonth.entries()].sort()) console.log(line(m, a, 12))

await db.$disconnect()
