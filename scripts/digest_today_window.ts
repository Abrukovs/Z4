import { PrismaClient } from '@prisma/client'

const db = new PrismaClient()
const MSK = 3 * 3600e3
// Окно карты: аргумент YYYY-MM-DD — день старта по МСК; [D 12:00 МСК .. D+1 12:00 МСК)
const arg = process.argv[2] ?? ''
if (!/^\d{4}-\d{2}-\d{2}$/.test(arg)) {
  console.error('Usage: bun scripts/digest_today_window.ts YYYY-MM-DD (МСК-день старта)')
  process.exit(1)
}
const dayUTC0 = new Date(arg + 'T00:00:00Z')
const w0 = dayUTC0.getTime() + 12 * 3600e3 - MSK // D 12:00 МСК
const w1 = w0 + 24 * 3600e3 // D+1 12:00 МСК
console.log(`=== ОКНО КАРТЫ: ${arg} 12:00 МСК -> след. день 12:00 МСК ===`)
const bets = await db.bet.findMany({
  where: { matchDate: { gte: new Date(w0), lt: new Date(w1) } },
  orderBy: { matchDate: 'asc' },
  include: { tipster: true },
})
console.log('window bets:', bets.length)
for (const b of bets) {
  const msk = new Date(b.matchDate.getTime() + MSK)
  const hh = String(msk.getUTCHours()).padStart(2, '0')
  console.log(
    '\n===', `${String(msk.getUTCDate()).padStart(2, '0')}.${String(msk.getUTCMonth() + 1).padStart(2, '0')} ${hh}:${String(msk.getUTCMinutes()).padStart(2, '0')} МСК`,
    b.sport, '|', b.league, '|', `${b.homeTeam} - ${b.awayTeam}`, '|', b.selection, '@', b.odds, '| stake', b.stake, '| conf', b.confidence, '| tip', b.tipster?.name, '| BoD', b.isBetOfDay, '|', b.status, '| id', b.id,
  )
  console.log('analysis:', b.analysis)
  if (b.starLogic) console.log('starLogic:', b.starLogic.slice(0, 600))
}
await db.$disconnect()
