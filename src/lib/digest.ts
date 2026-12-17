import { db } from '@/lib/db'
import { logErrorBg } from '@/lib/error-log'
import { betOutcome, mskSportDayKey, scoreOf } from '@/lib/format'
import { EXPRESS_STAKE, expressDayActive, parseFrozenLegIds } from '@/lib/express-history'
import { parseStarLogic } from '@/lib/star-logic'
import { resolveRealBets } from '@/lib/real-bets'
import { restoreHistoryFromArchive, syncBetArchive } from '@/lib/bet-history'
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { request as httpsRequest } from 'node:https'
import type { Bet, DigestSettings } from '@prisma/client'

/**
 * Рассылка в Telegram (Task 40–50).
 *
 * ОДНО сообщение в сутки — УТРОМ (sendHour, 9:00 МСК по умолчанию),
 * по просьбе владельца «разбор нужен только 1 — утром, а вечером
 * не надо, многовато» (Task 50). Сообщение объединяет:
 *   • сводку дня — «N зашло · M мимо · …» одной строкой;
 *   • ПОЛНЫЙ разбор зашедших накануне главных ставок (Task 46→49):
 *     «Ставка дня» со счётом и всей аргументацией, зашедшие исходы
 *     «Экспресса дня» с полным разбором каждой ноги, зашедший прогноз
 *     эксперта целиком, «Ещё зашло» — прочие выигрыши дня одной строкой.
 * Лимит Telegram 4096 решается разбивкой на части
 * (splitHtmlForTelegram), а не обрезкой текста. Проигравшие и прочая
 * лента НЕ разбираются.
 *
 * Отправка: 1) cron по расписанию — POST /api/digest/send
 * (kind 'morning'); 2) вручную кнопкой; 3) при открытии сайта после
 * наступления часа отправки (дедупы по журналу DigestLog). Подключение
 * бота: /start — мини-сервис telegram-bot отвечает мгновенно и подключает
 * чат через POST /api/digest/telegram-ingest.
 */

const MSK_OFFSET_MS = 3 * 60 * 60 * 1000

const MONTHS_RU = [
  'января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
  'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря',
] as const

export const DIGEST_SETTINGS_ID = 'main'

/** Минимально правдоподобный формат токена BotFather: «123456:AA…» */
const BOT_TOKEN_RE = /^[0-9]{5,}:[A-Za-z0-9_-]{20,}$/

/** Идентификатор чата Telegram: число (личный чат >0, группа/канал <0) */
const CHAT_ID_RE = /^-?[0-9]{3,}$/

/* ------------------------------ Типы ------------------------------ */

export interface DigestPick {
  id: string
  sport: string
  league: string
  homeTeam: string
  awayTeam: string
  matchDate: string // ISO
  selection: string
  odds: number
  stake: number
  status: 'pending' | 'won' | 'lost' | 'void'
  /** Счёт из resultNote («2:1», «6-1 6-1») — для компактной строки */
  score: string | null
  resultNote: string | null
  /** Итог в юнитах: +2.55 / −2.00 / 0 */
  profit: number
  tipsterName: string | null
  /** Уверенность прогноза, % — «почему ставка дня / нога экспресса» */
  confidence: number
  /** Разбор ДО матча (Bet.analysis) — выжимка для сообщения */
  analysis: string | null
  /** Тезис «звезды» из starLogic — «почему Мария так решила» */
  thesis: string | null
  /** Метка типа пика: «СД» | «экспресс» (null — обычный пик ленты).
   *  Просьба владельца 12.11: «когда будем разбирать вчерашние пики,
   *  помечайте СД, Эксперт и экспресс» — теперь и в блоке «Мимо и возвраты»
   *  каждая строка несёт свою метку. */
  typeTag: 'СД' | 'экспресс' | null
}

/** «Экспресс дня» вчерашнего дня (топ-3 по уверенности, без ставки дня) */
export interface DigestExpress {
  status: 'pending' | 'won' | 'lost' | 'void'
  /** Итог экспресса в юнитах (null — ещё в игре) */
  profit: number | null
  /** Произведение кэфов всех ног */
  totalOdds: number
  /** Кэф по сыгравшим/невыбывшим ногам (выплата = 10 × effectiveOdds) */
  effectiveOdds: number
  /** Уверенность ног, % — для строки «почему эти матчи» */
  confidences: number[]
  legs: DigestPick[]
}

export interface DigestSummary {
  dateKey: string // YYYY-MM-DD (МСК разбора)
  dateLabel: string // «4 октября»
  total: number
  won: number
  lost: number
  void: number
  pending: number
  /** Прибыль дня по рассчитанным (юниты) */
  profit: number
  /** «Бумажный учёт» (отдых рынков с 15.12): пики отдыхающих сегментов
   *  рассчитываются в БД, но в сводку дня и разбор не входят — их итоги
   *  сверяет понедельничный выпуск «Итогов недели». 0 = день без отдыха. */
  paperTotal?: number
  paperWon?: number
  paperLost?: number
  paperVoid?: number
  paperPending?: number
  paperProfit?: number
}

export interface DigestData {
  dateKey: string
  dateLabel: string
  betOfDay: DigestPick[]
  /** «Экспресс дня» за разобранный день (null — не собрался, <2 ног) */
  express: DigestExpress | null
  /** Прогноз по теннису (бывший блок «звезды»); в сообщении — без имени */
  star: { tipsterName: string; tipsterRole: string; sport: string; picks: DigestPick[] } | null
  /** Зашедшие прогнозы ВСЕХ экспертов (вкл. звезду), не СД и не ноги экспресса —
   *  детальный блок «успешные прогнозы экспертов» (просьба владельца 24.10) */
  expertWins: DigestPick[]
  /** Прочие ЗАШЕДШИЕ прогнозы дня (лента: не СД/экспресс/эксперт) —
   *  строка «Ещё зашло: …» в кратком сообщении (Task 44) */
  otherWins: DigestPick[]
  /** Рассчитанные НЕзашедшие (мимо + возвраты) — краткий блок честной
   *  картины дня в конце сообщения (просьба «разбор поподробнее», 24.10) */
  misses: DigestPick[]
  summary: DigestSummary
  /** Готовое сообщение для Telegram (HTML) — единый утренний разбор */
  telegramHtml: string
}

export interface PublicDigestSettings {
  telegramEnabled: boolean
  hasToken: boolean
  tokenPreview: string | null
  telegramChatId: string | null
  telegramChatTitle: string | null
  sendHour: number
}

export interface TelegramChatOption {
  id: string
  title: string
  type: string
}

/* --------------------------- Дата (МСК) --------------------------- */

/** Московское «сегодня» со сдвигом: offsetDays=1 → вчерашний день разбора.
 *  Границы — РОВНО полночь МСК (баг 25.10: раньше окно было [00:00 UTC …),
 *  т.е. 03:00–03:00 МСК — матчи 00:00–03:00 МСК прилипали к прошлому дню:
 *  Бостон 02:00 МСК попадал в «разбор за пятницу», итоги субботы
 *  уезжали в пятничное сообщение). */
