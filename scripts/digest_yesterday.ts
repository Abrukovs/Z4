import { PrismaClient } from '@prisma/client'

const db = new PrismaClient()
const MSK = 3 * 3600e3

// Окно «вчера» по МСК: 2026-12-15 00:00 MSK .. 2026-12-16 00:00 MSK
const y0 = Date.parse('2026-12-15T00:00:00Z') - MSK // 14.12 21:00 UTC
const y1 = Date.parse('2026-12-16T00:00:00Z') - MSK // 15.12 21:00 UTC
// Ночная НБА: старты сегодня 00:00–12:00 МСК => игровое «вчера»
const t0 = y1
const t1 = y1 + 12 * 3600e3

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

// Висяк от 14.12: Орлов–Тенти, ТМ2.5 сетов — проверить статус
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
console.log('calendar day bets:', cal.length, '| nba night bets:', nbaNight.length, '| total:', rows.length)
for (const b of rows) {
  const msk = new Date(b.matchDate.getTime() + MSK)
  const hh = String(msk.getUTCHours()).padStart(2, '0')
  const mm = String(msk.getUTCMinutes()).padStart(2, '0')
  const dd = msk.getUTCDate()
  console.log(
    [
      `${dd}.12 ${hh}:${mm}`,
      b.sport,
      b.league,
      `${b.homeTeam} - ${b.awayTeam}`,
      b.selection,
      '@' + b.odds,
      'stake ' + b.stake,
      b.status,
      b.score === undefined || b.score === null ? '' : 'score ' + b.score,
      'p/l ' + (b.profit === undefined ? 'n/a' : (b.profit as any).toFixed?.(2)),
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
}
await db.$disconnect()
