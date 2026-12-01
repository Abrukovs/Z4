import { db } from '@/lib/db'
import { mskDayKey } from '@/lib/format'
import type { Bet, Tipster } from '@prisma/client'
import type { BetStatus } from '@/lib/types'

/** Прогноз с аналитиком — как его отдают findMany({ include: { tipster: true } }) */
export type BetWithTipster = Bet & { tipster: Tipster | null }

/** Ставка на комбинацию «Экспресс дня» (юниты) */
export const EXPRESS_STAKE = 10

/** Пауза формата «Экспресс дня» (решение владельца 21.11: «ЭД останавливаем
 *  и кладём на чердак, к призракам»). Дни с датой ≥ этой НЕ собираются,
 *  не замораживаются и не считаются ни в живой карточке, ни в ретроспективе,
 *  ни в дайджесте. История ДО этой даты сохраняется полностью — она видна
 *  в «Статистике» → «Итоги форматов» и в анализе «Что нам удаётся лучше». */
export const EXPRESS_PAUSED_SINCE = '2026-11-21'

/** Активен ли формат «Экспресс дня» для дня (YYYY-MM-DD)? */
export function expressDayActive(dateKey: string): boolean {
  return dateKey < EXPRESS_PAUSED_SINCE
}

export interface ExpressDay {
  /** День матчей, YYYY-MM-DD */
  date: string
  /** Итог дня: won / lost / void / pending (ещё в игре) */
  status: BetStatus
  /** Чистый итог дня в юнитах (null — день ещё в игре) */
  profit: number | null
  /** Произведение коэффициентов всех ног дня */
  totalOdds: number
  /** Ноги дня (полные прогнозы): клик по ноге открывает разбор */
  legs: BetWithTipster[]
}

export interface ExpressDaysTotals {
  won: number
  lost: number
  void: number
  pending: number
  profit: number
}

export interface ExpressDaysResult {
  /** Дни — от свежих к старым (ключ YYYY-MM-DD сортируется лексикографически) */
  days: ExpressDay[]
  totals: ExpressDaysTotals
}

function round2(v: number): number {
  return Math.round(v * 100) / 100
}

// Московские сутки (баг 25.10 «экспресс субботы не зашёл»): дни
// группируются по МСК-календарю — матчи 00:00–03:00 МСК принадлежат
// своему дню, а не прилипают к прошлому (Бостон 02:00 МСК уезжал из
// субботы в пятницу, теряя ноги субботнего экспресса).
//
// Ночная сессия НБА (конвенция 01.12 «будем считать ставки на НБА
// сегодняшние») ЗДЕСЬ сознательно НЕ учитывается: формат на паузе с
// 21.11, а заморозки прошлых дней (например, нога «Индиана Пэйсерс»
// 03:00 МСК в составе от 14.11) записаны по календарным суткам —
// пересборка группировки переписала бы опубликованную историю.
const dayKey = (d: Date) => mskDayKey(d)

/**
 * Ретроспектива «Экспресса дня»: топ-3 пика дня по уверенности (без ставки
 * дня), по EXPRESS_STAKE юнитов на комбинацию — ровно как живой /api/express
 * собирает текущую комбинацию. День:
 *  зашёл  — ни одна нога не проиграла (возврат выбрасывает ногу из кэфа);
 *  не зашёл — есть проигравшая нога; все ноги возвраты — возврат дня.
 * Дни с ещё не рассчитанными ногами считаются «в игре» и в итог не идут.
 *
 * frozen — замороженные составы (с 10.11): если у дня есть запись, его ноги
 * берутся из неё (в порядке фиксации), а не пересчитываются по формуле.
 * Устраняет расхождение «утренний состав ≠ итоговый» при равных
 * уверенности/времени ног (08.11: Трактор против Нефтехимика).
 *
 * Единая логика для /api/stats (полная история) и /api/express (последние
 * дни в карточке на главной) — вердикты всегда совпадают.
 */
export function computeExpressDays(
  bets: BetWithTipster[],
  frozen?: Map<string, string[]>,
): ExpressDaysResult {
  const byDay = new Map<string, BetWithTipster[]>()
  for (const b of bets) {
    if (b.isBetOfDay) continue
    const key = dayKey(b.matchDate)
    const list = byDay.get(key)
    if (list) list.push(b)
    else byDay.set(key, [b])
  }
  const dayEntries = [...byDay.entries()].sort((a, b) => b[0].localeCompare(a[0]))

  // Для замороженных дней: id → ставка по ПОЛНОМУ списку. Нога могла позже
  // стать «Ставкой дня» (вечерняя ротация) — из byDay она бы выпала и состав
  // «разморозился» бы сам. Заморозка священна: берём как зафиксировано утром.
  const byIdAll = frozen && frozen.size > 0 ? new Map(bets.map((b) => [b.id, b])) : null

  const days: ExpressDay[] = []
  const totals: ExpressDaysTotals = { won: 0, lost: 0, void: 0, pending: 0, profit: 0 }

  for (const [key, dayBets] of dayEntries) {
    // Пауза формата (21.11): дни от этой даты не считаются вовсе —
    // ни по заморозке, ни по формуле
    if (!expressDayActive(key)) continue
    // Замороженный состав: ноги дня в порядке фиксации. Ид ноги обязаны
    // принадлежать этому же дню (страховка от битых записей);
    // меньше двух разрешённых — считаем день по формуле.
    const frozenIds = frozen?.get(key)
    const frozenLegs =
      frozenIds && byIdAll
        ? frozenIds
            .map((id) => byIdAll.get(id))
            .filter((b): b is BetWithTipster => !!b && dayKey(b.matchDate) === key)
        : []
    const legs =
      frozenLegs.length >= 2
        ? frozenLegs
        : [...dayBets]
            .sort(
              (a, b) =>
                b.confidence - a.confidence || a.matchDate.getTime() - b.matchDate.getTime(),
            )
            .slice(0, 3)
    if (legs.length < 2) continue // экспресс собирается минимум из 2 ног
    const totalOdds = round2(legs.reduce((p, l) => p * l.odds, 1))
    if (legs.some((l) => l.status === 'pending')) {
      totals.pending++
      days.push({ date: key, status: 'pending', profit: null, totalOdds, legs })
      continue
    }
    if (legs.some((l) => l.status === 'lost')) {
      totals.lost++
      totals.profit -= EXPRESS_STAKE
      days.push({ date: key, status: 'lost', profit: -EXPRESS_STAKE, totalOdds, legs })
      continue
    }
    const effectiveOdds = legs
      .filter((l) => l.status === 'won')
      .reduce((p, l) => p * l.odds, 1)
    if (effectiveOdds > 1) {
      totals.won++
      const dayProfit = EXPRESS_STAKE * (effectiveOdds - 1)
      totals.profit += dayProfit
      days.push({ date: key, status: 'won', profit: round2(dayProfit), totalOdds, legs })
    } else {
      totals.void++
      days.push({ date: key, status: 'void', profit: 0, totalOdds, legs })
    }
  }

  return { days, totals }
}