function mskDayWindow(offsetDays: number): { startUtc: Date; endUtc: Date; dateKey: string } {
  const mskNowMs = Date.now() + MSK_OFFSET_MS - offsetDays * 24 * 60 * 60 * 1000
  const mskMidnightMs = Math.floor(mskNowMs / 86400e3) * 86400e3
  const startUtc = new Date(mskMidnightMs - MSK_OFFSET_MS)
  const endUtc = new Date(mskMidnightMs + 24 * 60 * 60 * 1000 - MSK_OFFSET_MS)
  const dateKey = mskDateKeyOf(startUtc)
  return { startUtc, endUtc, dateKey }
}

/** Ключ «YYYY-MM-DD» из UTC-миллисекунд московского времени */
function mskDateKeyOf(mskStartUtc: Date): string {
  const msk = new Date(mskStartUtc.getTime() + MSK_OFFSET_MS)
  return `${msk.getUTCFullYear()}-${String(msk.getUTCMonth() + 1).padStart(2, '0')}-${String(msk.getUTCDate()).padStart(2, '0')}`
}

/** «4 октября» по ключу даты */
export function mskDateLabelOf(dateKey: string): string {
  const [y, m, d] = dateKey.split('-').map(Number)
  if (!y || !m || !d) return dateKey
  return `${d} ${MONTHS_RU[m - 1]}`
}

/** Текущий час по МСК (для «пора отправлять?») */
export function moscowHourNow(): number {
  return (new Date().getUTCHours() + 3) % 24
}

/* --------------------------- Сбор данных -------------------------- */

function toPick(b: Bet & { tipster: { name: string } | null }): DigestPick {
  const status = (['won', 'lost', 'void', 'pending'].includes(b.status)
    ? b.status
    : 'pending') as DigestPick['status']
  return {
    id: b.id,
    sport: b.sport,
    league: b.league,
    homeTeam: b.homeTeam,
    awayTeam: b.awayTeam,
    matchDate: b.matchDate.toISOString(),
    selection: b.selection,
    odds: b.odds,
    stake: b.stake,
    status,
    score: scoreOf(b.resultNote),
    resultNote: b.resultNote,
    profit: betOutcome(status, b.stake, b.odds),
    tipsterName: b.tipster?.name ?? null,
    confidence: b.confidence,
    analysis: b.analysis?.trim() || null,
    thesis: parseStarLogic(b.starLogic)?.thesis ?? null,
    typeTag: null,
  }
}

/** Топ-эксперт сайта: единственный теннисный аналитик («звезда», Мария) */
async function getStarTipster() {
  const bySport = await db.tipster.findFirst({ where: { sport: 'tennis' } })
  if (bySport) return bySport
  return db.tipster.findFirst({ where: { name: { contains: 'Волкова' } } })
}

/**
 * «Экспресс дня» за разобранный день — по формуле живой карточки
 * /api/express и ретроспективы /api/stats (computeExpressDays):
 * топ-3 прогноза дня по уверенности БЕЗ «Ставки дня», 10 юн. на комбинацию.
 * С 10.11 приоритет — ЗАМОРОЖЕННЫЙ состав (фиксируется утром дня матчей):
 * в разборе фигурируют те же ноги, что показывались в карточке и рассылке.
 * Зашёл — ни одна нога не проиграла (возврат выбрасывает ногу из кэфа);
 * не зашёл — есть проигравшая нога; все возвраты — возврат дня.
 */
function buildExpressOfDay(
  dayBets: (Bet & { tipster: { name: string } | null })[],
  frozenIds: string[] | null = null,
): DigestExpress | null {
  const formulaLegs = dayBets
    .filter((b) => !b.isBetOfDay)
    .sort((a, b) => b.confidence - a.confidence || a.matchDate.getTime() - b.matchDate.getTime())
    .slice(0, 3)
  const frozenLegs = frozenIds
    ? frozenIds
        .map((id) => dayBets.find((b) => b.id === id))
        .filter((b): b is Bet & { tipster: { name: string } | null } => !!b)
    : []
  // Заморозка священна (даже если нога позже стала «Ставкой дня»);
  // битая запись (меньше двух ног) — считаем день по формуле
  const legs = frozenLegs.length >= 2 ? frozenLegs : formulaLegs
  if (legs.length < 2) return null // экспресс собирается минимум из 2 ног

  const picks = legs.map(toPick)
  const round2 = (v: number) => Math.round(v * 100) / 100
  const totalOdds = round2(legs.reduce((p, l) => p * l.odds, 1))

  if (picks.some((p) => p.status === 'pending')) {
    return {
      status: 'pending',
      profit: null,
      totalOdds,
      effectiveOdds: totalOdds,
      confidences: picks.map((p) => p.confidence),
      legs: picks,
    }
  }
  if (picks.some((p) => p.status === 'lost')) {
    return {
      status: 'lost',
      profit: -EXPRESS_STAKE,
      totalOdds,
      effectiveOdds: totalOdds,
      confidences: picks.map((p) => p.confidence),
      legs: picks,
    }
  }
  // Возвратные ноги выбывают из кэфа: эффективный кэф — по выигравшим
  const effectiveOdds = round2(
    picks.filter((p) => p.status === 'won').reduce((p, l) => p * l.odds, 1),
  )
  if (effectiveOdds > 1) {
    return {
      status: 'won',
      profit: round2(EXPRESS_STAKE * (effectiveOdds - 1)),
      totalOdds,
      effectiveOdds,
      confidences: picks.map((p) => p.confidence),
      legs: picks,
    }
  }
  return {
    status: 'void',
    profit: 0,
    totalOdds,
    effectiveOdds,
    confidences: picks.map((p) => p.confidence),
    legs: picks,
  }
}

/* «Отдых рынков» (решение владельца 14.12, действует с 15.12): футбольное
 * ОЗ, хоккейные тоталы и хоккейное ОЗ — в отпуске; Морозов (хоккей) в
 * отпуске целиком — на возврате будет с новой фамилией. Пики отдыхающих
 * сегментов продолжают рассчитываться в БД («бумажный учёт»), но в сводку
 * дня и разбор не входят; их сверяет понедельничный выпуск «Итогов недели».
 * Дни до 15.12 разбираются по старым правилам — без фильтра. */
const MARKET_REST_SINCE = '2026-12-15'

function isRestingBet(b: Bet & { tipster: { name: string } | null }): boolean {
  // Морозов в отпуске → весь хоккей (П1/тоталы/ОЗ/форы) считается бумажно
  if (b.sport === 'hockey') return true
  // Футбольное «обе забьют» — отдых рынка (−64.1 ед. за 30 дней на 14.12)
  if (b.sport === 'football' && /обе забьют/i.test(`${b.market} ${b.selection}`)) return true
  // Страховка: пики Морозова вне хоккея (если появятся) — тоже бумажно
  if (b.tipster && /Морозов/.test(b.tipster.name)) return true
  return false
}

