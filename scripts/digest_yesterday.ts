import { PrismaClient } from '@prisma/client'

const db = new PrismaClient()
const MSK = 3 * 3600e3

// Дата расчёта (МСК-день) — аргумент командной строки, например 2026-12-16
const arg = process.argv[2] ?? ''
if (!/^\d{4}-\d{2}-\d{2}$/.test(arg)) {
  console.error('Usage: bun scripts/digest_yesterday.ts YYYY-MM-DD (МСК-день)')
  process.exit(1)
}
const next = (d: Date) => new Date(d.getTime() + 24 * 3600e3)
const dayUTC0 = new Date(arg + 'T00:00:00Z') // полночь даты в UTC
const y0 = dayUTC0.getTime() - MSK // arg 00:00 МСК
const y1 = next(dayUTC0).getTime() - MSK // (arg+1) 00:00 МСК
// Ночная НБА: старты (arg+1) 00:00–12:00 МСК => игровое «вчера»
const t0 = y1
const t1 = y1 + 12 * 3600e3

console.log(`=== ОКНО ${arg}: календарный день ${arg} МСК + НБА-ночь до 12:00 МСК ===`)

const cal = await db.bet.findMany({
  where: { matchDate: { gte: new Date(y0), lt: new Date(y1) } },
  orderBy: { matchDate: 'asc' },
  include: { tipster: true },
})
const nbaNight = await db.bet.findMany({
  where: {
    matchDate: { gte: new Date(t0), lt: new Date(t1) },
    sport: 'basketball',
    league: { contains: 'НБА' },
  },
  orderBy: { matchDate: 'asc' },
  include: { tipster: true },
})

// Висяк 14.12: Орлов–Тенти, ТМ2.5 сетов — статус
const orlovTenti = await db.bet.findUnique({ where: { id: 'cmxmw91mq001wt7whnhsrh6f0' } })
if (orlovTenti) {
  console.log('=== ВИСЯК 14.12 Орлов-Тенти ===')
  console.log(
    [
      orlovTenti.status,
      'score ' + (orlovTenti.score ?? '—'),
      'p/l ' + (orlovTenti.profit ?? 'n/a'),
      orlovTenti.resultNote ?? '',
    ].join(' | '),
  )
}

const rows = [...cal, ...nbaNight]
let w = 0, l = 0, v = 0, p = 0, pl = 0
console.log('calendar day bets:', cal.length, '| nba night bets:', nbaNight.length, '| total:', rows.length)
for (const b of rows) {
  const msk = new Date(b.matchDate.getTime() + MSK)
  const hh = String(msk.getUTCHours()).padStart(2, '0')
  const mm = String(msk.getUTCMinutes()).padStart(2, '0')
  console.log(
    [
      `${String(msk.getUTCDate()).padStart(2, '0')}.12 ${hh}:${mm}`,
      b.sport,
      b.league,
      `${b.homeTeam} - ${b.awayTeam}`,
      b.selection,
      '@' + b.odds,
      'stake ' + b.stake,
      b.status,
      b.score === undefined || b.score === null ? '' : 'score ' + b.score,
      'p/l ' + (b.profit === undefined || b.profit === null ? 'n/a' : (b.profit as any).toFixed?.(2)),
      'conf ' + b.confidence,
      b.tipster?.name ?? b.tipsterId ?? '—',
      b.isBetOfDay ? '[СД]' : '',
      b.isRealMatch ? '[real]' : '',
      'id ' + b.id,
    ].join(' | '),
  )
  console.log('   analysis:', (b.analysis || '').slice(0, 900))
  if (b.resultNote) console.log('   resultNote:', b.resultNote)
  if (b.starLogic) console.log('   starLogic:', b.starLogic.slice(0, 700))
  if (b.status === 'won') { w++; pl += Number(b.profit ?? 0) }
  else if (b.status === 'lost') { l++; pl += Number(b.profit ?? 0) }
  else if (b.status === 'void') v++
  else p++
}
console.log(`=== ИТОГ окна ${arg}: won=${w} lost=${l} void=${v} pending=${p} | P/L=${pl.toFixed(2)} ===`)
await db.$disconnect()
