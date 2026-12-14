/**
 * Статистика одиночных пиков «Ставки Дня» за последние 30 дней (МСК-дни).
 * Для ответа владельцу 14.12 и как образец для пн-сверки 21.12.
 * Запуск: cd /home/z/my-project && bun scripts/month_stats.ts
 */
import { db } from '../src/lib/db'

const MSK = 3 * 3600e3
const dayKey = (t: number) => new Date(t + MSK).toISOString().slice(0, 10)
const r1 = (v: number) => Math.round(v * 10) / 10

type B = Awaited<ReturnType<typeof db.bet.findMany>>[number]
type Agg = { w: number; l: number; v: number; pl: number; st: number }
const mk = (): Agg => ({ w: 0, l: 0, v: 0, pl: 0, st: 0 })
const plOf = (b: B) =>
  b.status === 'won' ? b.stake * (b.odds - 1) : b.status === 'lost' ? -b.stake : 0

const classify = (b: B): string => {
  const s = `${b.market} ${b.selection}`
  if (/ТБ|ТМ|тотал/i.test(s)) return 'тотал'
  if (/ОЗ|обе забьют/i.test(s)) return 'ОЗ'
  if (/Ф[12]|фора|гандикап/i.test(s)) return 'фора'
  if (/П1|П2|1X2|исход|победа|ничья|ML/i.test(s)) return 'ML (исход)'
  return 'прочее'
}
const sportLabel = (b: B) =>
  b.sport === 'basketball' && /НБА|NBA/i.test(b.league)
    ? 'баскетбол (НБА)'
    : b.sport

function add(m: Map<string, Agg>, k: string, b: B) {
  const a = m.get(k) ?? mk()
  if (b.status === 'won') a.w++
  else if (b.status === 'lost') a.l++
  else a.v++
  a.pl += plOf(b)
  a.st += b.stake
  m.set(k, a)
}
const line = (k: string, a: Agg) =>
  `${k}: ${a.w}-${a.l}${a.v ? `-${a.v}в` : ''} | винрейт ${
    a.w + a.l ? Math.round((a.w / (a.w + a.l)) * 100) : '—'
  }% | P/L ${a.pl >= 0 ? '+' : ''}${r1(a.pl)} ед. (оборот ${r1(a.st)})`