/** Сборка утреннего разбора за день (по умолчанию — вчера по МСК) */
export async function buildDigest(offsetDays = 1): Promise<DigestData> {
  const { startUtc, endUtc, dateKey } = mskDayWindow(offsetDays)

  // Игровой день ДЛИННЕЕ календарных суток: ночная сессия НБА (старт
  // до полудня МСК СЛЕДУЮЩИХ суток) — часть разбираемого дня, конвенция
  // «будем считать ставки на НБА сегодняшние» (владелец, 01.12). Берём
  // календарное окно + 12 часов и оставляем только ставки игрового дня
  // (mskSportDayKey): ночная НБА начала своих суток при этом уходит
  // в разбор предыдущего дня, где ей и место.
  const nextNoonUtc = new Date(endUtc.getTime() + 12 * 60 * 60 * 1000)
  const dayBets = (
    await db.bet.findMany({
      where: { isRealMatch: true, matchDate: { gte: startUtc, lt: nextNoonUtc } },
      include: { tipster: { select: { name: true } } },
      orderBy: { matchDate: 'asc' },
    })
  ).filter((b) => mskSportDayKey(b.matchDate, b.sport, b.league) === dateKey)

  // «Отдых рынков» с 15.12: отдыхающие сегменты уходят в «бумажный учёт» —
  // сводка дня и разбор собираются только по активной части карточки
  const restingOn = dateKey >= MARKET_REST_SINCE
  const restingBets = restingOn ? dayBets.filter(isRestingBet) : []
  const cardBets = restingOn ? dayBets.filter((b) => !isRestingBet(b)) : dayBets

  const star = await getStarTipster()

  // Замороженный состав экспресса (10.11): в разборе — те же ноги, что были
  // в карточке и утренней рассылке; старые дни — по формуле
  const frozenRow = await db.expressDay.findUnique({ where: { dateKey } })
  const frozenIds = frozenRow ? parseFrozenLegIds(frozenRow.legIds) : null

  const betOfDay = cardBets.filter((b) => b.isBetOfDay).map(toPick)
  // Пауза «Экспресса дня» (21.11): дни от EXPRESS_PAUSED_SINCE в разборе
  // не содержат блок экспресса — формат «на чердаке», история до даты паузы
  // продолжала разбираться, пока её дни не закончились
  const express = expressDayActive(dateKey) ? buildExpressOfDay(cardBets, frozenIds) : null
  // Дедупликация: прогноз «звезды», ставший «Ставкой дня», уже показан в
  // блоке BOD — не дублируем его в секции топ-эксперта.
  const bodIds = new Set(betOfDay.map((p) => p.id))
  const legIds = new Set((express?.legs ?? []).map((l) => l.id))
  const starPicks = star
    ? cardBets
        .filter((b) => b.tipsterId === star.id && !bodIds.has(b.id))
        .map(toPick)
    : []

  // Успешные прогнозы ВСЕХ экспертов (включая звезду): не «Ставка дня»
  // и не нога экспресса — детальный блок сообщения (24.10, просьба
  // «не забывайте присылать также успешные прогнозы от экспертов»)
  const expertWins = cardBets
    .filter((b) => b.tipsterId && b.status === 'won' && !bodIds.has(b.id) && !legIds.has(b.id))
    .map(toPick)

  // Прочие зашедшие исходы дня (лента БЕЗ эксперта): не СД, не нога
  // экспресса, не прогноз эксперта — попадают в строку «Ещё зашло: …»
  const otherWins = cardBets
    .filter(
      (b) => b.status === 'won' && !b.tipsterId && !bodIds.has(b.id) && !legIds.has(b.id),
    )
    .map(toPick)

  // Рассчитанные, но не зашедшие (мимо + возвраты) — краткий блок
  // честной картины дня («разбор поподробнее вчерашних»). Каждой строке —
  // метку типа: [СД] / [экспресс] (просьба 12.11), имя эксперта уже в строке
  const misses = cardBets
    .filter((b) => b.status === 'lost' || b.status === 'void')
    .map((b) => {
      const p = toPick(b)
      p.typeTag = b.isBetOfDay ? 'СД' : legIds.has(b.id) ? 'экспресс' : null
      return p
    })

  const settled = cardBets.filter((b) => b.status !== 'pending')
  const paperSettled = restingBets.filter((b) => b.status !== 'pending')
  const summary: DigestSummary = {
    dateKey,
    dateLabel: mskDateLabelOf(dateKey),
    total: cardBets.length,
    won: cardBets.filter((b) => b.status === 'won').length,
    lost: cardBets.filter((b) => b.status === 'lost').length,
    void: cardBets.filter((b) => b.status === 'void').length,
    pending: cardBets.filter((b) => b.status === 'pending').length,
    profit: settled.reduce((acc, b) => acc + betOutcome(b.status, b.stake, b.odds), 0),
    // «Бумажный учёт» отдыхающих сегментов: в сводку дня не входит
    paperTotal: restingBets.length,
    paperWon: restingBets.filter((b) => b.status === 'won').length,
    paperLost: restingBets.filter((b) => b.status === 'lost').length,
    paperVoid: restingBets.filter((b) => b.status === 'void').length,
    paperPending: restingBets.filter((b) => b.status === 'pending').length,
    paperProfit: paperSettled.reduce((acc, b) => acc + betOutcome(b.status, b.stake, b.odds), 0),
  }

  const digest: DigestData = {
    dateKey,
    dateLabel: summary.dateLabel,
    betOfDay,
    express,
    star: star
      ? { tipsterName: star.name, tipsterRole: star.role, sport: star.sport, picks: starPicks }
      : null,
    expertWins,
    otherWins,
    misses,
    summary,
    telegramHtml: '',
  }
  digest.telegramHtml = buildTelegramHtml(digest)
  return digest
}

/* ----------------------- Сообщение Telegram ----------------------- */

/** Экранирование HTML для parse_mode=HTML */
function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Короткая запись выбора: «П2 — победа гостей» → «П2», «ТБ 5.5 — …» → «ТБ 5.5» */
function shortSelection(selection: string): string {
  const short = selection.split('—')[0].trim()
  // Сет-рынки тенниса (Task 61): короткая форма «ТБ 2.5»/«Ф1 -1.5» без
  // контекста вводит в заблуждение (можно принять за голы/геймы) — уточняем
  if (/сет/i.test(selection) && !/сет/i.test(short)) {
    return /^ф/i.test(short) ? `${short} по сетам` : `${short} сетов`
  }
  return short
}

/** «+9.75 юн.» — выплата зашедшей ставки в юнитах */
function fmtProfit(v: number): string {
  const sign = v > 0 ? '+' : v < 0 ? '−' : ''
  return `${sign}${Math.abs(v).toFixed(2)} юн.`
}

