/** Быстрый срез: окно дайджеста 28.11–12.12 по типстерам + разбивка по рынкам. */
import { db } from '../src/lib/db'

const MSK = 3 * 3600e3
const dayKey = (t: number) => new Date(t + MSK).toISOString().slice(0, 10)
const r1 = (v: number) => Math.round(v * 10) / 10

type B = Awaited<ReturnType<typeof db.bet.findMany>>[number]
const plOf = (b: B) =>
  b.status === 'won' ? b.stake * (b.odds - 1) : b.status === 'lost' ? -b.stake : 0

const cls = (b: B) => {
  const s = `${b.market} ${b.selection}`
  if (/ТБ|ТМ|тотал/i.test(s)) return 'тотал'
  if (/ОЗ|обе забьют/i.test(s)) return 'ОЗ'
  if (/Ф[12]|фора/i.test(s)) return 'фора'
  if (/П1|П2|1X2|исход|победа|ML/i.test(s)) return 'ML'
  return 'прочее'
}

async function main() {
  const all = await db.bet.findMany({ include: { tipster: { select: { name: true } } } })
  const exRows = await db.expressDay.findMany()
  const legIds = new Set<string>()
  for (const r of exRows) {
    try {
      const a = JSON.parse(r.legIds)
      if (Array.isArray(a)) a.forEach((x: unknown) => legIds.add(String(x)))
    } catch {}
  }

  const win = (from: string, to: string) =>
    all.filter(
      (b) =>
        !legIds.has(b.id) &&
        b.status !== 'pending' &&
        (() => {
          const k = dayKey(b.matchDate.getTime())
          return k >= from && k <= to
        })(),
    )

  // 1) Окно дайджеста 28.11–12.12 по типстерам
  console.log('=== ОКНО ДАЙДЖЕСТА 28.11–12.12 (типстеры) ===')
  const m1 = new Map<string, { w: number; l: number; v: number; pl: number }>()
  for (const b of win('2026-11-28', '2026-12-12')) {
    const k = b.tipster?.name ?? '—'
    const a = m1.get(k) ?? { w: 0, l: 0, v: 0, pl: 0 }
    if (b.status === 'won') a.w++
    else if (b.status === 'lost') a.l++
    else a.v++
    a.pl += plOf(b)
    m1.set(k, a)
  }
  for (const [k, a] of [...m1].sort((x, y) => y[1].pl - x[1].pl))
    console.log(
      `${k}: ${a.w}-${a.l}${a.v ? `-${a.v}в` : ''} | ${a.w + a.l ? Math.round((a.w / (a.w + a.l)) * 100) : '—'}% | ${a.pl >= 0 ? '+' : ''}${r1(a.pl)} ед.`,
    )

  // 2) Разбивка по рынкам: СД и каждый типстер, окно 14.11–14.12
  console.log('\n=== ТИПСТЕР × РЫНОК (14.11–14.12) ===')
  const m2 = new Map<string, { w: number; l: number; pl: number }>()
  for (const b of win('2026-11-14', '2026-12-14')) {
    const k = `${b.tipster?.name ?? '—'} / ${cls(b)}`
    const a = m2.get(k) ?? { w: 0, l: 0, pl: 0 }
    if (b.status === 'won') a.w++
    else if (b.status === 'lost') a.l++
    a.pl += plOf(b)
    m2.set(k, a)
  }
  for (const [k, a] of [...m2].sort((x, y) => y[1].pl - x[1].pl))
    console.log(`${k}: ${a.w}-${a.l} | ${a.pl >= 0 ? '+' : ''}${r1(a.pl)} ед.`)

  // 3) Соколов: ранняя яма vs свежая форма
  console.log('\n=== СОКОЛОВ: по периодам и рынкам ===')
  for (const [label, from, to] of [
    ['14.11–27.11 (яма)', '2026-11-14', '2026-11-27'],
    ['28.11–14.12 (форма)', '2026-11-28', '2026-12-14'],
  ] as const) {
    const list = win(from, to).filter((b) => b.tipster?.name === 'Алексей Соколов')
    let pl = 0
    let w = 0
    let l = 0
    const byM = new Map<string, { w: number; l: number; pl: number }>()
    for (const b of list) {
      if (b.status === 'won') w++
      else if (b.status === 'lost') l++
      pl += plOf(b)
      const a = byM.get(cls(b)) ?? { w: 0, l: 0, pl: 0 }
      if (b.status === 'won') a.w++
      else if (b.status === 'lost') a.l++
      a.pl += plOf(b)
      byM.set(cls(b), a)
    }
    console.log(
      `${label}: ${w}-${l} | ${pl >= 0 ? '+' : ''}${r1(pl)} ед. | ` +
        [...byM.entries()].map(([mk2, a]) => `${mk2} ${a.w}-${a.l} (${a.pl >= 0 ? '+' : ''}${r1(a.pl)})`).join(', '),
    )
  }

  // 4) Морозов: ОЗ vs тотал по периодам
  console.log('\n=== МОРОЗОВ: по периодам и рынкам ===')
  for (const [label, from, to] of [
    ['14.11–27.11', '2026-11-14', '2026-11-27'],
    ['28.11–14.12', '2026-11-28', '2026-12-14'],
  ] as const) {
    const list = win(from, to).filter((b) => b.tipster?.name === 'Игорь Морозов')
    let pl = 0
    let w = 0
    let l = 0
    const byM = new Map<string, { w: number; l: number; pl: number }>()
    for (const b of list) {
      if (b.status === 'won') w++
      else if (b.status === 'lost') l++
      pl += plOf(b)
      const a = byM.get(cls(b)) ?? { w: 0, l: 0, pl: 0 }
      if (b.status === 'won') a.w++
      else if (b.status === 'lost') a.l++
      a.pl += plOf(b)
      byM.set(cls(b), a)
    }
    console.log(
      `${label}: ${w}-${l} | ${pl >= 0 ? '+' : ''}${r1(pl)} ед. | ` +
        [...byM.entries()].map(([mk2, a]) => `${mk2} ${a.w}-${a.l} (${a.pl >= 0 ? '+' : ''}${r1(a.pl)})`).join(', '),
    )
  }

  process.exit(0)
}
main().catch((e) => {
  console.error(e)
  process.exit(1)
})