async function main() {
  const now = Date.now()
  const todayKey = dayKey(now)
  const fromKey = dayKey(now - 30 * 86400e3)
  const from14 = dayKey(now - 14 * 86400e3)

  const all = await db.bet.findMany({ include: { tipster: { select: { name: true } } } })
  const exRows = await db.expressDay.findMany()
  const legIds = new Set<string>()
  for (const r of exRows) {
    try {
      const a = JSON.parse(r.legIds)
      if (Array.isArray(a)) a.forEach((x: unknown) => legIds.add(String(x)))
    } catch {}
  }

  const inPeriod = all.filter((b) => {
    const k = dayKey(b.matchDate.getTime())
    return k >= fromKey && k <= todayKey
  })
  const singles = inPeriod.filter((b) => !legIds.has(b.id))
  const settled = singles.filter((b) => b.status !== 'pending')
  const recent = settled.filter((b) => dayKey(b.matchDate.getTime()) >= from14)

  console.log(
    `ПЕРИОД: ${fromKey} … ${todayKey} (МСК). Пиков всего: ${inPeriod.length}; ` +
      `одиночных: ${singles.length}; реализовано: ${settled.length}; pending: ${singles.length - settled.length}`,
  )

  // --- sanity: все варианты рынка в периоде ---
  const markets = new Map<string, number>()
  for (const b of singles) markets.set(b.market, (markets.get(b.market) ?? 0) + 1)
  console.log(
    '\nРЫНКИ (market): ' + [...markets.entries()].map(([m, c]) => `${m} ×${c}`).join(' | '),
  )
  const selSample = new Map<string, string>()
  for (const b of singles) if (!selSample.has(b.market)) selSample.set(b.market, b.selection)
  console.log(
    'ПРИМЕРЫ selection: ' + [...selSample.entries()].map(([m, s]) => `${m} → «${s}»`).join(' | '),
  )

  // --- агрегаты ---
  const bySrc = new Map<string, Agg>()
  const bySport = new Map<string, Agg>()
  const byMkt = new Map<string, Agg>()
  const byTip = new Map<string, Agg>()
  const byTip14 = new Map<string, Agg>()
  const bySportMkt = new Map<string, Agg>()

  for (const b of settled) {
    const src = b.isBetOfDay
      ? 'СД (ставка дня)'
      : b.tipster
        ? 'Эксперты (пики типстеров)'
        : 'Прочие (без типстера)'
    add(bySrc, src, b)
    add(bySport, sportLabel(b), b)
    add(byMkt, classify(b), b)
    add(byTip, b.tipster?.name ?? '— без типстера', b)
    add(bySportMkt, `${sportLabel(b)} / ${classify(b)}`, b)
  }
  for (const b of recent) add(byTip14, b.tipster?.name ?? '— без типстера', b)

  const tot = mk()
  for (const b of settled) {
    if (b.status === 'won') tot.w++
    else if (b.status === 'lost') tot.l++
    else tot.v++
    tot.pl += plOf(b)
    tot.st += b.stake
  }

  console.log('\n=== ОБЩЕЕ (одиночные, реализованные) ===')
  console.log(line('ВСЕГО', tot))
  const w7 = mk()
  for (const b of settled.filter((x) => dayKey(x.matchDate.getTime()) >= dayKey(now - 7 * 86400e3))) {
    if (b.status === 'won') w7.w++
    else if (b.status === 'lost') w7.l++
    else w7.v++
    w7.pl += plOf(b)
    w7.st += b.stake
  }
  console.log(line('Последние 7 дней', w7))

  console.log('\n=== ПО ИСТОЧНИКУ ===')
  for (const [k, a] of bySrc) console.log(line(k, a))

  console.log('\n=== ПО ВИДУ СПОРТА ===')
  for (const [k, a] of [...bySport].sort((x, y) => y[1].pl - x[1].pl)) console.log(line(k, a))

  console.log('\n=== ПО РЫНКУ ===')
  for (const [k, a] of [...byMkt].sort((x, y) => y[1].pl - x[1].pl)) console.log(line(k, a))

  console.log('\n=== СПОРТ × РЫНОК (n≥3) ===')
  for (const [k, a] of [...bySportMkt].sort((x, y) => y[1].pl - x[1].pl)) {
    const n = a.w + a.l + a.v
    if (n >= 3) console.log(line(k, a))
  }

  console.log('\n=== ПО ТИПСТЕРАМ (30 дней) ===')
  for (const [k, a] of [...byTip].sort((x, y) => y[1].pl - x[1].pl)) console.log(line(k, a))

  console.log('\n=== ПО ТИПСТЕРАМ (последние 14 дней — свежая форма) ===')
  for (const [k, a] of [...byTip14].sort((x, y) => y[1].pl - x[1].pl)) console.log(line(k, a))

  // --- точка старта версии «без футбольных ML» ---
  const footML = all
    .filter(
      (b) =>
        b.sport === 'football' &&
        /П1|П2|1X2|исход|победа|ничья|ML/i.test(`${b.market} ${b.selection}`),
    )
    .sort((a, b) => a.matchDate.getTime() - b.matchDate.getTime())
  if (footML.length) {
    const last = footML[footML.length - 1]
    const lk = dayKey(last.matchDate.getTime())
    console.log(
      `\nПОСЛЕДНИЙ ФУТБОЛЬНЫЙ ML-ПИК: ${lk} | ${last.homeTeam} — ${last.awayTeam} | ${last.selection} (${last.league})`,
    )
    const cutFrom = dayKey(last.matchDate.getTime() + 86400e3)
    const since = settled.filter((b) => dayKey(b.matchDate.getTime()) >= cutFrom)
    const a = mk()
    for (const b of since) {
      if (b.status === 'won') a.w++
      else if (b.status === 'lost') a.l++
      else a.v++
      a.pl += plOf(b)
      a.st += b.stake
    }
    console.log(line(`СИНЦЕ СТАРТА ВЕРСИИ без футб. ML (${cutFrom}… сегодня)`, a))
    const footML30 = footML.filter((b) => dayKey(b.matchDate.getTime()) >= fromKey && b.status !== 'pending')
    const f = mk()
    for (const b of footML30) {
      if (b.status === 'won') f.w++
      else if (b.status === 'lost') f.l++
      else f.v++
      f.pl += plOf(b)
      f.st += b.stake
    }
    if (footML30.length) console.log(line('Футбольные ML за 30 дней (для сравнения)', f))
    else console.log('Футбольных ML за последние 30 дней: 0 — версия работает')
  } else {
    console.log('\nФутбольных ML-пиков в БД не найдено вовсе.')
  }

  process.exit(0)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