/** Эмодзи вида спорта для блока эксперта */
const SPORT_EMOJI: Record<string, string> = {
  tennis: '🎾',
  football: '⚽',
  hockey: '🏒',
  basketball: '🏀',
}

/**
 * ЕДИНОЕ утреннее сообщение (Task 50): итог вчерашнего дня + ПОЛНЫЙ разбор
 * зашедших. Разбираются ТОЛЬКО зашедшие ставки из главных блоков —
 * «Ставка дня» со счётом и всей аргументацией (без обрезки), зашедшие
 * исходы «Экспресса дня» с полным разбором каждой ноги (если экспресс
 * зашёл целиком — итоговый кэф и выплата), зашедший прогноз эксперта
 * целиком, «Ещё зашло» — прочие выигрыши дня одной строкой. Сводка дня
 * — в начале, подпись с часом отправки — в конце. Сообщение может
 * превышать лимит Telegram 4096 — режем на части в splitHtmlForTelegram()
 * и отправляем последовательно.
 */
export function buildTelegramHtml(d: DigestData, sendHour = 9): string {
  const parts: string[] = [`🌅 <b>Разбор за ${esc(d.dateLabel)}</b>`, '']

  // Сводка дня — одной строкой сразу под заголовком
  const s = d.summary
  if (s.total > 0) {
    const pieces = [
      `${s.won} зашло`,
      s.lost > 0 ? `${s.lost} мимо` : null,
      s.void > 0 ? `${s.void} возврат` : null,
      s.pending > 0 ? `${s.pending} ждёт расчёта` : null,
    ].filter(Boolean)
    parts.push(`📊 <b>За день: ${pieces.join(' · ')}</b>`)
    parts.push('')
  }

  // «Отдых рынков» (с 15.12) — одна строка без ежедневных объяснений:
  // бумажный учёт отдыхающих сегментов, итог приносит понедельничный выпуск
  if (s.paperTotal && s.paperTotal > 0) {
    const paperPieces = [
      s.paperWon ? `${s.paperWon} зашло` : null,
      s.paperLost ? `${s.paperLost} мимо` : null,
      s.paperVoid ? `${s.paperVoid} возврат` : null,
      s.paperPending ? `${s.paperPending} ждёт` : null,
    ].filter(Boolean)
    parts.push(
      `🛋 Отдых рынков, бумажный учёт: ${paperPieces.join(' · ') || 'в игре'} — итог в «Итогах недели» (пн)`,
    )
    parts.push('')
  }

  // ⭐ Ставка дня — блок только если зашла (правило «разбираем зашедшее»)
  for (const p of d.betOfDay.filter((x) => x.status === 'won')) {
    const score = p.score ? ` · ${esc(p.score)}` : ''
    parts.push('<b>⭐ Ставка дня — зашла ✅</b>')
    parts.push(`${esc(p.homeTeam)} — ${esc(p.awayTeam)} · ${esc(p.league)}`)
    parts.push(`${esc(p.selection)} @${p.odds.toFixed(2)} · ${fmtProfit(p.profit)}${score}`)
    const why = (p.thesis ?? p.analysis ?? '').trim()
    if (why) parts.push(`📖 Полный разбор: ${esc(fullText(why))}`)
    parts.push('')
  }

  // 🧩 Экспресс дня — только зашедшие исходы («исходы из экспресса»)
  if (d.express) {
    const wonLegs = d.express.legs.filter((l) => l.status === 'won')
    if (d.express.status === 'won') {
      parts.push(
        `<b>🧩 Экспресс дня — зашёл целиком ✅</b> · кэф ${d.express.effectiveOdds.toFixed(2)} · ${fmtProfit(d.express.profit ?? 0)}`,
      )
    } else if (wonLegs.length > 0) {
      const pendingNote = d.express.status === 'pending' ? ' (остальные ждут расчёта)' : ''
      parts.push(
        `<b>🧩 Экспресс дня · зашло ${wonLegs.length} из ${d.express.legs.length}${pendingNote}</b>`,
      )
    } else if (d.express.status === 'lost' || d.express.status === 'void') {
      // Экспресс не зашёл целиком (или возврат) — строка итога, чтобы блок
      // «экспресс» не пропадал из разбора; ноги — ниже в «Мимо и возвраты»
      // с меткой [экспресс] (просьба 12.11 «помечайте СД, Эксперт и экспресс»)
      const tag = d.express.status === 'void' ? 'возврат' : 'не зашёл ❌'
      parts.push(`<b>🧩 Экспресс дня — ${tag}</b> · ${fmtProfit(d.express.profit ?? 0)}`)
      parts.push('')
    }
    wonLegs.forEach((l, i) => {
      const score = l.score ? ` · ${esc(l.score)}` : ''
      parts.push(
        `${i + 1}. ${esc(l.homeTeam)} — ${esc(l.awayTeam)} · ${esc(l.selection)} @${l.odds.toFixed(2)}${score}`,
      )
      const why = (l.thesis ?? l.analysis ?? '').trim()
      if (why) parts.push(`📖 ${esc(fullText(why))}`)
    })
    if (d.express.status === 'won' || wonLegs.length > 0) parts.push('')
  }

  // 🎯 Успешные прогнозы экспертов — детально, с именем аналитика и полным
  // разбором (просьба 24.10). expertWins уже очищен от «Ставки дня» и ног
  // экспресса в buildDigest — дублей не будет.
  for (const p of d.expertWins) {
    const emoji = SPORT_EMOJI[p.sport] ?? '⭐'
    const score = p.score ? ` · ${esc(p.score)}` : ''
    parts.push(`<b>${emoji} ${esc(p.tipsterName ?? 'Эксперт')} — прогноз зашёл ✅</b>`)
    parts.push(`${esc(p.homeTeam)} — ${esc(p.awayTeam)} · ${esc(p.league)}`)
    parts.push(`${esc(p.selection)} @${p.odds.toFixed(2)} · ${fmtProfit(p.profit)}${score}`)
    const why = (p.thesis ?? p.analysis ?? '').trim()
    if (why) parts.push(`📖 Полный разбор: ${esc(fullText(why))}`)
    parts.push('')
  }

  // Прочие зашедшие исходы дня (лента) — одной строкой «Ещё зашло»
  if (d.otherWins.length > 0) {
    const items = d.otherWins
      .map((p) => {
        const score = p.score ? ` (${esc(p.score)})` : ''
        return `${esc(p.homeTeam)} — ${esc(p.awayTeam)} · ${esc(shortSelection(p.selection))} @${p.odds.toFixed(2)}${score}`
      })
      .join(', ')
    parts.push(`Ещё зашло ✅: ${items}`)
    parts.push('')
  }

  // 📉 Честная картина дня: рассчитанные не зашедшие — по строке на матч
  // (мимо с счётом, возвраты с пометкой), чтобы разбор был действительно
  // «поподробнее вчерашних» (просьба 24.10)
  if (d.misses.length > 0) {
    const lines = d.misses.map((p) => {
      const score = p.score ? ` · ${esc(p.score)}` : ''
      const tag = p.status === 'lost' ? 'мимо' : 'возврат'
      const who = p.tipsterName ? `${esc(p.tipsterName)}: ` : ''
      // Метка типа пика: [СД] / [экспресс] (просьба 12.11) — у эксперта
      // меткой служит имя, у обычных пиков ленты метки нет
      const typeTag = p.typeTag ? `[${esc(p.typeTag)}] ` : ''
      return `• ${typeTag}${who}${esc(p.homeTeam)} — ${esc(p.awayTeam)} · ${esc(shortSelection(p.selection))} @${p.odds.toFixed(2)} — ${tag}${score}`
    })
    parts.push(`<b>📉 Мимо и возвраты (${d.misses.length}):</b>`)
    parts.push(lines.join('\n'))
    parts.push('')
  }

  const hasWins =
    d.betOfDay.some((x) => x.status === 'won') ||
    (!!d.express && d.express.legs.some((l) => l.status === 'won')) ||
    d.expertWins.length > 0 ||
    (!!d.star && d.star.picks.some((p) => p.status === 'won')) ||
    d.otherWins.length > 0

  if (!hasWins) {
    parts.push(
      s.total === 0
        ? 'ℹ️ Вчера прогнозов не было — спокойный день.'
        : 'Накануне из главных ставок не зашло ничего — разборов нет. Новый день уже в ленте сайта.',
    )
    parts.push('')
  }

  parts.push(`— «Ставка Дня» · итог + полный разбор зашедших · ${sendHour}:00 МСК · 18+`)
  return parts.join('\n')
}


