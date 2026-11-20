import { SPORT_KEYS } from '@/lib/types'
import type {
  EfficiencyMarketRow,
  EfficiencyReport,
  EfficiencyRow,
  EfficiencySportMarkets,
} from '@/lib/types'
import type { BetWithTipster, ExpressDay } from '@/lib/express-history'

/* ------------------------------------------------------------------------
   Task 62 (20.11): аналитика «что нам удаётся лучше».

   Считается по «Экспрессу дня» + ленте прогнозов — «Ставка дня» исключена
   (итог формата и так всегда виден в статистике, покарточная статистика
   экспертов — на главной). Разрезы:
     1) рейтинг видов спорта по проходимости;
     2) рынки внутри каждого спорта (+ выборы П1/П2/Х, ТБ/ТМ…);
     3) ноги «Экспресса дня» по видам спорта.

   Чистая функция над уже загруженными прогнозами — единая логика
   для /api/stats и скриптов проверки.
------------------------------------------------------------------------- */

/** Минимум расчётных прогнозов, чтобы рынок можно было назвать удачным/неудачным */
export const MIN_SAMPLE = 15

function round2(v: number): number {
  return Math.round(v * 100) / 100
}

/* Аккумулятор строки (рынок / выбор / вид спорта) */
interface Acc {
  won: number
  lost: number
  void: number
  pending: number
  profit: number
  staked: number
  oddsSum: number
}

const newAcc = (): Acc => ({
  won: 0,
  lost: 0,
  void: 0,
  pending: 0,
  profit: 0,
  staked: 0,
  oddsSum: 0,
})

/** Зашло → +stake×(к−1); мимо → −stake; возврат → 0 (оборот учитывается).
 *  Проходимость считается по зашло/(зашло+мимо) — возвраты не мешают. */
function addBet(acc: Acc, b: BetWithTipster): void {
  if (b.status === 'won') {
    acc.won++
    acc.profit += b.stake * (b.odds - 1)
    acc.staked += b.stake
    acc.oddsSum += b.odds
  } else if (b.status === 'lost') {
    acc.lost++
    acc.profit -= b.stake
    acc.staked += b.stake
    acc.oddsSum += b.odds
  } else if (b.status === 'void') {
    acc.void++
    acc.staked += b.stake
  } else {
    acc.pending++
  }
}

function toRow(label: string, acc: Acc): EfficiencyRow {
  const decided = acc.won + acc.lost
  return {
    label,
    total: decided + acc.void,
    won: acc.won,
    lost: acc.lost,
    void: acc.void,
    pending: acc.pending,
    winrate: decided > 0 ? round2((acc.won / decided) * 100) : 0,
    profit: round2(acc.profit),
    roi: acc.staked > 0 ? round2((acc.profit / acc.staked) * 100) : 0,
    avgOdds: decided > 0 ? round2(acc.oddsSum / decided) : 0,
    enough: decided >= MIN_SAMPLE,
  }
}

/** Достаточная выборка — выше; внутри — по проходимости, затем по объёму */
function byWinrate(a: EfficiencyRow, b: EfficiencyRow): number {
  if (a.enough !== b.enough) return a.enough ? -1 : 1
  return b.winrate - a.winrate || b.total - a.total
}

/** Выбор → группа для детализации: «ТБ 2.5»/«ТБ 158.5» → «Тотал больше (ТБ)»,
 *  «Ф1 -1.5» → «Фора Ф1», «П1 — Победа хозяев» → «П1». Линии уводим в группу,
 *  иначе баскетбольные тоталы распадаются на десяток строк по одной ставке. */
export function selectionGroup(selection: string): string {
  const sel = selection.split('—')[0].trim()
  const total = sel.match(/^(ТБ|ТМ)\s*[\d.]+/)
  if (total) return total[1] === 'ТБ' ? 'Тотал больше (ТБ)' : 'Тотал меньше (ТМ)'
  const handicap = sel.match(/^Ф([12])/)
  if (handicap) return `Фора Ф${handicap[1]}`
  return sel
}

/**
 * Отчёт «что нам удаётся лучше».
 *
 * @param bets        все реальные прогнозы (isRealMatch) с tipster
 * @param expressDays ретроспектива «Экспресса дня» (computeExpressDays):
 *                    ноги берутся из неё — заморозка священна, нога могла
 *                    стать «Ставкой дня» уже после фиксации состава
 */
export function computeEfficiency(
  bets: BetWithTipster[],
  expressDays: ExpressDay[],
): EfficiencyReport {
  // Анализ «ЭД + лента»: каждая нога ЭД входит один раз (это прогноз ленты,
  // попавший в состав), «Ставка дня» исключена целиком.
  const pool = bets.filter((b) => !b.isBetOfDay)

  const sports: EfficiencySportMarkets[] = []
  for (const sport of SPORT_KEYS) {
    const sportBets = pool.filter((b) => b.sport === sport)
    if (sportBets.length === 0) continue

    const overallAcc = newAcc()
    const marketMap = new Map<string, { acc: Acc; sels: Map<string, Acc> }>()
    for (const b of sportBets) {
      addBet(overallAcc, b)
      const entry = marketMap.get(b.market) ?? { acc: newAcc(), sels: new Map() }
      addBet(entry.acc, b)
      const selKey = selectionGroup(b.selection)
      const selAcc = entry.sels.get(selKey) ?? newAcc()
      addBet(selAcc, b)
      entry.sels.set(selKey, selAcc)
      marketMap.set(b.market, entry)
    }

    const markets: EfficiencyMarketRow[] = [...marketMap.entries()].map(([market, e]) => ({
      ...toRow(market, e.acc),
      selections: [...e.sels.entries()]
        .map(([sel, acc]) => toRow(sel, acc))
        .sort(byWinrate),
    }))
    markets.sort(byWinrate)

    const proven = markets.filter((m) => m.enough)
    sports.push({
      sport,
      rank: 0, // проставляется после сортировки ниже
      overall: toRow(sport, overallAcc),
      bestMarket: proven.length > 0 ? proven[0].label : null,
      worstMarket: proven.length > 1 ? proven[proven.length - 1].label : null,
      markets,
    })
  }

  // Рейтинг видов спорта: проходимость ↓, при равенстве — прибыль ↓
  sports.sort((a, b) => b.overall.winrate - a.overall.winrate || b.overall.profit - a.overall.profit)
  sports.forEach((s, i) => {
    s.rank = i + 1
  })

  // Ноги «Экспресса дня» по видам спорта. Составы — из ретроспективы:
  // замороженные ноги не выпадают, даже если позже стали «Ставкой дня».
  const legSeen = new Set<string>()
  const legAcc = new Map<string, Acc>()
  for (const day of expressDays) {
    for (const leg of day.legs) {
      if (legSeen.has(leg.id)) continue
      legSeen.add(leg.id)
      const acc = legAcc.get(leg.sport) ?? newAcc()
      addBet(acc, leg)
      legAcc.set(leg.sport, acc)
    }
  }
  const expressBySport = SPORT_KEYS.filter((s) => legAcc.has(s))
    .map((s) => ({ sport: s, row: toRow(s, legAcc.get(s)!) }))
    .sort((a, b) => b.row.winrate - a.row.winrate)

  return {
    population: pool.length,
    expressLegs: legSeen.size,
    expressDays: expressDays.length,
    sports,
    expressBySport,
  }
}
