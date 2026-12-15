import { PrismaClient } from '@prisma/client'

const db = new PrismaClient()
const MSK = 3 * 3600e3

// Окно «вчера» по МСК: 2026-12-14 00:00 MSK .. 2026-12-15 00:00 MSK
const y0 = Date.parse('2026-12-14T00:00:00Z') - MSK // 13.12 21:00 UTC
const y1 = Date.parse('2026-12-15T00:00:00Z') - MSK // 14.12 21:00 UTC
// Ночная НБА: старты сегодня 00:00–12:00 МСК => игровое «вчера»
const t0 = y1
const t1 = y1 + 12 * 3600e3

const cal = await db.bet.findMany({
  where: { matchDate: { gte: new Date(y0), lt: new Date(y1) } },
  orderBy: { matchDate: 'asc' },
})
const nbaNight = await db.bet.findMany({
  where: {
    matchDate: { gte: new Date(t0), lt: new Date(t1) },
    sport: 'basketball',
    league: { contains: 'НБА' },
  },
  orderBy: { matchDate: 'asc' },
})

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
  console.log('   analysis:', (b.analysis || '').slice(0, 700))
  if (b.resultNote) console.log('   resultNote:', b.resultNote)
  if (b.starLogic) console.log('   starLogic:', b.starLogic.slice(0, 700))
}
await db.$disconnect()