/**
 * Полный текст разбора: сохраняем абзацы исходного анализа (переносы строк
 * внутри прогноза — часть «полного разбора», не схлопываем их в одну строку).
 */
function fullText(s: string): string {
  return s.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * Разбивка длинного HTML на части для Telegram (лимит 4096 символов на
 * сообщение, считая теги). Режем ТОЛЬКО по границам блоков — пустой строке
 * («\n\n»), никогда внутри тега. Каждая часть маркируется «(i/N)».
 * Подпись «— «Ставка Дня» · …» естественным образом остаётся в последней части.
 */
export function splitHtmlForTelegram(html: string, limit = 3800): string[] {
  if (html.length <= limit) return [html]
  const blocks = html.split('\n\n')
  const chunks: string[] = []
  let current: string[] = []
  let currentLen = 0

  const flush = () => {
    if (current.length > 0) {
      chunks.push(current.join('\n\n'))
      current = []
      currentLen = 0
    }
  }

  for (const block of blocks) {
    // Блок сам по себе длиннее лимита — режем по строккам (крайний случай:
    // один гигантский абзац без «\n\n»)
    if (block.length > limit) {
      flush()
      const lines = block.split('\n')
      let piece: string[] = []
      let pieceLen = 0
      for (const line of lines) {
        if (pieceLen + line.length + 1 > limit && piece.length > 0) {
          chunks.push(piece.join('\n'))
          piece = []
          pieceLen = 0
        }
        piece.push(line)
        pieceLen += line.length + 1
      }
      if (piece.length > 0) chunks.push(piece.join('\n'))
      continue
    }
    if (currentLen + block.length + 2 > limit && current.length > 0) {
      flush()
    }
    current.push(block)
    currentLen += block.length + 2
  }
  flush()

  const total = chunks.length
  if (total <= 1) return chunks
  return chunks.map((c, i) => `${c}\n(${i + 1}/${total})`)
}

/* ------------------------- Telegram Bot API ----------------------- */

interface TelegramResult<T> {
  ok: boolean
  result?: T
  error_code?: number
  description?: string
}

/**
 * POST-запрос к Telegram Bot API через node:https с принудительным IPv4.
 *
 * Почему не глобальный fetch: в этом окружении у хоста нет IPv6-маршрута,
 * DNS отдаёт AAAA-запись первой, а встроенный в Node undici (в отличие от
 * curl и bun) не откатывается на IPv4 — fetch завершается ETIMEDOUT
 * («Telegram не отвечает»). node:https с опцией family: 4 работает стабильно.
 */
function telegramHttpPost(
  token: string,
  method: string,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<{ status: number; json: TelegramResult<unknown> | null }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body)
    const req = httpsRequest(
      {
        hostname: 'api.telegram.org',
        path: `/bot${token}/${method}`,
        method: 'POST',
        family: 4, // только IPv4 — IPv6-маршрута из песочницы нет
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json: TelegramResult<unknown> | null = null
          try {
            json = JSON.parse(text) as TelegramResult<unknown>
          } catch {
            json = null
          }
          resolve({ status: res.statusCode ?? 0, json })
        })
      },
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end(payload)
  })
}

async function telegramCall<T>(
  token: string,
  method: string,
  body?: Record<string, unknown>,
): Promise<
  { ok: true; result: T } | { ok: false; error: string; code?: 'webhook-active' }
> {
  try {
    const { status, json } = await telegramHttpPost(
      token,
      method,
      body ?? {},
      12_000,
    )
    if (status >= 200 && status < 300 && json?.ok && json.result !== undefined) {
      return { ok: true, result: json.result as T }
    }
    const desc = json?.description ?? `HTTP ${status}`
    // Вебхук стороннего сервиса перехватывает сообщения бота — getUpdates
    // (и кнопка «Найти чат») не работают, пока вебхук активен
    if (desc.includes('webhook is active')) {
      return {
        ok: false,
        error:
          'К боту подключён вебхук стороннего сервиса — он перехватывает сообщения бота, поэтому сайт не видит чаты. Отключите вебхук, чтобы бот получал сообщения напрямую.',
        code: 'webhook-active',
      }
    }
    return { ok: false, error: telegramHumanError(status, desc) }
  } catch (e) {
    console.error('telegramCall error:', e)
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, error: `Telegram не отвечает (${msg})` }
  }
}

function telegramHumanError(status: number, desc: string): string {
  if (status === 401) return 'Токен бота неверный (Telegram: 401 Unauthorized)'
  if (status === 404) return 'Бот с таким токеном не найден (404)'
  if (status === 429) return 'Слишком много запросов к Telegram — попробуйте позже'
  return `Telegram: ${desc}`
}

/** Отправка сообщения (parse_mode=HTML) */
export async function sendTelegramMessage(
  token: string,
  chatId: string,
  html: string,
): Promise<{ ok: boolean; error?: string }> {
  const r = await telegramCall<{ message_id: number }>(token, 'sendMessage', {
    chat_id: chatId,
    text: html,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  })
  return r.ok ? { ok: true } : { ok: false, error: r.error }
}

/**
 * Снять с бота вебхук стороннего сервиса (deleteWebhook). Отправка сообщений
 * работает и с вебхуком — мешает он только приёму чатов (getUpdates).
 * Возвращает ok=true, даже если вебхука и не было (идемпотентно).
 */
