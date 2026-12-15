import { PrismaClient } from '@prisma/client'

const db = new PrismaClient()
const MSK = 3 * 3600e3
// Окно карты: 15.12 12:00 MSK (вкл) .. 16.12 12:00 MSK (искл)
const w0 = Date.parse('2026-12-15T09:00:00Z')
const w1 = Date.parse('2026-12-16T09:00:00Z')
const bets = await db.bet.findMany({
  where: { matchDate: { gte: new Date(w0), lt: new Date(w1) } },
  orderBy: { matchDate: 'asc' },
  include: { tipster: true },
})
console.log('window bets:', bets.length)
for (const b of bets) {
  const msk = new Date(b.matchDate.getTime() + MSK)
  const hh = String(msk.getUTCHours()).padStart(2, '0')
  console.log('\n===', `${hh}:${String(msk.getUTCMinutes()).padStart(2, '0')} MSK`, b.sport, '|', b.league, '|', `${b.homeTeam} - ${b.awayTeam}`, '|', b.selection, '@', b.odds, '| stake', b.stake, '| conf', b.confidence, '| tip', b.tipster?.name, '| BoD', b.isBetOfDay)
  console.log('analysis:', b.analysis)
  if (b.starLogic) console.log('starLogic:', b.starLogic.slice(0, 500))
}
await db.$disconnect()
