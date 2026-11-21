'use client'

import { motion } from 'framer-motion'
import {
  Crosshair,
  Dumbbell,
  Medal,
  TrendingDown,
  TrendingUp,
  Trophy,
  type LucideIcon,
} from 'lucide-react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { SPORT_COLORS, SPORT_LIST, sportLabel } from '@/lib/sports'
import type {
  EfficiencyMarketRow,
  EfficiencyReport,
  EfficiencyRow,
  EfficiencySportMarkets,
} from '@/lib/types'
import { fmtOdds, fmtUnits, plural } from '@/lib/format'
import { cn } from '@/lib/utils'

/* ------------------------------------------------------------------------
   Task 62 (20.11, просьба владельца): «что у нас получается лучше».
   Рейтинг видов спорта + лучшие рынки каждого спорта + ноги ЭД.
   Считается по «Экспрессу дня» + ленте (без «Ставки дня» и покарточной
   статистики экспертов). От фильтров не зависит — итог за всю историю.
------------------------------------------------------------------------- */

function roiColor(v: number): string {
  return v > 0 ? 'text-emerald-600' : v < 0 ? 'text-rose-600' : 'text-zinc-500'
}

function fmtRoi(v: number): string {
  return `${v > 0 ? '+' : ''}${v.toFixed(1)}%`
}

function fmtWr(row: EfficiencyRow): string {
  if (row.won + row.lost === 0) return '—'
  return `${row.winrate.toFixed(1)}%`
}

function wrColor(row: EfficiencyRow): string {
  if (!row.enough || row.won + row.lost === 0) return 'text-zinc-500'
  if (row.winrate >= 55) return 'text-emerald-600'
  if (row.winrate <= 45) return 'text-rose-600'
  return 'text-zinc-800'
}

function RankBadge({ rank }: { rank: number }) {
  if (rank === 1) {
    return (
      <span
        className="grid size-7 shrink-0 place-items-center rounded-full bg-emerald-600 text-white"
        aria-label="Первое место"
      >
        <Trophy className="size-4" aria-hidden />
      </span>
    )
  }
  return (
    <span
      className="grid size-7 shrink-0 place-items-center rounded-full bg-zinc-100 text-xs font-extrabold text-zinc-600 tabular-nums"
      aria-label={`Место ${rank}`}
    >
      {rank}
    </span>
  )
}

/** Иконки видов спорта — статическая карта уровня модуля (не создаётся
 *  при рендере — требование react-hooks/static-components). */
const SPORT_ICONS: Record<string, LucideIcon> = Object.fromEntries(
  SPORT_LIST.map((s) => [s.key, s.icon]),
)

function SportChip({ sport, size = 'md' }: { sport: string; size?: 'md' | 'sm' }) {
  const Icon = SPORT_ICONS[sport] ?? Dumbbell
  const color = SPORT_COLORS[sport] ?? '#52525b'
  return (
    <span
      className={cn(
        'grid shrink-0 place-items-center rounded-lg',
        size === 'md' ? 'size-9' : 'size-7',
      )}
      style={{ backgroundColor: `${color}1a`, color }}
      aria-hidden
    >
      <Icon className={size === 'md' ? 'size-5' : 'size-4'} />
    </span>
  )
}

/* --------------------- 1. Рейтинг видов спорта --------------------------- */