export async function deleteTelegramWebhook(
  token: string,
): Promise<{ ok: boolean; error?: string }> {
  const r = await telegramCall<boolean>(token, 'deleteWebhook', {
    drop_pending_updates: false,
  })
  return r.ok ? { ok: true } : { ok: false, error: r.error }
}

interface TelegramUpdate {
  message?: { chat: TelegramChat }
  edited_message?: { chat: TelegramChat }
  channel_post?: { chat: TelegramChat }
  my_chat_member?: { chat: TelegramChat }
}

interface TelegramChat {
  id: number
  type: string
  title?: string
  username?: string
  first_name?: string
  last_name?: string
}

/** Чаты, писавшие боту (getUpdates) — для кнопки «Найти чат» в UI */
export async function listTelegramChats(
  token: string,
): Promise<{ ok: boolean; chats?: TelegramChatOption[]; error?: string; code?: 'webhook-active' }> {
  const r = await telegramCall<unknown[]>(token, 'getUpdates', { limit: 100 })
  if (!r.ok) return { ok: false, error: r.error, code: r.code }
  const updates = r.result as TelegramUpdate[]
  const byId = new Map<number, TelegramChat>()
  for (const u of updates) {
    const chat = u.message?.chat ?? u.edited_message?.chat ?? u.channel_post?.chat ?? u.my_chat_member?.chat
    if (chat) byId.set(chat.id, chat)
  }
  const chats: TelegramChatOption[] = [...byId.values()].map((c) => ({
    id: String(c.id),
    title:
      c.title ??
      [c.first_name, c.last_name].filter(Boolean).join(' ') ??
      c.username ??
      `Чат ${c.id}`,
    type: c.type,
  }))
  return { ok: true, chats }
}

/* ---------------------- Авто-подключение чата --------------------- */

export interface AutoDetectResult {
  ok: boolean
  chatId?: string
  chatTitle?: string
  /** Пришло ли приветственное сообщение (шлём один раз за всё время) */
  welcomeSent?: boolean
  reason?: string
}

/**
 * Авто-подключение чата (Task 42): владелец просто жмёт /start в Telegram —
 * сайт сам находит последний чат из getUpdates, сохраняет его, включает
 * рассылку и присылает короткое приветствие. Открывать настройки не нужно.
 * Вызывается из GET /api/digest (визит сайта) и sendDailyDigest (cron).
 */
export async function autoDetectChat(
  token: string,
  sendHour: number,
): Promise<AutoDetectResult> {
  const list = await listTelegramChats(token)
  if (!list.ok) return { ok: false, reason: list.error }
  const chats = list.chats ?? []
  if (chats.length === 0) return { ok: false, reason: 'no-chats' }

  // последний чат, писавший боту — с огромной вероятностью владелец,
  // только что нажавший /start (подменить можно вручную в настройках)
  const chat = chats[chats.length - 1]
  await saveDigestSettings({
    telegramChatId: chat.id,
    telegramChatTitle: chat.title,
    telegramEnabled: true,
  })

  // приветствие — один раз, чтобы владелец сразу увидел, что бот живой
  const welcomeSent = await sendWelcomeOnce(token, chat.id, sendHour)
  return { ok: true, chatId: chat.id, chatTitle: chat.title, welcomeSent }
}

/**
 * Приветственное сообщение при первом подключении чата — строго один раз
 * за всё время (дедуп по DigestLog channel='welcome'). Используется и
 * авто-подключением (autoDetectChat), и мгновенным подключением через
 * мини-сервис бота (POST /api/digest/telegram-ingest).
 */
export async function sendWelcomeOnce(
  token: string,
  chatId: string,
  sendHour: number,
): Promise<boolean> {
  const welcomed = await db.digestLog.findFirst({ where: { channel: 'welcome', success: true } })
  if (welcomed) return false
  const html = [
    '✅ <b>Бот «Ставка Дня» подключён</b>',
    '',
    `Каждое утро в ${sendHour}:00 МСК — одно сообщение за вчерашний день: итог (сколько зашло/мимо/возвратов), детальный разбор зашедших — «Ставка дня» и успешные прогнозы всех экспертов с обоснованием, краткий список не зашедших.`,
    '',
    '— «Ставка Дня» · 18+',
  ].join('\n')
  const r = await sendTelegramMessage(token, chatId, html)
  await db.digestLog.create({
    data: {
      digestDate: mskDateKeyOf(new Date()),
      channel: 'welcome',
      success: r.ok,
      error: r.ok ? null : (r.error ?? 'unknown'),
      message: html,
    },
  })
  // 17.12 (идея №5): welcome-дедуп («здороваемся строго один раз») тоже
  // живёт в журнале — сразу уводим строку в вечный архив, иначе после
  // сброса бот поздоровается повторно
  void syncBetArchive(true).catch(() => {})
  return r.ok
}

/* --------------------------- Настройки ---------------------------- */

interface SettingsPatch {
  telegramEnabled?: boolean
  telegramBotToken?: string | null
  telegramChatId?: string | null
  telegramChatTitle?: string | null
  sendHour?: number
}

/**
 * Самовосстановление настроек после ночного сброса окружения (Task 53).
 *
 * Платформа периодически сбрасывает рабочую копию: gitignored-файлы
 * (включая db/custom.db) удаляются, и настройки бота пропадают. Но папка
 * .git выживает всегда, поэтому резерв настроек лежит в
 * .git/local-backup/bot-settings.json (обновляется backup-db.sh; в
 * репозиторий никогда не попадает — git не коммитит содержимое .git).
 * Здесь — восстановление: если в БД токена нет, а в резерве есть,
 * возвращаем ровно прежние настройки владельца.
 */
function restoreSettingsFromStash(s: DigestSettings): DigestSettings | null {
  if (s.telegramBotToken) return null // настройки на месте — восстанавливать нечего
  try {
    const stashPath = join(process.cwd(), '.git', 'local-backup', 'bot-settings.json')
    const stash = JSON.parse(readFileSync(stashPath, 'utf8')) as Partial<DigestSettings>
    if (!stash.telegramBotToken || !BOT_TOKEN_RE.test(stash.telegramBotToken)) return null
    console.log('[digest] Настройки бота были стёрты сбросом окружения — восстанавливаю из .git/local-backup/')
    return stash as DigestSettings
  } catch {
    return null // резерва нет (владелец ещё не настраивал бота) — штатно
  }
}

export async function getDigestSettings(): Promise<DigestSettings> {
  const row = await db.digestSettings.findUnique({ where: { id: DIGEST_SETTINGS_ID } })
  const current = row ?? (await db.digestSettings.create({
    data: { id: DIGEST_SETTINGS_ID, sendHour: 9 },
  }))

  const stash = restoreSettingsFromStash(current)
  if (stash) {
    return db.digestSettings.update({
      where: { id: DIGEST_SETTINGS_ID },
      data: {
        telegramBotToken: stash.telegramBotToken,
        telegramChatId: stash.telegramChatId,
        telegramChatTitle: stash.telegramChatTitle,
        sendHour: stash.sendHour,
        telegramEnabled: stash.telegramEnabled,
      },
    })
  }
  return current
}

