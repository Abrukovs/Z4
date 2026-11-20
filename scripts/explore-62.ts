/* Task 62: разведка данных — что лежит в БД по спортам/рынкам/категориям.
 * Запуск: bun scripts/explore-62.ts (только чтение, ничего не меняем) */
import { PrismaClient } from '@prisma/client'
const db = new PrismaClient()

const bets = await db.bet.findMany({ where: { isRealMatch: true } })
console.log('=== РЕАЛЬНЫХ ПРОГНОЗОВ (isRealMatch):', bets.length)

// Диапазон дат
const dates = bets.map((b) => b.matchDate.getTime()).sort((a, b) => a - b)
console.log('от', new Date(dates[0]).toISOString(), 'до', new Date(dates[dates.length - 1]).toISOString())

// Статусы
const byStatus = new Map<string, number>()
for (const b of bets) byStatus.set(b.status, (byStatus.get(b.status) ?? 0) + 1)
console.log('статусы:', Object.fromEntries(byStatus))

// СД
const bod = bets.filter((b) => b.isBetOfDay)
console.log('СД (isBetOfDay):', bod.length)

// По видам спорта: total/won/lost/void/pending
console.log('\n=== ПО ВИДАМ СПОРТА ===')
const sports = ['football', 'tennis', 'hockey', 'basketball']
for (const s of sports) {
  const sb = bets.filter((b) => b.sport === s)
  if (!sb.length) { console.log(s, '— 0'); continue }
  const won = sb.filter((b) => b.status === 'won').length
  const lost = sb.filter((b) => b.status === 'lost').length
  const void_ = sb.filter((b) => b.status === 'void').length
  const pend = sb.filter((b) => b.status === 'pending').length
  const dec = won + lost
  const profit = sb.reduce((a, b) =>
    b.status === 'won' ? a + b.stake * (b.odds - 1) : b.status === 'lost' ? a - b.stake : a, 0)
  const staked = sb.filter((b) => b.status !== 'pending').reduce((a, b) => a + b.stake, 0)
  console.log(`${s}: total=${sb.length} won=${won} lost=${lost} void=${void_} pend=${pend} ` +
    `wr=${dec ? ((won / dec) * 100).toFixed(1) : '-'}% profit=${profit.toFixed(1)} staked=${staked.toFixed(0)} roi=${staked ? ((profit / staked) * 100).toFixed(1) : '-'}%`)
}

// Рынки: уникальные значения market + selection примеры
console.log('\n=== РЫНКИ (market) по спортам ===')
for (const s of sports) {
  const sb = bets.filter((b) => b.sport === s)
  const byMarket = new Map<string, { n: number; won: number; lost: number; void: number; pend: number; sel: Set<string> }>()
  for (const b of sb) {
    const cur = byMarket.get(b.market) ?? { n: 0, won: 0, lost: 0, void: 0, pend: 0, sel: new Set<string>() }
    cur.n++
    if (b.status === 'won') cur.won++
    else if (b.status === 'lost') cur.lost++
    else if (b.status === 'void') cur.void++
    else cur.pend++
    cur.sel.add(b.selection.split('—')[0].trim())
    byMarket.set(b.market, cur)
  }
  console.log(`\n--- ${s} ---`)
  for (const [m, v] of [...byMarket.entries()].sort((a, b) => b[1].n - a[1].n)) {
    console.log(`  ${m}: n=${v.n} (${v.won}W/${v.lost}L/${v.void}V/${v.pend}P) выборы: ${[...v.sel].slice(0, 8).join(' | ')}`)
  }
}

// Лиги (для контекста)
console.log('\n=== ТОП ЛИГ ===')
const byLeague = new Map<string, number>()
for (const b of bets) byLeague.set(`${b.sport}::${b.league}`, (byLeague.get(`${b.sport}::${b.league}`) ?? 0) + 1)
for (const [l, n] of [...byLeague.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log(`  ${l}: ${n}`)

await db.$disconnect()
