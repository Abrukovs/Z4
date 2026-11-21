import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { logErrorBg } from '@/lib/error-log'
import { mskDayKey, mskStartOfDay } from '@/lib/format'
import { ensureFreshData, maintenanceTick } from '@/lib/seed'
import { collectLiveInfo } from '@/lib/real-bets'
import {
  computeExpressDays,
  expressDayActive,
  finishedExpressDays,
  loadFrozenExpressDays,
} from '@/lib/express-history'

export const dynamic = 'force-dynamic'

const round2 = (v: number) => Math.round(v * 100) / 100

// Московские сутки (баг 25.10): было UTC-полночь — матчи 00:00–03:00 МСК
// прилипали к прошлому дню. Подробности — в mskStartOfDay (@/lib/format).
function startOfDay(d: Date): Date {
  return mskStartOfDay(d)
}

/** Час по МСК (UTC+3, без перехода) — заморозка состава не раньше 8 утра */
function mskHour(d: Date): number {
  return (d.getUTCHours() + 3) % 24
}

/**
 * «Экспресс дня» — виртуальная комбинация топ-пиков ленты.
 *
 * С 10.11 состав ЗАМОРАЖИВАЕТСЯ утром (не раньше 08:00 МСК, когда день уже
 * собран из 3 сегодняшних ног) и дальше не пересобирается: что показали
 * утром в карточке и рассылке — то и считается в истории. До заморозки
 * (ночь/раннее утро) живёт прежняя динамика: топ-3 по уверенности из ещё
 * не начавшихся real-прогнозов, сегодня в приоритете, довыполнение из завтра.
 *
 * ПАУЗА ФОРМАТА (21.11, решение владельца «на чердак, к призракам»):
 * с даты EXPRESS_PAUSED_SINCE новые композиции не собираются и не
 * замораживаются, роут всегда отдаёт express: null. История ДО даты
 * паузы сохраняется (computeExpressDays её фильтрует сам) — карточку с
 * главной убрали, итоги формата живут в «Статистике».
 *
 * Дополнительно возвращает history — прошедшие (рассчитанные) дни экспресса
 * с ногами и их исходами: составы замороженных дней берутся из записей,
 * старые дни (до 10.11) считаются по формуле (единая логика с /api/stats).
 */
export async function GET() {
  try {
    await ensureFreshData()
    await maintenanceTick()

    const now = new Date()
    const start = startOfDay(now)
    const endOfToday = new Date(start.getTime() + 24 * 60 * 60 * 1000)
    const end = new Date(start.getTime() + 48 * 60 * 60 * 1000)
    const todayKey = mskDayKey(now)

    const frozenMap = await loadFrozenExpressDays()
    const frozenToday = frozenMap.get(todayKey) ?? null

    // Пауза формата (21.11): с этой даты композиция не собирается и не
    // замораживается — всегда отдаём null (история ниже остаётся)
    const paused = !expressDayActive(todayKey)

    let legs: Awaited<ReturnType<typeof loadLegs>> = []
    let isFrozen = false

    if (paused) {
      // формат на паузе — живую карточку не собираем
    } else if (frozenToday) {
      // Замороженный утром состав: показываем как есть, включая рассчитанные
      // ноги (у них в DTO появятся status и resultNote со счётом)
      legs = await loadLegs(frozenToday)
      isFrozen = legs.length >= 2
    }

    if (!paused && !isFrozen) {
      // Кандидаты: pending real-прогнозы ленты (без ставки дня — она в hero).
      // При паузе формата (21.11) этот блок не выполняется — живой состав
      // не собирается и не замораживается
      const candidates = await db.bet.findMany({
        where: {
          isRealMatch: true,
          status: 'pending',
          isBetOfDay: false,
          matchDate: { gte: start, lt: end },
        },
        include: { tipster: true },
        // Тай-брейк при равной уверенности — более ранний матч (единый
        // порядок ног с ретроспективой computeExpressDays и дайджестом)
        orderBy: [{ confidence: 'desc' }, { matchDate: 'asc' }],
      })

      const today = candidates.filter((b) => b.matchDate < endOfToday)
      const tomorrow = candidates.filter((b) => b.matchDate >= endOfToday)

      // Сначала лучшие по уверенности из «сегодня», затем довыбор из «завтра»
      legs = [...today, ...tomorrow].slice(0, 3)

      // Заморозка: утро дня (≥ 08:00 МСК — генерация суток уже разогнана
      // утренним дайджестом/посетителями) и полный состав из 3 сегодняшних
      // ног. Запись создаём один раз; гонку параллельных запросов терпим —
      // уникальный dateKey отклонит дубль, состав у гонщиков одинаков.
      if (!frozenToday && legs.length >= 3 && mskHour(now) >= 8 && today.length >= 3) {
        const legIds = JSON.stringify(
          legs.filter((b) => b.matchDate < endOfToday).map((b) => b.id),
        )
        try {
          await db.expressDay.create({ data: { dateKey: todayKey, legIds } })
        } catch {
          // Параллельный запрос уже зафиксировал состав — работаем дальше
        }
      }
    }

    // Прошедшие дни экспресса (без «в игре») — новее сверху, последние 6 дней.
    // Замороженные дни — из записей, исторические (до 10.11) — по формуле.
    const allBets = await db.bet.findMany({
      where: { isRealMatch: true },
      include: { tipster: true },
      orderBy: [{ matchDate: 'desc' }, { createdAt: 'desc' }],
    })
    const history = finishedExpressDays(computeExpressDays(allBets, frozenMap).days, 6)

    if (legs.length < 2) {
      // Текущей комбинации нет (например, ночью) — но прошедшие экспрессы
      // остаются в карточке: история не должна исчезать вместе с ногами.
      return NextResponse.json({ express: null, history })
    }

    const totalOdds = round2(legs.reduce((p, b) => p * b.odds, 1))
    const avgConfidence = Math.round(legs.reduce((s, b) => s + b.confidence, 0) / legs.length)
    const stakeUnits = 10
    const payoutUnits = round2(stakeUnits * totalOdds)

    // Матч мог начаться между запросами — покажем live-фазу на ноге
    const liveMap = collectLiveInfo(legs)

    return NextResponse.json({
      express: {
        legs: legs.map((b) => ({
          id: b.id,
          sport: b.sport,
          league: b.league,
          homeTeam: b.homeTeam,
          awayTeam: b.awayTeam,
          matchDate: b.matchDate.toISOString(),
          selection: b.selection,
          odds: b.odds,
          confidence: b.confidence,
          liveInfo: liveMap[b.id] ?? null,
          // Рассчитанная нога замороженного экспресса: итог и счёт матча
          status: isFrozen ? b.status : undefined,
          resultNote: isFrozen ? b.resultNote : undefined,
        })),
        totalOdds,
        avgConfidence,
        stakeUnits,
        payoutUnits,
        // Состав зафиксирован утром (10.11): рассчитанные ноги остаются в карточке
        frozen: isFrozen,
      },
      history,
    })
  } catch (error) {
    console.error('GET /api/express error:', error)
    logErrorBg('api', 'Не удалось собрать «Экспресс дня»', error)
    return NextResponse.json({ error: 'Не удалось собрать экспресс дня' }, { status: 500 })
  }
}

/** Ноги по id — в порядке замороженного состава (могли уже рассчитаться) */
async function loadLegs(ids: string[]) {
  const found = await db.bet.findMany({ where: { id: { in: ids } }, include: { tipster: true } })
  const byId = new Map(found.map((b) => [b.id, b]))
  return ids.map((id) => byId.get(id)).filter((b): b is (typeof found)[number] => !!b)
}