/**
 * 23.10: немедленное зеркалирование настроек бота в .git/local-backup/.
 * Раньше страховка обновлялась только бэкап-скриптом агента — если владелец
 * сохранял новый токен вечером, ночной сброс успевал стереть его из БД
 * ДО бэкапа, и утром восстанавливался СТАРЫЙ мёртвый токен (что и случилось:
 * новый токен от 20.10 потерян). Теперь токен попадает в страховку
 * в ту же секунду, когда владелец нажал «Сохранить» на сайте.
 */
function mirrorBotSettingsToStash(s: DigestSettings): void {
  try {
    const stashDir = join(process.cwd(), '.git', 'local-backup')
    mkdirSync(stashDir, { recursive: true })
    writeFileSync(
      join(stashDir, 'bot-settings.json'),
      JSON.stringify(
        {
          telegramBotToken: s.telegramBotToken,
          telegramChatId: s.telegramChatId,
          telegramChatTitle: s.telegramChatTitle,
          sendHour: s.sendHour,
          telegramEnabled: s.telegramEnabled,
        },
        null,
        2,
      ),
      'utf8',
    )
  } catch (e) {
    console.error('[digest] mirror settings to stash error:', e)
  }
}

export function publicSettings(s: DigestSettings): PublicDigestSettings {
  const token = s.telegramBotToken
  const preview = token
    ? `${token.slice(0, 8)}…${token.slice(-4)} (${token.length} симв.)`
    : null
  return {
    telegramEnabled: s.telegramEnabled,
    hasToken: !!token,
    tokenPreview: preview,
    telegramChatId: s.telegramChatId,
    telegramChatTitle: s.telegramChatTitle,
    sendHour: s.sendHour,
  }
}

export function validateSettingsPatch(patch: SettingsPatch): string | null {
  if (patch.telegramBotToken !== undefined) {
    const t = patch.telegramBotToken
    if (t !== null && t !== '' && !BOT_TOKEN_RE.test(t)) {
      return 'Токен выглядит неправильно: формат «123456789:AA…» из @BotFather'
    }
  }
  if (patch.telegramChatId !== undefined) {
    const c = patch.telegramChatId
    if (c !== null && c !== '' && !CHAT_ID_RE.test(c)) {
      return 'Chat ID — это число (личный чат или группа), например 123456789'
    }
  }
  if (patch.sendHour !== undefined) {
    if (!Number.isInteger(patch.sendHour) || patch.sendHour < 6 || patch.sendHour > 12) {
      return 'Час отправки — от 6 до 12 утра (МСК)'
    }
  }
  return null
}

export async function saveDigestSettings(
  patch: SettingsPatch,
): Promise<DigestSettings> {
  await getDigestSettings() // гарантирует наличие строки
  const data: Record<string, unknown> = {}
  if (patch.telegramBotToken !== undefined) {
    const t = patch.telegramBotToken?.trim() ?? ''
    data.telegramBotToken = t === '' ? null : t
  }
  if (patch.telegramChatId !== undefined) {
    const c = patch.telegramChatId?.trim() ?? ''
    data.telegramChatId = c === '' ? null : c
  }
  if (patch.telegramChatTitle !== undefined) {
    data.telegramChatTitle = patch.telegramChatTitle?.trim() || null
  }
  if (patch.telegramEnabled !== undefined) data.telegramEnabled = patch.telegramEnabled
  if (patch.sendHour !== undefined) data.sendHour = patch.sendHour
  const saved = await db.digestSettings.update({ where: { id: DIGEST_SETTINGS_ID }, data })
  mirrorBotSettingsToStash(saved) // 23.10: новый токен — СРАЗУ в страховку,
  // иначе ночной сброс стирает его из БД раньше, чем агент успеет сделать бэкап
  return saved
}

/* ----------------- Стойкие маркеры отправки (16.12) ----------------
 * Платформенный «сброс окружения» периодически стирает таблицы БД —
 * включая DigestLog, журнал отправок и одновременно ДЕДУП рассылки.
 * Из бэкапов он не восстанавливается (восстанавливаются только прогнозы
 * из вечного архива и токен бота из local-backup), и после каждого сброса
 * первый же триггер (визит сайта — автодосылка на GET /api/digest, джоба
 * 12:15, ручная кнопка) отправлял вчерашний разбор ПОВТОРНО. 15.12
 * владелец получил один и тот же отчёт трижды.
 *
 * Решение: маркер-файл на каждую дату разбора в .git/local-backup/digest-sent/
 * и data/digest-sent/ — обе папки переживают сбросы окружения. Маркер
 * проверяется наравне с журналом в БД и пишется сразу после успешной
 * отправки, дубли от стёртого журнала становятся невозможны. */
const SENT_MARKERS_DIRS = [
  join(process.cwd(), '.git', 'local-backup', 'digest-sent'),
  join(process.cwd(), 'data', 'digest-sent'),
]

function digestSentMarkerExists(dateKey: string): boolean {
  for (const dir of SENT_MARKERS_DIRS) {
    try {
      if (existsSync(join(dir, `${dateKey}.json`))) return true
    } catch {
      /* проверка маркера не должна ломать отправку */
    }
  }
  return false
}

function markDigestSent(dateKey: string, channel: string): void {
  const marker = JSON.stringify(
    { digestDate: dateKey, sentAtUtc: new Date().toISOString(), channel },
    null,
    2,
  )
  for (const dir of SENT_MARKERS_DIRS) {
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, `${dateKey}.json`), marker, 'utf8')
    } catch (e) {
      console.error('[digest] write sent-marker error:', e)
    }
  }
  pruneOldSentMarkers()
}

/** Маркеры старше 3 недель не нужны ничем — подчищаем. */
function pruneOldSentMarkers(): void {
  const cutoff = Date.now() - 21 * 24 * 60 * 60 * 1000
  for (const dir of SENT_MARKERS_DIRS) {
    try {
      for (const f of readdirSync(dir)) {
        if (!f.endsWith('.json')) continue
        const p = join(dir, f)
        try {
          if (statSync(p).mtimeMs < cutoff) rmSync(p)
        } catch {
          /* отдельный файл — не страшно */
        }
      }
    } catch {
      /* папки нет — ок */
    }
  }
}

/* ------------------------ Отправка + журнал ----------------------- */

export interface DigestSendOutcome {
  sent: boolean
  reason?: 'not-configured' | 'too-early' | 'already-sent' | 'no-data' | 'error'
  error?: string
  digestDate?: string
  digestDateLabel?: string
}