function SportRankingCard({ sports }: { sports: EfficiencySportMarkets[] }) {
  const lastRank = sports.length > 1 ? sports[sports.length - 1].rank : null
  return (
    <Card className="border-zinc-200 bg-white/70">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-semibold tracking-wide text-zinc-700 uppercase">
          Какой вид спорта поддаётся прогнозам
        </CardTitle>
        <p className="text-xs text-zinc-600">
          По проходимости расчётных прогнозов: «Экспресс дня» + лента, без «Ставки дня»
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-2 pt-2">
        {sports.map((s) => {
          const o = s.overall
          const isBest = s.rank === 1
          const isWorst = lastRank != null && s.rank === lastRank
          return (
            <div
              key={s.sport}
              className={cn(
                'flex items-center gap-3 rounded-xl border px-3 py-2.5 transition-colors',
                isBest
                  ? 'border-emerald-300 bg-emerald-50/70'
                  : 'border-zinc-200 bg-white hover:border-zinc-300',
              )}
            >
              <RankBadge rank={s.rank} />
              <SportChip sport={s.sport} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 truncate text-sm font-bold text-zinc-900">
                    {sportLabel(s.sport)}
                  </span>
                  <span className="ml-auto shrink-0 text-base font-extrabold text-zinc-900 tabular-nums sm:text-lg">
                    {fmtWr(o)}
                  </span>
                </div>
                <div
                  className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-zinc-100"
                  role="presentation"
                >
                  <div
                    className="h-full rounded-full"
                    style={{
                      width: `${Math.min(100, Math.max(2, o.winrate))}%`,
                      backgroundColor: SPORT_COLORS[s.sport] ?? '#10b981',
                    }}
                  />
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-zinc-500 tabular-nums">
                  {isBest && (
                    <span className="rounded-full bg-emerald-600/10 px-2 py-0.5 text-[10px] font-bold tracking-wide text-emerald-700 uppercase">
                      Лучший вид спорта
                    </span>
                  )}
                  {isWorst && (
                    <span className="rounded-full bg-rose-600/10 px-2 py-0.5 text-[10px] font-bold tracking-wide text-rose-600 uppercase">
                      Слабее всех
                    </span>
                  )}
                  <span>
                    {o.total}{' '}
                    {plural(o.total, ['расчётный', 'расчётных', 'расчётных'])}
                  </span>
                  <span>
                    ROI <span className={cn('font-bold', roiColor(o.roi))}>{fmtRoi(o.roi)}</span>
                  </span>
                  <span>
                    прибыль{' '}
                    <span className={cn('font-bold whitespace-nowrap', roiColor(o.profit))}>
                      {fmtUnits(o.profit)}&nbsp;юн.
                    </span>
                  </span>
                  <span>ср. кэф {fmtOdds(o.avgOdds)}</span>
                </div>
              </div>
            </div>
          )
        })}
      </CardContent>
    </Card>
  )
}

/* --------------------- 2. Рынки одного вида спорта ----------------------- */

/** Заголовок таблицы рынков: Рынок · Расч. · Проходимость · ROI · Прибыль · Кэф.
 *  На узких экранах «Прибыль» и «Кэф» скрыты (как и значения ниже). */
const GRID_COLS =
  'grid grid-cols-[minmax(0,1fr)_32px_58px_52px] sm:grid-cols-[minmax(0,1fr)_44px_52px_56px_64px_44px]'

function MarketHeaderRow() {
  return (
    <div
      className={cn(
        GRID_COLS,
        'items-center gap-x-2 px-2 pb-1 text-[10px] font-bold tracking-wider text-zinc-400 uppercase',
      )}
    >
      <span>Рынок</span>
      <span className="text-right whitespace-nowrap">Расч.</span>
      <span className="text-right whitespace-nowrap">Проход.</span>
      <span className="text-right whitespace-nowrap">ROI</span>
      <span className="hidden text-right whitespace-nowrap sm:block">Приб.</span>
      <span className="hidden text-right whitespace-nowrap sm:block">Кэф</span>
    </div>
  )
}

function MarketValueCells({ row, strong }: { row: EfficiencyRow; strong?: boolean }) {
  const num = cn('text-right tabular-nums text-[11px] sm:text-xs', strong ? 'text-zinc-800' : 'text-zinc-600')
  return (
    <>
      <span className={num}>{row.total}</span>
      <span className={cn(num, 'font-bold', wrColor(row))}>{fmtWr(row)}</span>
      <span className={cn(num, 'font-semibold', roiColor(row.roi))}>
        {row.total > 0 ? fmtRoi(row.roi) : '—'}
      </span>
      <span className={cn(num, 'hidden font-semibold sm:block', roiColor(row.profit))}>
        {row.total > 0 ? fmtUnits(row.profit) : '—'}
      </span>
      <span className={cn(num, 'hidden text-zinc-500 sm:block')}>
        {row.avgOdds > 0 ? fmtOdds(row.avgOdds) : '—'}
      </span>
    </>
  )
}