/** Прошедшие (рассчитанные) дни экспресса — для карточки на главной */
export function finishedExpressDays(days: ExpressDay[], limit: number): ExpressDay[] {
  return days.filter((d) => d.status !== 'pending').slice(0, limit)
}

/** Замороженные составы экспрессов: dateKey → id ног в порядке показа.
 *  С 10.11 состав дня фиксируется утром и не пересобирается; дни без
 *  записи (включая всю историю до 10.11) считаются по формуле выше. */
export async function loadFrozenExpressDays(): Promise<Map<string, string[]>> {
  // Стабилизация истории (19.11): заморозки прошлых дней, потерянные при
  // ночном сбросе сервера, восстанавливаются ДО чтения — иначе составы
  // пересобираются по формуле и «дышат» от ретро-флагов СД.
  await backfillFrozenExpressDays()
  const rows = await db.expressDay.findMany()
  const map = new Map<string, string[]>()
  for (const row of rows) {
    try {
      const ids = JSON.parse(row.legIds) as unknown
      if (Array.isArray(ids) && ids.length >= 2 && ids.every((v) => typeof v === 'string')) {
        map.set(row.dateKey, ids as string[])
      }
    } catch {
      // Битая запись — пропускаем, день посчитается по формуле
    }
  }
  return map
}

let backfillDone = false

/**
 * Бэкфилл заморозок прошлых дней (инцидент 17–19.11 «история экспрессов
 * дышит»). Ночной сброс сервера стирает строки ExpressDay (вечный архив
 * их не хранил), а backfillBetOfDayFlags ретро-флагирует «Ставку дня»
 * прошедших дней — флаг выбрасывает ногу из формулы, и рассчитанный итог
 * дня менялся ПОСЛЕ публикации (17.11: won @3.43 → lost @4.37).
 *
 * Правило: для каждого прошедшего МСК-дня без записи фиксируется чистое
 * топ-3 по уверенности (тай-брейк — ранний матч), БЕЗ учёта isBetOfDay —
 * флаги меняются задним числом, уверенность нет. Именно так составлялись
 * утренние карточки (заморозка срабатывает до вечерней ротации СД), состав
 * совпадает с опубликованными дайджестами. Запись создаётся один раз и
 * дальше не пересчитывается; гонку параллельных запросов отклоняет
 * уникальный dateKey.
 */
export async function backfillFrozenExpressDays(): Promise<void> {
  if (backfillDone) return
  backfillDone = true
  try {
    const todayKey = mskDayKey(new Date())
    const [rows, bets] = await Promise.all([
      db.expressDay.findMany({ select: { dateKey: true } }),
      db.bet.findMany({
        where: { isRealMatch: true },
        select: { id: true, matchDate: true, confidence: true },
      }),
    ])
    const have = new Set(rows.map((r) => r.dateKey))
    const byDay = new Map<string, { id: string; matchDate: Date; confidence: number }[]>()
    for (const b of bets) {
      const key = mskDayKey(b.matchDate)
      if (key >= todayKey) continue // прошедшие дни только
      if (!expressDayActive(key)) continue // пауза формата (21.11): новых заморозок не создаём
      const list = byDay.get(key)
      if (list) list.push(b)
      else byDay.set(key, [b])
    }
    for (const [key, list] of byDay) {
      if (have.has(key) || list.length < 2) continue
      const legs = list
        .slice()
        .sort(
          (a, b) =>
            b.confidence - a.confidence || a.matchDate.getTime() - b.matchDate.getTime(),
        )
        .slice(0, 3)
      if (legs.length < 2) continue
      try {
        await db.expressDay.create({
          data: { dateKey: key, legIds: JSON.stringify(legs.map((l) => l.id)) },
        })
      } catch {
        // Параллельный запрос уже зафиксировал день — берём его запись
      }
    }
  } catch (e) {
    backfillDone = false // сбой — повторим на следующем вызове
    console.error('[express-history] backfill error:', e)
  }
}

/** Разбор JSON-массива id ног из ExpressDay.legIds (null — запись битая) */
export function parseFrozenLegIds(legIds: string): string[] | null {
  try {
    const ids = JSON.parse(legIds) as unknown
    if (Array.isArray(ids) && ids.length >= 2 && ids.every((v) => typeof v === 'string')) {
      return ids as string[]
    }
  } catch {
    // Битая запись
  }
  return null
}
