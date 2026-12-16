import { PrismaClient } from '@prisma/client'

const db = new PrismaClient()
const MSK = 3 * 3600e3

// Окно «вчера» по МСК: 2026-12-15 00:00 MSK .. 2026-12-16 00:00 MSK
const y0 = Date.parse('2026-12-15T00:00:00Z') - MSK
const y1 = Date.parse('2026-12-16T00:00:00Z') - MSK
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

const rows = [...cal, ...nbaNight]
console.log('calendar 15.12:', cal.length, '| nba night (16.12 morning):', nbaNight.length, '| total:', rows.length)
for (const b of rows) {
  const msk = new Date(b.matchDate.getTime() + MSK)
  const hh = String(msk.getUTCHours()).padStart(2, '0')
  const mm = String(msk.getUTCMinutes()).padStart(2, '0')
  console.log(
    [
      `16-${String(msk.getUTCMonth() + 1).padStart(2, '0')}-${String(msk.getUTCDate()).padStart(2, '0')} ${hh}:${mm}`,
      b.sport,
      b.league.slice(0, 40),
      `${b.homeTeam} - ${b.awayTeam}`,
      b.selection,
      '@' + b.odds,
      'st ' + b.stake,
      b.status,
      b.score ? 'score ' + b.score : '',
      'conf ' + b.confidence,
      b.tipster?.name ?? '—',
      b.isBetOfDay ? '[СД]' : '',
      b.starLogic ? '[starLogic]' : '',
      'id ' + b.id,
    ].join(' | '),
  )
  console.log('   analysis:', (b.analysis || '').slice(0, 500))
  if (b.resultNote) console.log('   resultNote:', b.resultNote.slice(0, 300))
}
// Ретро: Орлов–Тенти (карта 14.12, обещали зачесть сегодня)
const retro = await db.bet.findUnique({ where: { id: 'cmxmw91mq001wt7whnhsrh6f0' } })
console.log('\nRETRO Орлов-Тенти:', retro.status, retro.score ?? '', (retro.resultNote ?? '').slice(0, 200))
await db.$disconnect()