function SportMarketsCard({ block, delay }: { block: EfficiencySportMarkets; delay: number }) {
  const best =
    block.bestMarket != null
      ? block.markets.find((m) => m.label === block.bestMarket) ?? null
      : null
  const worst =
    block.worstMarket != null
      ? block.markets.find((m) => m.label === block.worstMarket) ?? null
      : null
  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, margin: '-40px' }}
      transition={{ duration: 0.35, delay }}
    >
      <Card className="flex h-full flex-col border-zinc-200 bg-white/70">
        <CardHeader className="pb-2">
          <div className="flex items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2 text-sm font-semibold tracking-wide text-zinc-700 uppercase">
              <SportChip sport={block.sport} size="sm" />
              {sportLabel(block.sport)}
            </CardTitle>
            <span className="inline-flex items-center gap-1 rounded-full bg-zinc-100 px-2 py-0.5 text-[10px] font-bold tracking-wide text-zinc-600 uppercase">
              <Medal className="size-3" aria-hidden />
              №{block.rank} по проходимости
            </span>
          </div>
          {best && (
            <p className="flex items-start gap-1.5 text-xs font-semibold text-emerald-700">
              <TrendingUp className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              Лучше всего: {best.label} — {fmtWr(best)} · ROI {fmtRoi(best.roi)}
            </p>
          )}
          {worst && worst.label !== best?.label && (
            <p className="flex items-start gap-1.5 text-xs font-semibold text-rose-600">
              <TrendingDown className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              Хуже всего: {worst.label} — {fmtWr(worst)} · ROI {fmtRoi(worst.roi)}
            </p>
          )}
        </CardHeader>
        <CardContent className="flex flex-1 flex-col gap-2 pt-2">
          <MarketHeaderRow />
          <div className="flex flex-col gap-1.5">
            {block.markets.map((m) => {
              const isBest = best != null && m.label === best.label
              const isWorst = worst != null && m.label === worst.label && !isBest
              return (
                <div
                  key={m.label}
                  className={cn(
                    'rounded-xl border p-2',
                    isBest
                      ? 'border-emerald-200 bg-emerald-50/60'
                      : isWorst
                        ? 'border-rose-200 bg-rose-50/50'
                        : 'border-zinc-100 bg-white',
                  )}
                >
                  <div className={cn(GRID_COLS, 'items-start gap-x-2')}>
                    <span className="flex min-w-0 flex-col items-start gap-1">
                      <span className="text-[13px] leading-snug font-bold break-words text-zinc-800">
                        {m.label}
                      </span>
                      {(isBest || isWorst) && (
                        <span
                          className={cn(
                            'rounded-full px-1.5 py-0.5 text-[9px] font-bold tracking-wide uppercase',
                            isBest
                              ? 'bg-emerald-600/10 text-emerald-700'
                              : 'bg-rose-600/10 text-rose-600',
                          )}
                        >
                          {isBest ? 'Лучший рынок' : 'Не идёт'}
                        </span>
                      )}
                    </span>
                    <MarketValueCells row={m} strong />
                  </div>
                  {m.selections.length > 0 && (
                    <div className="mt-1.5 flex flex-col gap-1 border-l-2 border-zinc-100 pl-2">
                      {m.selections.map((s) => (
                        <div key={s.label} className={cn(GRID_COLS, 'items-start gap-x-2')}>
                          <span className="flex min-w-0 flex-col gap-0.5 text-xs text-zinc-600">
                            <span className="leading-snug break-words">
                              <span aria-hidden className="text-zinc-300">
                                ↳{' '}
                              </span>
                              {s.label}
                            </span>
                            {!s.enough && (
                              <span
                                className="text-[10px] leading-none text-zinc-400"
                                title="Расчётных прогнозов меньше 15 — статистика может быть случайной"
                              >
                                малая выборка
                              </span>
                            )}
                          </span>
                          <MarketValueCells row={s} />
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </CardContent>
      </Card>
    </motion.div>
  )
}

/* ------------------- 3. Ноги «Экспресса дня» по спортам ------------------ */

function ExpressLegsCard({ report }: { report: EfficiencyReport }) {
  return (
    <Card className="border-zinc-200 bg-white/70">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-semibold tracking-wide text-zinc-700 uppercase">
          Ноги «Экспресса дня» по видам спорта
        </CardTitle>
        <p className="text-xs text-zinc-600">
          {report.expressLegs} {plural(report.expressLegs, ['нога', 'ноги', 'ног'])} в{' '}
          {report.expressDays} {plural(report.expressDays, ['составе', 'составах', 'составах'])} ·
          полный итог формата — в блоке «Экспресс дня» выше
        </p>
        <p className="text-[11px] leading-snug text-zinc-400">
          Формат «Экспресс дня» приостановлен с 21.11.2026 — карточка считается по истории до
          этой даты, новые составы не собираются
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-2 pt-2">
        {report.expressBySport.map(({ sport, row }) => {
          const isBest = row.winrate === Math.max(...report.expressBySport.map((r) => r.row.winrate))
          return (
            <div
              key={sport}
              className={cn(
                'flex items-center gap-3 rounded-xl border px-3 py-2.5',
                isBest ? 'border-emerald-300 bg-emerald-50/70' : 'border-zinc-200 bg-white',
              )}
            >
              <SportChip sport={sport} />
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="min-w-0 truncate text-sm font-bold text-zinc-900">
                    {sportLabel(sport)}
                  </span>
                  <span className="ml-auto shrink-0 text-base font-extrabold text-zinc-900 tabular-nums sm:text-lg">
                    {fmtWr(row)}
                  </span>
                </div>
                <p className="mt-0.5 text-[11px] text-zinc-500 tabular-nums">
                  <span className="whitespace-nowrap">
                    {row.total}&nbsp;{plural(row.total, ['нога', 'ноги', 'ног'])}
                  </span>{' '}
                  <span className="whitespace-nowrap">· {row.won}&nbsp;зашло</span>{' '}
                  <span className="whitespace-nowrap">· {row.lost}&nbsp;не&nbsp;зашло</span>
                  {row.void > 0 && (
                    <>
                      {' '}
                      <span className="whitespace-nowrap">· {row.void}&nbsp;возврат</span>
                    </>
                  )}
                </p>
              </div>
            </div>
          )
        })}
      </CardContent>
    </Card>
  )
}

/* ------------------------------ Секция ----------------------------------- */

export function EfficiencySection({ efficiency }: { efficiency?: EfficiencyReport | null }) {
  if (!efficiency || efficiency.sports.length === 0) return null
  return (
    <motion.section
      initial={{ opacity: 0, y: 16 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, margin: '-40px' }}
      transition={{ duration: 0.45 }}
      aria-labelledby="efficiency-title"
      data-testid="efficiency-section"
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <h3
            id="efficiency-title"
            className="flex items-center gap-2 text-lg font-extrabold tracking-tight text-zinc-900"
          >
            <Crosshair className="size-5 shrink-0 text-emerald-600" aria-hidden />
            Что нам удаётся лучше
          </h3>
          <p className="max-w-3xl text-xs leading-relaxed text-zinc-500">
            Аналитика по {efficiency.population}{' '}
            {plural(efficiency.population, ['прогнозу', 'прогнозам', 'прогнозам'])}: «Экспресс
            дня» + лента, без «Ставки дня» (её итог — выше, статистика экспертов — в их карточках
            на главной). Проходимость — доля зашедших среди расчётных, возвраты не мешают.
            Выводы о рынке — только при выборке от 15 расчётных.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <SportRankingCard sports={efficiency.sports} />
          <ExpressLegsCard report={efficiency} />
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {efficiency.sports.map((s, i) => (
            <SportMarketsCard key={s.sport} block={s} delay={0.05 * i} />
          ))}
        </div>
      </div>
    </motion.section>
  )
}
