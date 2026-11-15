/** Зонды: какой срез даёт +30.93 из прошлой сводки */
import { db } from '../src/lib/db'
const MSK = 3 * 3600e3
const dk = (t: number) => new Date(t + MSK).toISOString().slice(0, 10)
const r2 = (v: number) => Math.round(v * 100) / 100
const sp = (b: { status: string; stake: number; odds: number }) =>
  b.status === 'won' ? b.stake * (b.odds - 1) : b.status === 'lost' ? -b.stake : 0

const bets = await db.bet.findMany()
const frozenRows = await db.expressDay.findMany()
const frozen = new Map<string, string[]>()
for (const row of frozenRows) {
  try {
    const ids = JSON.parse(row.legIds) as unknown
    if (Array.isArray(ids) && ids.length >= 2) frozen.set(row.dateKey, ids as string[])
  } catch {}
}
const byId = new Map(bets.map((b) => [b.id, b]))

function cum(fromDay: string, toDay: string, opts: { ex: boolean } = { ex: true }) {
  let singles = 0
  const byDay = new Map<string, typeof bets>()
  for (const b of bets) {
    const k = dk(b.matchDate.getTime())
    if (k < fromDay || k > toDay) continue
    if (b.status !== 'pending') singles += sp(b)
    if (!b.isBetOfDay) (byDay.get(k) ?? byDay.set(k, []).get(k)!).push(b)
  }
  let ex = 0
  if (opts.ex)
    for (const [k, list] of byDay) {
      const legs = (frozen.get(k) ?? [])
        .map((id) => byId.get(id))
        .filter((b): b is (typeof bets)[number] => !!b && dk(b.matchDate.getTime()) === k)
      const use = legs.length >= 2
        ? legs
        : list.slice().sort((a, b) => b.confidence - a.confidence || a.matchDate.getTime() - b.matchDate.getTime()).slice(0, 3)
      if (use.length < 2 || use.some((g) => g.status === 'pending')) continue
      if (use.some((g) => g.status === 'lost')) { ex -= 10; continue }
      const eff = use.filter((g) => g.status === 'won').reduce((x, g) => x * g.odds, 1)
      if (eff > 1) ex += 10 * (eff - 1)
    }
  return { singles: r2(singles), ex: r2(ex), total: r2(singles + ex) }
}

console.log('03.11–12.11 (полный):', JSON.stringify(cum('2026-11-03', '2026-11-12')))
console.log('03.11–13.11 (полный):', JSON.stringify(cum('2026-11-03', '2026-11-13')))
console.log('06.11–12.11 (полный):', JSON.stringify(cum('2026-11-06', '2026-11-12')))
console.log('06.11–13.11 (полный):', JSON.stringify(cum('2026-11-06', '2026-11-13')))
console.log('03.11–12.11 (без экспрессов):', JSON.stringify(cum('2026-11-03', '2026-11-12', { ex: false })))
console.log('03.11–13.11 (без экспрессов):', JSON.stringify(cum('2026-11-03', '2026-11-13', { ex: false })))
console.log('06.11–13.11 (без экспрессов):', JSON.stringify(cum('2026-11-06', '2026-11-13', { ex: false })))
// вся история по 12.11 / 13.11 / 15.11
const allDays = bets.map((b) => dk(b.matchDate.getTime())).sort()
console.log('диапазон всей истории:', allDays[0], '..', allDays[allDays.length - 1])
console.log('все время–12.11:', JSON.stringify(cum('2000-01-01', '2026-11-12')))
console.log('все время–13.11:', JSON.stringify(cum('2000-01-01', '2026-11-13')))
console.log('все время–15.11:', JSON.stringify(cum('2000-01-01', '2026-11-15')))
process.exit(0)
