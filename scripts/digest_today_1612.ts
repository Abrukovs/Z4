import { PrismaClient } from '@prisma/client'

const db = new PrismaClient()
const MSK = 3 * 3600e3
// Окно карты: 16.12 12:00 MSK (вкл) .. 17.12 12:00 MSK (искл)
const w0 = Date.parse('2026-12-16T09:00:00Z')
const w1 = Date.parse('2026-12-17T09:00:00Z')
// Ночные НБА 17.12 00:00-12:00 MSK = игровое «сегодня»
const n0 = Date.parse('2026-12-16T21:00:00Z')
const n1 = n0 + 12 * 3600e3

const bets = await db.bet.findMany({
  where: { matchDate: { gte: new Date(w0), lt: new Date(w1) } },
  orderBy: { matchDate: 'asc' },
  include: { tipster: true },
})
console.log('window bets:', bets.length)
for (const b of bets) {
  const msk = new Date(b.matchDate.getTime() + MSK)
  const hh = String(msk.getUTCHours()).padStart(2, '0')
  console.log('\n===', `${hh}:${String(msk.getUTCMinutes()).padStart(2, '0')} MSK`, b.sport, '|', b.league.slice(0, 44), '|', `${b.homeTeam} - ${b.awayTeam}`, '|', b.selection.slice(0, 40), '@', b.odds, '| st', b.stake, '| conf', b.confidence, '| tip', b.tipster?.name, '| BoD', b.isBetOfDay)
  console.log('analysis:', b.analysis.slice(0, 550))
  if (b.starLogic) {
    const sl = JSON.parse(b.starLogic)
    console.log('thesis:', sl.thesis)
    console.log('scenario:', (sl.scenario || '').slice(0, 300))
    console.log('risks:', (sl.risks || '').slice(0, 250))
  }
}
await db.$disconnect()