/**
 * Отправка ЕДИНОГО утреннего сообщения (итог + полный разбор зашедших).
 *  auto=true  — расписание/визит сайта: проверяет час МСК и отсутствие
 *               отправки за сегодня (дедуп); пропущенный крон догоняется
 *               первым визитом сайта после sendHour;
 *  auto=false — вручную: шлём всегда (кнопка «Отправить сейчас»).
 *
 * Если токен сохранён, а чата ещё нет — сначала пробуем авто-подключение
 * (владелец мог нажать /start): чат подхватится сам, рассылка включится.
 */
let morningAutoInflight = false

export async function sendDailyDigest(auto: boolean): Promise<DigestSendOutcome> {
  if (!auto) return sendDailyDigestInner(false)
  // Защита от параллельных автопосылок (визит сайта + тик крона одновременно)
  if (morningAutoInflight) return { sent: false, reason: 'already-sent' }
  morningAutoInflight = true
  try {
    return await sendDailyDigestInner(true)
  } finally {
    morningAutoInflight = false
  }
}

async function sendDailyDigestInner(auto: boolean): Promise<DigestSendOutcome> {
  let settings = await getDigestSettings()
  let token = settings.telegramBotToken?.trim()
  let chatId = settings.telegramChatId?.trim()

  // Авто-подключение: владелец нажал /start — чат подключается сам,
  // настройки открывать не обязательно (welcome + включение рассылки)
  if (token && !chatId) {
    const detected = await autoDetectChat(token, settings.sendHour)
    if (detected.ok && detected.chatId) {
      chatId = detected.chatId
      settings = await getDigestSettings() // telegramEnabled теперь true
      token = settings.telegramBotToken?.trim()
    }
  }

  if (!token || !chatId) {
    return { sent: false, reason: 'not-configured' }
  }

  // Дешёвые проверки — ДО тяжёлой работы (resolveRealBets тянет веб):
  // функция вызывается fire-and-forget при каждом визите сайта
  const dateKey = mskDayWindow(1).dateKey
  if (auto) {
    if (moscowHourNow() < settings.sendHour) {
      return { sent: false, reason: 'too-early', digestDate: dateKey }
    }
    // 17.12 (идея №5): сброс окружения мог стереть журнал из БД — прежде
    // чем решать «уже отправлено?», возвращаем журнал из вечного архива
    // (ставки + журнал едут в data/bet-history.json и его зеркале; первый
    // вызов за процесс делает работу, дальше — мгновенный no-op).
    // Файловые маркеры остаются второй линией защиты.
    await restoreHistoryFromArchive()
    const sent = await db.digestLog.findFirst({
      where: {
        digestDate: dateKey,
        success: true,
        channel: { in: ['telegram', 'telegram-manual'] },
      },
    })
    if (sent) {
      return { sent: false, reason: 'already-sent', digestDate: dateKey }
    }
    // 16.12: сброс окружения мог стереть журнал в БД — стойкий файловый
    // маркер переживает сброс и не даёт отправить тот же разбор повторно
    if (digestSentMarkerExists(dateKey)) {
      return { sent: false, reason: 'already-sent', digestDate: dateKey }
    }
    // автоотправка имеет смысл только при включённой настройке
    if (!settings.telegramEnabled) {
      return { sent: false, reason: 'not-configured', digestDate: dateKey }
    }
    // Анти-спам: не долбим Telegram весь день при сломанном токене —
    // максимум 5 неудачных автопопыток на одну дату разбора
    const failed = await db.digestLog.count({
      where: { digestDate: dateKey, success: false, channel: 'telegram' },
    })
    if (failed >= 5) {
      return { sent: false, reason: 'already-sent', digestDate: dateKey }
    }
  }

  // Вчерашние вечерние матчи могли ещё не рассчитаться (сайт никто не
  // открывал ночью) — сначала авто-расчёт по реальным счётам, затем
  // сборка. Иначе разбор в 9:00 уйдёт пустым («N ещё в игре»).
  try {
    await resolveRealBets()
  } catch (e) {
    console.error('sendDailyDigest: resolveRealBets error:', e)
    logErrorBg('digest', 'Перед отправкой разбора не удалось рассчитать вчерашние матчи по счётам', e)
  }

  const digest = await buildDigest(1)
  // Разбираем только зашедшее — если ставок не было вовсе, отправлять нечего.
  // День «всё мимо» всё равно получает честную строку без разборов.
  if (digest.summary.total === 0) {
    return { sent: false, reason: 'no-data', digestDate: digest.dateKey }
  }

  // Единое сообщение может превышать лимит Telegram 4096 символов — режем
  // на части ТОЛЬКО по границам блоков (splitHtmlForTelegram) и отправляем
  // последовательно; сводка дня и подпись остаются в последней части.
  // В журнал пишем полный текст (в UI предпросмотр показывает всё).
  const html = buildTelegramHtml(digest, settings.sendHour)
  const chunks = splitHtmlForTelegram(html)
  let sendOk = true
  let sendError: string | undefined
  for (const chunk of chunks) {
    const r = await sendTelegramMessage(token, chatId, chunk)
    if (!r.ok) {
      sendOk = false
      sendError = r.error
      break
    }
  }

  await db.digestLog.create({
    data: {
      digestDate: digest.dateKey,
      channel: auto ? 'telegram' : 'telegram-manual',
      success: sendOk,
      error: sendOk ? null : (sendError ?? 'unknown'),
      message: html,
    },
  })

  // 16.12: успешная отправка — сразу в стойкий маркер (переживает сброс БД)
  if (sendOk) {
    markDigestSent(digest.dateKey, auto ? 'telegram' : 'telegram-manual')
  }

  // 17.12 (идея №5): строка журнала — сразу в вечный архив, не ждём тика
  // синхронизации: сброс через минуту после отправки уже не потеряет её,
  // дедуп останется в силе и в БД, и в архиве
  void syncBetArchive(true).catch(() => {})

  // Журнал ошибок (Task 54): владелец видит сбой доставки разбора в общем журнале
  if (!sendOk) {
    logErrorBg('digest', `Утренний разбор за ${digest.dateLabel} не доставлен в Telegram: ${sendError ?? 'неизвестная ошибка'}`, {
      digestDate: digest.dateKey,
      channel: auto ? 'telegram' : 'telegram-manual',
      chunks: chunks.length,
      error: sendError,
    })
  }

  return {
    sent: sendOk,
    reason: sendOk ? undefined : 'error',
    error: sendError,
    digestDate: digest.dateKey,
    digestDateLabel: digest.dateLabel,
  }
}

/** Последние записи журнала — для блока «История отправок» в UI */
export async function getRecentDigestLogs(limit = 6) {
  const logs = await db.digestLog.findMany({
    orderBy: { createdAt: 'desc' },
    take: limit,
    select: {
      id: true,
      digestDate: true,
      channel: true,
      success: true,
      error: true,
      createdAt: true,
    },
  })
  return logs.map((l) => ({ ...l, createdAt: l.createdAt.toISOString() }))
}
