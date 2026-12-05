import { PrismaClient } from '@prisma/client'

const db = new PrismaClient()

function mskStartOfDay(d: Date): Date {
  const shifted = new Date(d.getTime() + 3 * 3600_000)
  const m = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate())
  return new Date(m - 3 * 3600_000)
}
function mskDayKey(d: Date): string {
  return new Date(d.getTime() + 3 * 3600_000).toISOString().slice(0, 10)
}
const NBA_NIGHT_SINCE = '2026-12-01'
function isNbaNightStart(date: Date, sport: string, league: string): boolean {
  if (sport !== 'basketball' || !/НБА|NBA/i.test(league)) return false
  const midnight = mskStartOfDay(date)
  const since = date.getTime() - midnight.getTime()
  if (since <= 0 || since >= 12 * 3600_000) return false
  const shiftedKey = mskDayKey(new Date(midnight.getTime() - 86400e3))
  return shiftedKey >= NBA_NIGHT_SINCE
}
function mskSportDayKey(date: Date, sport: string, league: string): string {
  return isNbaNightStart(date, sport, league)
    ? mskDayKey(new Date(mskStartOfDay(date).getTime() - 86400e3))
    : mskDayKey(date)
}

async function main() {
  const dateKey = process.argv[2] || '2026-12-04'
  const startUtc = mskStartOfDay(new Date(dateKey + 'T12:00:00Z'))
  const nextNoonUtc = new Date(startUtc.getTime() + (24 + 12) * 3600_000)
  const bets = await db.bet.findMany({
    where: { isRealMatch: true, matchDate: { gte: startUtc, lt: nextNoonUtc } },
    include: { tipster: { select: { name: true } } },
    orderBy: { matchDate: 'asc' },
  })
  const day = bets.filter((b) => mskSportDayKey(b.matchDate, b.sport, b.league) === dateKey)
  console.log(`=== Game day ${dateKey}: ${day.length} bets ===`)
  let pl = 0, won = 0, lost = 0, voided = 0, pend = 0, staked = 0
  for (const b of day) {
    let p = 0
    if (b.status === 'won') { p = b.stake * (b.odds - 1); won++ }
    else if (b.status === 'lost') { p = -b.stake; lost++ }
    else if (b.status === 'void') { voided++ }
    else pend++
    if (b.status !== 'pending') { pl += p; staked += b.stake }
    console.log([
      new Date(b.matchDate.getTime() + 3 * 3600_000).toISOString().slice(5, 16).replace('T', ' '),
      `${b.homeTeam} — ${b.awayTeam}`.slice(0, 46),
      `${b.market} ${b.selection}`.slice(0, 40),
      `@${b.odds}`, `${b.stake}u`,
      b.status,
      p ? p.toFixed(2) : '',
      (b.resultNote ?? '').slice(0, 58),
      b.tipster?.name ?? '-',
      b.isBetOfDay ? '[СД]' : '',
      b.starLogic ? '[star]' : '',
    ].join(' | '))
  }
  console.log(`--- resolved: ${won}W/${lost}L/${voided}V, pending: ${pend}, staked resolved: ${staked}u, P/L: ${pl.toFixed(2)}u`)
  const ed = await db.expressDay.findUnique({ where: { dateKey } })
  console.log(`expressDay ${dateKey}:`, ed ? JSON.stringify(ed).slice(0, 200) : 'NO RECORD')
  await db.$disconnect()
}
main()
