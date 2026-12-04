import { db } from '@/lib/db'
import { logErrorBg, logInfoBg, logWarnBg } from '@/lib/error-log'
import { syncBetArchive } from '@/lib/bet-history'
import type ZAI from 'z-ai-web-dev-sdk'
import {
  getRealMatches,
  getRealMatchesCached,
  getRealMatchesStale,
  getZai,
  hasUpcomingToday,
  isStaleTokenError,
  mskDateStr,
  mskDateTimeToUtc,
  mskDateOf,
  mskTomorrowDateStr,
  resetZai,
} from './real-matches'
import { recomputeTipsterCounters } from './tipster-counters'
import { isBodEligible, bodRankScore, TENNIS_LOW_RE, TENNIS_LOW_PENALTY } from './bod-rules'
import { hasForeignGlitch } from './llm'
import { parseStarLogic } from './star-logic'
import { mskStartOfDay } from '@/lib/format'
import type { RealMatchDto, RealMatchesData, SportKey, StarLogic } from '@/lib/types'

/**
 * Движок прогнозов на РЕАЛЬНЫЕ матчи.
 *
 * 1) Выбирает предстоящие матчи из живого расписания (приоритет топ-лигам).
 * 2) Собирает по каждому матчу свежий контекст из веб-поиска (форма,
 *    статистика — «побольше источников», 21.11; теннис не трогаем) и одним
 *    batch-запросом к LLM выбирает рынок (ПРИМЕРНЫЙ коэффициент, уверенность,
 *    разбор по-русски); при сбое LLM — детерминированная эвристика.
 * 3) ПРОФИЛЬНЫЙ ФИЛЬТР (стратегия 21.11: «меньше прогнозов, но наша фишка»):
 *    футбол — только «Обе забьют» и ТБ 2.5, баскетбол — только тоталы.
 *    Непрофильные рынки и честные пропуски LLM отсеиваются — меньше прогнозов,
 *    но только профильные; хоккей и теннис — без изменений.
 * 4) Записывает в БД (isRealMatch=true), чистит сегодняшние демо-прогнозы
 *    и продвигает лучший реальный матч в «Ставку дня».
 * 5) resolveRealBets(): авто-расчёт по НАСТОЯЩИМ счётам из расписания.
 */

/* ------------------------------ Утилиты ------------------------------ */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function hashStr(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

const round2 = (v: number) => Math.round(v * 100) / 100
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v))

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), ms))])
}

function startOfLocalDay(d = new Date()): Date {
  // Московские сутки (баг 25.10 «экспресс субботы»): было UTC-полночь.
  // Теперь окна «сегодня» (генерация, ретро-дни СД, дубли-защита) — по МСК:
  // матчи 00:00–03:00 МСК принадлежат своему календарному дню.
  return mskStartOfDay(d)
}

const SPORT_LABEL: Record<SportKey, string> = {
  football: 'футбол',
  hockey: 'хоккей',
  basketball: 'баскетбол',
  tennis: 'теннис',
}

/* --------------------------- Выбор матчей ---------------------------- */

const LEAGUE_PRIORITY = [
  'лига чемпионов',
  'лига европы',
  'лига конференций',
  // Лига наций УЕФА — топ-сборные, есть в линии любой конторы (03.10:
  // в дни паузы клубного футбола это самый «известный» доступный турнир)
  'лига наций',
  'премьер-лиг',
  'ла лига',
  'серия а',
  'бундеслиг',
  'лига 1',
  'рпл',
  'чемпионат россии',
  'кхл',
  'нхл',
  'нба',
  'евролига',
  'atp',
  'wta',
]

/** Понижение приоритета: женские/молодёжные/низшие турниры и микролиги.
 *  Вторая лига РФ (и ниже) — легальна в ЛЕНТЕ (просьба 03.10: «в Ленте
 *  прогнозов оставьте Вторую Лигу РФ Б и прочее»), но понижена в приоритете,
 *  чтобы не вытеснять топ-турниры; в «Ставку дня» она не проходит вовсе
 *  (белый список лиг — bod-rules.ts) */
const LEAGUE_PENALTIES: { re: RegExp; penalty: number }[] = [
  { re: /сан-марино|андорра|гибралтар|мальт[аы]|люксембург|лихтенштейн|косово|черногори/i, penalty: 12 },
  { re: /двойк|челлендж|квалифик|itf/i, penalty: 8 },
  { re: /чемпионат\s+росси[\s\S]*?вторая\s+лиг|вторая\s+лиг[\s\S]*?(групп|дивизион|«)/i, penalty: 4 },
  { re: /жен/i, penalty: 6 },
  { re: /юниор|молодеж|молодёжн|резерв/i, penalty: 5 },
  { re: /товарищ/i, penalty: 4 },
  { re: /студенческ|университет/i, penalty: 3 },
]

function leagueScore(league: string): number {
  const l = league.toLowerCase()
  let s = 40
  for (let i = 0; i < LEAGUE_PRIORITY.length; i++) {
    if (l.includes(LEAGUE_PRIORITY[i])) {
      s = i
      break
    }
  }
  for (const p of LEAGUE_PENALTIES) if (p.re.test(l)) s += p.penalty
  return s
}

/* ------------- Топ-турниры тенниса: правила в bod-rules.ts ------------- */

// TENNIS_LOW_RE / TENNIS_MAJOR_RE / TENNIS_MAIN_TOUR_RE и isTopTennisEvent
// живут в bod-rules.ts — единый источник правил для «Ставки дня» и ленты
// (импортируем TENNIS_LOW_RE и TENNIS_LOW_PENALTY для приоритетов отбора).

/** Квоты по видам спорта для разнообразия ленты прогнозов. Футбол и баскетбол
 *  расширены 21.11: профильные рынки (футбол — ОЗ/ТБ 2.5, баскетбол — тоталы)
 *  отбираются жёстко, часть матчей LLM честно пропускает — расширенный пул
 *  кандидатов даёт «меньше прогнозов, но только наша фишка» (футбол: был 4,
 *  баскетбол: был 1). */
const QUOTA: Record<SportKey, number> = { football: 6, hockey: 2, basketball: 2, tennis: 1 }
const MAX_REAL_BETS = 10

interface SelectedMatch {
  sport: SportKey
  m: RealMatchDto
  start: number
}

/**
 * Отбор предстоящих матчей для прогнозов: только upcoming (старт минимум через
 * 5 минут — чтобы отсчёт был виден); приоритет топ-лигам и более раннему
 * времени (вечерний прайм-тайм важнее поздних матчей); квоты по видам спорта.
 * used — пары, уже покрытые прогнозами.
 */
export function selectMatches(
  data: RealMatchesData,
  now: number,
  used: Set<string>,
): SelectedMatch[] {
  const candidates: (SelectedMatch & { score: number })[] = []

  for (const sport of Object.keys(data.sports) as SportKey[]) {
    for (const m of data.sports[sport] ?? []) {
      if (m.status !== 'upcoming') continue
      if (used.has(`${m.home}|${m.away}`)) continue
      // Парные разряды (имена со «/») парсятся некорректно — в прогнозы не берём
      if (m.home.includes('/') || m.away.includes('/') || m.away.startsWith('/')) continue
      // Низшие дивизионы РФ снова РАЗРЕШЕНЫ в ленте (03.10: «в Ленте
      // прогнозов оставьте Вторую Лигу РФ Б и прочее») — они понижены в
      // приоритете отбора (LEAGUE_PENALTIES), а в «Ставку дня» не проходят
      // белый список лиг (isBodEligible → isKnownFootballLeague).
      // Теннис со временем 00:00 — сетка дня ещё не опубликована (заглушка
      // источника, Task 36): реальное время неизвестно, линии букмекеров
      // на такие матчи нет, отсчёт до «полуночи» врёт — в прогнозы не берём
      if (sport === 'tennis' && m.time === '00:00') continue
      const start = mskDateTimeToUtc(data.date, m.time).getTime()
      if (start <= now + 5 * 60 * 1000) continue // уже идёт/ вот-вот начнётся
      candidates.push({
        sport,
        m,
        start,
        score:
          leagueScore(m.league) +
          (sport === 'tennis' && TENNIS_LOW_RE.test(m.league) ? TENNIS_LOW_PENALTY : 0) +
          (start < now + 2 * 60 * 60 * 1000 ? 0 : 3),
      })
    }
  }

  // Приоритет: топ-лиги, затем более ранний старт (ближе к «сегодня»)
  candidates.sort((a, b) => a.score - b.score || a.start - b.start)
  if (candidates.length === 0) return []

  const remaining = { ...QUOTA }
  let total = QUOTA.football + QUOTA.hockey + QUOTA.basketball + QUOTA.tennis
  const out: SelectedMatch[] = []
  const picked = new Set<string>()

  const pool = candidates

  // Проход 1: по квотам
  for (const c of pool) {
    if (out.length >= total) break
    if (remaining[c.sport] <= 0) continue
    const key = `${c.m.home}|${c.m.away}`
    if (picked.has(key)) continue
    picked.add(key)
    remaining[c.sport]--
    out.push({ sport: c.sport, m: c.m, start: c.start })
  }
  // Проход 2: добираем любыми видами до лимита
  for (const c of pool) {
    if (out.length >= Math.min(MAX_REAL_BETS, pool.length)) break
    // Теннис — только один прогноз дня («звезда», Task 34):
    // квота уже закрыта в проходе 1, сверх неё теннис не добираем
    if (c.sport === 'tennis') continue
    const key = `${c.m.home}|${c.m.away}`
    if (picked.has(key)) continue
    picked.add(key)
    out.push({ sport: c.sport, m: c.m, start: c.start })
  }
  return out.slice(0, MAX_REAL_BETS)
}

/**
 * Лучший предстоящий теннисный матч для «прогноза звезды»: те же фильтры
 * и приоритеты, что и в ленте (Task 37 — турниры ЛЮБЫЕ, приоритет топ-туру;
 * заглушка 00:00 и парные разряды исключены). Нужен, чтобы теннисный
 * эксперт гарантированно получил СВОЙ прогноз дня, даже когда слоты
 * ленты заняли другие виды спорта.
 */
function bestTennisCandidate(
  data: RealMatchesData,
  now: number,
  used: Set<string>,
): SelectedMatch | null {
  const list: (SelectedMatch & { score: number })[] = []
  for (const m of data.sports.tennis ?? []) {
    if (m.status !== 'upcoming') continue
    if (used.has(`${m.home}|${m.away}`)) continue
    if (m.home.includes('/') || m.away.includes('/') || m.away.startsWith('/')) continue
    // Заглушка времени (Task 36): матч без опубликованного времени старта —
    // звезда не должна давать прогноз на «призрачный» матч без линии
    if (m.time === '00:00') continue
    const start = mskDateTimeToUtc(data.date, m.time).getTime()
    if (start <= now + 5 * 60 * 1000) continue
    list.push({
      sport: 'tennis',
      m,
      start,
      score:
        leagueScore(m.league) +
        (TENNIS_LOW_RE.test(m.league) ? TENNIS_LOW_PENALTY : 0) +
        (start < now + 2 * 60 * 60 * 1000 ? 0 : 3),
    })
  }
  list.sort((a, b) => a.score - b.score || a.start - b.start)
  return list[0] ?? null
}

/* ------------------------- Рынки и эвристика ------------------------- */

interface BetPlan {
  market: string
  selection: string
  odds: number
  confidence: number
  stake: number
  analysis: string
}

/** Баскетбольный тотал: НБА играет ~220 очков, остальные лиги ~155 */
function basketballLine(league: string): number {
  return /нба|nba/i.test(league) ? 218.5 : 158.5
}

/** Матчи до 3 побед в сетах (Шлемы, Кубок Дэвиса): там существуют линии
 *  тотала сетов 3.5 и форы ±2.5; в обычном туре (до 2 побед) — только 2.5 и ±1.5 */
const BEST_OF_5_RE =
  /уимблдон|ролан|гаррос|us\s*open|юэс|открытый чемпионат|большой шлем|кубок дэвиса|дэвис/i

/** Отформатировать линию форы со знаком: 1.5 → «+1.5», -1.5 → «-1.5» */
function signedLine(line: number): string {
  return line > 0 ? `+${line}` : `${line}`
}

function heuristicPlan(sport: SportKey, m: RealMatchDto, rand: () => number): BetPlan {
  const pick = <T,>(arr: T[]): T => arr[Math.floor(rand() * arr.length)]
  const oddsOf = (a: number, b: number) => round2(a + rand() * (b - a))

  if (sport === 'football') {
    // Стратегия 21.11: футбол — ТОЛЬКО профильные рынки «Обе забьют» и
    // ТБ 2.5 (статистика сайта: ТБ 2.5 — 59% прохода, исходы 1X2 — 41%)
    const variants: BetPlan[] = [
      {
        market: 'Тотал голов',
        selection: 'ТБ 2.5 — тотал больше 2.5 голов',
        odds: oddsOf(1.72, 1.95),
        confidence: 62 + Math.floor(rand() * 19),
        analysis: `Обе команды играют в открытый футбол: ${m.home} забивает дома почти в каждом матче, ${m.away} не садится в оборону на выезде. Очные встречи этих клубов традиционно верховые — ждём минимум три гола.`,
      },
      {
        market: 'Обе забьют',
        selection: 'Обе забьют — да',
        odds: oddsOf(1.62, 1.88),
        confidence: 60 + Math.floor(rand() * 21),
        analysis: `${m.home} стабильно отличается дома, а оборона ${m.away} в последних матчах пропускала регулярно. С другой стороны, гости тоже создавали моменты в каждом выездном матче — размен голами выглядит закономерным.`,
      },
    ]
    const v = pick(variants)
    return { ...v, stake: 3 + Math.floor(rand() * 8) }
  }

  if (sport === 'hockey') {
    const variants: BetPlan[] = [
      {
        market: 'Исход матча',
        selection: 'П1 — победа хозяев',
        odds: oddsOf(1.62, 2.25),
        confidence: 58 + Math.floor(rand() * 22),
        analysis: `${m.home} на домашнем льду добавляет в атаке и чаще контролирует игру, ${m.away} в гостях выглядит скованнее. При равных составах домашнее преимущество может стать решающим фактором.`,
      },
      {
        market: 'Тотал шайб',
        selection: 'ТБ 5.5 — тотал больше 5.5 шайб',
        odds: oddsOf(1.75, 1.98),
        confidence: 58 + Math.floor(rand() * 20),
        analysis: `${m.home} и ${m.away} играют в атакующий хоккей и не боятся раскрываться: в последних матчах обеих команд шайб было много. Очные встречи этой пары тоже традиционно результативные.`,
      },
    ]
    const v = pick(variants)
    return { ...v, stake: 3 + Math.floor(rand() * 8) }
  }

  if (sport === 'basketball') {
    // Стратегия 21.11: баскетбол — ТОЛЬКО тоталы (исходы в баскетболе —
    // худший рынок сайта, 48% прохода; тотал — единственное, что заходит)
    const line = basketballLine(m.league)
    const total = line > 200 ? '218.5' : '158.5'
    const variants: BetPlan[] = [
      {
        market: 'Тотал очков',
        selection: `ТБ ${total} — тотал больше ${total} очков`,
        odds: oddsOf(1.82, 2.02),
        confidence: 57 + Math.floor(rand() * 20),
        analysis: `${m.home} и ${m.away} играют в быстрый атакующий баскетбол с высокой результативностью. Темп обеих команд высокий, защита не является их сильной стороной — ждём «верховой» матч.`,
      },
      {
        market: 'Тотал очков',
        selection: `ТМ ${total} — тотал меньше ${total} очков`,
        odds: oddsOf(1.78, 1.98),
        confidence: 57 + Math.floor(rand() * 20),
        analysis: `${m.home} и ${m.away} делают ставку на контроль темпа и оборону собственных колец: очки даются с трудом, крупные отрезки проходят в позиционной борьбе. Ожидаем «низовой» матч.`,
      },
    ]
    const v = pick(variants)
    return { ...v, stake: 3 + Math.floor(rand() * 8) }
  }

  // tennis
  const variants: BetPlan[] = [
    {
      market: 'Победа в матче',
      selection: 'П1 — победа первого игрока',
      odds: oddsOf(1.4, 2.3),
      confidence: 58 + Math.floor(rand() * 23),
      analysis: `${m.home} подходит к матчу в лучшей форме: стабильная подача и уверенная игра на задней линии. ${m.away} в предыдущих раундах выглядел менее убедительно — фаворит должен дожать.`,
    },
    {
      market: 'Победа в матче',
      selection: 'П2 — победа второго игрока',
      odds: oddsOf(1.4, 2.3),
      confidence: 57 + Math.floor(rand() * 22),
      analysis: `${m.away} демонстрирует более высокий уровень игры на ключевых мячах и увереннее действует на приеме. У ${m.home} просадки на подаче — шанс для андердога.`,
    },
  ]

  // Редкая альтернатива (Task 61, просьба владельца 27.10): для РАВНЫХ матчей,
  // где победа неочевидна, иногда берём тотал/фору ПО СЕТАМ — «изредка, когда
  // предпосылки сильнее, чем у П». Срабатывает в ~25% прогонов эвристики.
  if (rand() < 0.25) {
    const alt: BetPlan[] = [
      {
        market: 'Тотал сетов',
        selection: 'ТБ 2.5 — тотал больше 2.5 сетов',
        odds: oddsOf(1.85, 2.1),
        confidence: 64 + Math.floor(rand() * 9),
        analysis: `Матч видится равным: у ${m.home} и ${m.away} сопоставимый уровень игры на подаче, а очные встречи этой пары традиционно затяжные. Обмен сетами и третий сет здесь выглядят вероятнее, чем уверенная победа одного из игроков.`,
      },
      {
        market: 'Тотал сетов',
        selection: 'ТМ 2.5 — тотал меньше 2.5 сетов',
        odds: oddsOf(1.7, 1.95),
        confidence: 64 + Math.floor(rand() * 9),
        analysis: `${m.home} и ${m.away} отличаются быстрыми стартами, а проигрывающий редко находит ответы на чужой подаче. В этом матч-апе короткие сеты — норма: ждём победу в двух сетах без затяжной борьбы.`,
      },
      {
        market: 'Фора по сетам',
        selection: 'Ф1 -1.5 — фора первого игрока -1.5 по сетам',
        odds: oddsOf(1.8, 2.1),
        confidence: 63 + Math.floor(rand() * 8),
        analysis: `${m.home} сильнее на бумаге и особенно хорош на приёме: если соперник не выдаёт лучшие подач-игры, победа всухую — самый логичный сценарий. Минусовая фора по сетам даёт заметно лучший кэф против обычной победы.`,
      },
      {
        market: 'Фора по сетам',
        selection: 'Ф2 +1.5 — фора второго игрока +1.5 по сетам',
        odds: oddsOf(1.55, 1.8),
        confidence: 65 + Math.floor(rand() * 10),
        analysis: `${m.away} проигрывает разве что на ключевых мячах, но уровень игры позволяет цепляться за сет даже в плохой день. Даже при поражении матч должен получиться упорным — плюсовая фора по сетам заходит с запасом.`,
      },
    ]
    const a = pick(alt)
    return { ...a, stake: 3 + Math.floor(rand() * 6) }
  }

  const v = pick(variants)
  return { ...v, stake: 3 + Math.floor(rand() * 8) }
}

/* --------------------------- LLM-генерация --------------------------- */

const SYSTEM_PROMPT =
  'Ты — старший аналитик сайта спортивных прогнозов «Ставка Дня». Ты пишешь конкретные, честные и живые разборы по-русски, без воды и без выдумывания точных цифр сверх общих знаний о командах.'

interface LlmTip {
  market?: string
  selection?: string
  odds?: number
  confidence?: number
  stake?: number
  analysis?: string
  /** Честный пропуск матча (футбол/баскетбол): ни один профильный рынок
   *  не выглядит надёжным — прогноза не будет (стратегия 21.11) */
  skip?: boolean
}

/* -------------- Источники: контекст веб-поиска (стратегия 21.11) -------------- */

interface SearchItem {
  url: string
  name: string
  snippet: string
  host_name: string
}

type ZaiClient = Awaited<ReturnType<typeof getZai>>

/** Запрос к SDK с самолечением: протухший токен синглтона (401 «missing
 *  X-Token» после сброса платформы) → пересоздаём клиент и повторяем один
 *  раз свежим экземпляром. Инцидент 01.12: генерация после вечернего сброса
 *  платформы деградировала до эвристики из-за одного 401, при этом свежий
 *  клиент работал уже через пару минут — теперь запросы лечатся на месте. */
async function withZaiHeal<T>(call: (zai: ZaiClient) => Promise<T>): Promise<T> {
  let zai = await getZai()
  try {
    return await call(zai)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (!isStaleTokenError(msg)) throw e
    console.warn('[real-bets] протух токен SDK → пересоздаём клиент, повторяем запрос')
    zai = await resetZai()
    return await call(zai)
  }
}

/** Один web-search запрос с таймаутом; сбой/пусто — не страшно, LLM
 *  продолжит по общим знаниям */
async function searchWeb(query: string, num: number): Promise<SearchItem[]> {
  try {
    const results = await withZaiHeal((zai) => {
      const request = zai.functions.invoke('web_search', { query, num, recency_days: 7 })
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('context search timeout')), 12_000),
      )
      return Promise.race([request, timeout]) as Promise<SearchItem[]>
    })
    return Array.isArray(results) ? results : []
  } catch {
    return []
  }
}

/** Свежие данные по матчу из веб-поиска — «побольше источников при
 *  составлении прогнозов» (просьба 21.11). Теннис НЕ трогаем: жемчужина
 *  сайта работает как работала. Для остальных — 2 запроса: превью матча
 *  + профильная статистика (футбол — голы, хоккей — шайбы, баскетбол — очки). */
async function webMatchContext(sm: SelectedMatch): Promise<string | null> {
  if (sm.sport === 'tennis') return null
  const { home, away } = sm.m
  const statsQuery =
    sm.sport === 'football'
      ? `${home} ${away} статистика голов`
      : sm.sport === 'hockey'
        ? `${home} ${away} статистика шайб`
        : `${home} ${away} статистика очков`
  // Запросы ПОСЛЕДОВАТЕЛЬНО (не параллельно): поиск ограничивает частоту
  // (429), поэтому в моменте держим не больше одного запроса на воркера
  const preview = await searchWeb(`${home} ${away} прогноз матч`, 4)
  const stats = preview.length > 0 ? await searchWeb(statsQuery, 4) : []
  const items = [...preview, ...stats]
  if (items.length === 0) return null
  // Топ-4 сниппета одним абзацем — свежая форма/статистика для разбора
  const parts = items.slice(0, 4).map((r) => {
    const text = `${r.name}. ${r.snippet}`.replace(/\s+/g, ' ').trim()
    return text.length > 220 ? `${text.slice(0, 220)}…` : text
  })
  return parts.join(' | ')
}

/** Контекст по всем матчам выборки: параллельно, но не более 3 запросов
 *  одновременно; общий бюджет — до 45 с (не критично: генерация фоновая). */
async function gatherWebContexts(matches: SelectedMatch[]): Promise<(string | null)[]> {
  const out: (string | null)[] = new Array(matches.length).fill(null)
  let idx = 0
  const workers = Array.from({ length: Math.min(3, matches.length) }, async () => {
    while (idx < matches.length) {
      const i = idx++
      out[i] = await webMatchContext(matches[i])
    }
  })
  await Promise.all(workers)
  return out
}

function buildUserPrompt(matches: SelectedMatch[], contexts: (string | null)[]): string {
  const list = matches
    .map((sm, i) => {
      const base = `${i + 1}. ${SPORT_LABEL[sm.sport]} · ${sm.m.league} · ${sm.m.time} МСК · ${sm.m.home} — ${sm.m.away}`
      const ctx = contexts[i]
      // Контекст — одной строкой под матчем: свежая форма/статистика
      return ctx ? `${base}\n   Свежие данные веб-поиска: ${ctx}` : base
    })
    .join('\n')

  return `Ниже — реальные матчи сегодняшнего расписания (время московское). Для КАЖДОГО матча выбери один прогноз — или честно пропусти матч.

Матчи:
${list}

Разрешённые рынки:
- футбол — ТОЛЬКО профильные рынки сайта: «ТБ 2.5 — тотал больше 2.5 голов» или «Обе забьют — да». Победы (П1/П2), ничья и тотал меньше в футболе ЗАПРЕЩЕНЫ. Если ни один из двух рынков не выглядит надёжным — пропусти матч ("skip":true)
- хоккей: «П1 — победа хозяев», «П2 — победа гостей», «ТБ 5.5 — тотал больше 5.5 шайб», «ТМ 5.5 — тотал меньше 5.5 шайб»
- баскетбол — ТОЛЬКО тоталы: «ТБ 218.5 — тотал больше 218.5 очков» (если НБА), иначе «ТБ 158.5 — тотал больше 158.5 очков», аналогично «ТМ». Победы в баскетболе ЗАПРЕЩЕНЫ. Если тотал не выглядит надёжным — пропусти матч ("skip":true)
- теннис (обычный выбор): «П1 — победа первого игрока», «П2 — победа второго игрока» (победа в матче)
- теннис (РЕДКИЙ выбор): «ТБ 2.5 сетов — тотал больше 2.5 сетов» (матч продлится 3 сета), «ТМ 2.5 сетов — тотал меньше 2.5 сетов» (победа в 2 сетах), «Ф1 -1.5 по сетам» (первый игрок победит всухую 2:0), «Ф2 +1.5 по сетам» (второй игрок возьмёт минимум один сет)

Ответ СТРОГО валидным JSON-массивом без какого-либо текста до или после:
[{"n":1,"market":"Тотал голов","selection":"ТБ 2.5 — тотал больше 2.5 голов","odds":1.85,"confidence":72,"stake":5,"analysis":"2–3 предложения: форма команд, мотивация, стиль игры, история очных встреч. По-русски, 200–400 символов."},{"n":2,"skip":true}]

Правила:
- "n" — номер матча из списка выше, по порядку
- футбол и баскетбол: честный пропуск ("skip":true) ЛУЧШЕ слабого прогноза — сайт предпочитает меньше прогнозов, но только по профилю. Для хоккея и тенниса skip не используй
- market — название рынка (например «Тотал голов», «Тотал шайб», «Тотал очков», «Обе забьют», «Победа в матче», «Исход матча», «Тотал сетов», «Фора по сетам»)
- odds — ПРИМЕРНЫЙ реалистичный коэффициент 1.30–2.60, как в букмекерской линии
- confidence — уверенность 55–85; stake — размер ставки 3–10
- разбор строй на свежих данных веб-поиска под матчем (форма, счёты, травмы), если они есть и релевантны; конкретных цифр не выдумывай
- выбор распредели разнообразно, но разнообразие не важнее качества
- теннис: по умолчанию П1 или П2. Тотал/фору ПО СЕТАМ бери ТОЛЬКО для равного матча без явного фаворита (кэфы близкие), где победа неочевидна, а предпосылки для сет-рынка сильнее — и ставь confidence ≥ 65. Это редкий выбор: в большинстве дней теннисный прогноз — П1/П2
- в теннисе тоталы ГЕЙМОВ не предлагай; для турниров до 3 побед в сетах (Уимблдон, Ролан Гаррос, US Open, Australian Open, Кубок Дэвиса) сет-линии другие: «ТБ 3.5 сетов», «ТМ 3.5 сетов», «Ф1 -2.5 по сетам», «Ф2 +2.5 по сетам»`
}

function parseLlmJson(text: string, count: number): Map<number, LlmTip> {
  const out = new Map<number, LlmTip>()
  try {
    const start = text.indexOf('[')
    const end = text.lastIndexOf(']')
    if (start < 0 || end <= start) return out
    const arr = JSON.parse(text.slice(start, end + 1))
    if (!Array.isArray(arr)) return out
    for (const item of arr) {
      const n = Number(item?.n)
      if (Number.isInteger(n) && n >= 1 && n <= count) {
        out.set(n, {
          market: typeof item.market === 'string' ? item.market : undefined,
          selection: typeof item.selection === 'string' ? item.selection : undefined,
          odds: typeof item.odds === 'number' ? item.odds : undefined,
          confidence: typeof item.confidence === 'number' ? item.confidence : undefined,
          stake: typeof item.stake === 'number' ? item.stake : undefined,
          analysis: typeof item.analysis === 'string' ? item.analysis : undefined,
          skip: item.skip === true || item.skip === 'true' || item.market === 'skip' || item.market === '—',
        })
      }
    }
  } catch {
    // невалидный JSON — используем эвристику
  }
  return out
}

async function llmPredictions(matches: SelectedMatch[]): Promise<Map<number, LlmTip>> {
  try {
    // Свежий контекст веб-поиска по каждому матчу (кроме тенниса) —
    // «побольше источников» (21.11). Не критично: таймаут/сбой → без контекста
    let contexts: (string | null)[] = matches.map(() => null)
    try {
      contexts = (await withTimeout(gatherWebContexts(matches), 45_000)) ?? contexts
    } catch {
      // продолжим без контекста — LLM сработает по общим знаниям
    }

    const completion = await withTimeout(
      withZaiHeal((zai) =>
        zai.chat.completions.create({
          messages: [
            { role: 'assistant', content: SYSTEM_PROMPT },
            { role: 'user', content: buildUserPrompt(matches, contexts) },
          ],
          thinking: { type: 'disabled' },
        }),
      ),
      90_000,
    )
    if (!completion) return new Map()
    const text = completion.choices[0]?.message?.content ?? ''
    return parseLlmJson(text, matches.length)
  } catch (e) {
    console.error('[real-bets] LLM generation failed:', e)
    logErrorBg(
      'real-bets',
      'Нейросеть для прогнозов недоступна — прогнозы собраны по упрощённой эвристике',
      e,
      { matches: matches.length },
    )
    return new Map()
  }
}

/** Определяет тип прогноза из текста selection (надёжно для любого LLM-ответа) */
type BetKind = 'P1' | 'P2' | 'X' | 'TB' | 'TM' | 'BTTS' | 'SETS_TB' | 'SETS_TM' | 'SETS_F1' | 'SETS_F2'

export function detectKind(sport: SportKey, text: string): { kind: BetKind; line?: number } | null {
  const t = text.toLowerCase()

  // Тоталы и форы ПО СЕТАМ (Task 61, просьба владельца 27.10): раньше теннису
  // разрешались только П1/П2. Распознаём ДО общих ТБ/ТМ и П1/П2 — иначе
  // «ТБ 2.5 сетов» ловился бы как гейм-тотал, а «фора первого игрока» — как П1.
  if (sport === 'tennis') {
    const setTb = t.match(/(?:тб|тотал больше)\s*\(?\s*(\d+(?:[.,]\d+)?)\s*\)?/)
    const setTm = t.match(/(?:тм|тотал меньше)\s*\(?\s*(\d+(?:[.,]\d+)?)\s*\)?/)
    const mentionsSets = /сет(?:ам|ов|а)?/.test(t)
    if ((setTb || setTm) && mentionsSets) {
      const line = Number((setTb ?? setTm)![1].replace(',', '.'))
      // Линия ≤5 бывает только у сет-тоталов (2.5/3.5); гейм-тоталы — 18+
      if (line <= 5) return { kind: setTb ? 'SETS_TB' : 'SETS_TM', line }
    }
    // Фора по сетам: «Ф1 -1.5», «Ф2(+1.5)», «фора первого игрока -1.5 по сетам»
    const fh =
      t.match(/ф\s*\(?\s*([12])\s*\(?\s*([+-]?\d+(?:[.,]\d+)?)\s*\)?/) ??
      t.match(/фора\s+(первого|второго)(?:\s+игрок\w*)?[^.,\d]{0,16}?([+-]?\d+(?:[.,]\d+)?)/)
    if (fh) {
      const who = fh[1] === '1' || fh[1] === 'первого' ? 1 : 2
      const line = Number(fh[2].replace(',', '.'))
      return { kind: who === 1 ? 'SETS_F1' : 'SETS_F2', line }
    }
    // «Фора» упомянута, но линия не распознана — честный отказ: такой ответ
    // LLM нельзя молча превращать в «победу» (иначе «фора первого игрока»
    // ловилась бы как П1)
    if (/фора|ф[12]/.test(t)) return null
  }

  const btts = /обе забьют/.test(t)
  if (btts && sport === 'football') return { kind: 'BTTS' }
  const tb = t.match(/тб\s*(\d+(?:[.,]\d+)?)/)
  if (tb) return { kind: 'TB', line: Number(tb[1].replace(',', '.')) }
  const tm = t.match(/тм\s*(\d+(?:[.,]\d+)?)/)
  if (tm) return { kind: 'TM', line: Number(tm[1].replace(',', '.')) }
  if (/п1|победа хозяев|первого игрока|перв(ая|ой) команд/i.test(text)) return { kind: 'P1' }
  if (/п2|победа гостей|второго игрока|втор(ая|ой) команд/i.test(text)) return { kind: 'P2' }
  if (/ничья/.test(t) && sport === 'football') return { kind: 'X' }
  return null
}

/** Канонические строки рынка для вида спорта и типа прогноза */
export function canonicalStrings(sport: SportKey, kind: BetKind, line: number, home: string, away: string) {
  switch (kind) {
    case 'P1':
      return {
        market: sport === 'tennis' ? 'Победа в матче' : sport === 'hockey' || sport === 'basketball' ? 'Исход матча' : 'Исход матча (1X2)',
        selection: sport === 'tennis' ? `П1 — победа ${home}` : 'П1 — победа хозяев',
      }
    case 'P2':
      return {
        market: sport === 'tennis' ? 'Победа в матче' : sport === 'hockey' || sport === 'basketball' ? 'Исход матча' : 'Исход матча (1X2)',
        selection: sport === 'tennis' ? `П2 — победа ${away}` : 'П2 — победа гостей',
      }
    case 'X':
      return { market: 'Исход матча (1X2)', selection: 'Ничья (Х)' }
    case 'TB':
      return {
        market: sport === 'football' ? 'Тотал голов' : sport === 'hockey' ? 'Тотал шайб' : sport === 'basketball' ? 'Тотал очков' : 'Тотал геймов',
        selection: `ТБ ${line} — тотал больше ${line}${sport === 'football' ? ' голов' : sport === 'hockey' ? ' шайб' : sport === 'basketball' ? ' очков' : ' геймов'}`,
      }
    case 'TM':
      return {
        market: sport === 'football' ? 'Тотал голов' : sport === 'hockey' ? 'Тотал шайб' : sport === 'basketball' ? 'Тотал очков' : 'Тотал геймов',
        selection: `ТМ ${line} — тотал меньше ${line}${sport === 'football' ? ' голов' : sport === 'hockey' ? ' шайб' : sport === 'basketball' ? ' очков' : ' геймов'}`,
      }
    case 'BTTS':
      return { market: 'Обе забьют', selection: 'Обе забьют — да' }
    // Сет-рынки тенниса (Task 61): тотал числа сетов и фора по сетам
    case 'SETS_TB':
      return { market: 'Тотал сетов', selection: `ТБ ${line} — тотал больше ${line} сетов` }
    case 'SETS_TM':
      return { market: 'Тотал сетов', selection: `ТМ ${line} — тотал меньше ${line} сетов` }
    case 'SETS_F1':
      return {
        market: 'Фора по сетам',
        selection: `Ф1 ${signedLine(line)} — фора первого игрока ${signedLine(line)} по сетам`,
      }
    case 'SETS_F2':
      return {
        market: 'Фора по сетам',
        selection: `Ф2 ${signedLine(line)} — фора второго игрока ${signedLine(line)} по сетам`,
      }
  }
}

/** Линия по умолчанию для тоталов, если LLM её не указал */
function defaultLine(sport: SportKey, kind: BetKind, league: string): number | null {
  if (kind === 'SETS_TB' || kind === 'SETS_TM') {
    // до 2 побед — 2.5 (максимум 3 сета); Шлемы/Кубок Дэвиса (до 3 побед) — 3.5
    return BEST_OF_5_RE.test(league) ? 3.5 : 2.5
  }
  if (kind !== 'TB' && kind !== 'TM') return null
  switch (sport) {
    case 'football':
      return 2.5
    case 'hockey':
      return 5.5
    case 'basketball':
      return basketballLine(league)
    default:
      return null
  }
}

/* ---------------- Профильные рынки и отклонённые матчи (21.11) ---------------- */

/** Разрешённые рынки вида спорта — стратегия 21.11 («меньше прогнозов,
 *  но только наша фишка»): футбол — только «Обе забьют» и ТБ 2.5 (по
 *  статистике сайта ТБ 2.5 — 59% прохода и +12% ROI, исходы 1X2 — 41% и
 *  −22% ROI), баскетбол — только тоталы. Хоккей и теннис — без изменений. */
export function marketAllowed(sport: SportKey, kind: BetKind, line?: number): boolean {
  if (sport === 'football') {
    return kind === 'BTTS' || (kind === 'TB' && (line ?? 0) === 2.5)
  }
  if (sport === 'basketball') {
    return kind === 'TB' || kind === 'TM'
  }
  return true
}

/** Отклонённые матчи дня (LLM честно пропустил или рынок оказался не
 *  профильным): запоминаем, чтобы не анализировать тот же матч повторно
 *  на каждом тике генерации. Ключ «день|хозяева|гости», состояние на
 *  globalThis — переживает HMR, живёт до перезапуска процесса. */
const globalForRejected = globalThis as unknown as {
  __realBetsRejectedPairs?: Map<string, Set<string>>
}
function rejectedPairs(): Map<string, Set<string>> {
  if (!globalForRejected.__realBetsRejectedPairs) {
    globalForRejected.__realBetsRejectedPairs = new Map()
  }
  return globalForRejected.__realBetsRejectedPairs
}
function rejectPair(dateKey: string, home: string, away: string): void {
  const set = rejectedPairs().get(dateKey) ?? new Set<string>()
  set.add(`${home}|${away}`)
  rejectedPairs().set(dateKey, set)
}
function rejectedFor(dateKey: string): Set<string> {
  return rejectedPairs().get(dateKey) ?? new Set<string>()
}

/** Сборка плана из LLM-подсказки с санитайзом; при сбое — эвристика */
export function buildPlan(
  sport: SportKey,
  m: RealMatchDto,
  tip: LlmTip | undefined,
  rand: () => number,
): BetPlan {
  const fallback = heuristicPlan(sport, m, rand)
  if (!tip) return fallback

  const raw = `${tip.market ?? ''} ${tip.selection ?? ''}`
  const detected = detectKind(sport, raw)

  if (detected) {
    let { kind, line } = detected
    if (kind === 'P1' || kind === 'P2' || kind === 'X' || kind === 'BTTS') line = 0

    // Сет-рынки тенниса (Task 61): принимаем ИЗРЕДКА и только при высокой
    // уверенности LLM — «когда есть предпосылки и шансов на успех больше,
    // чем у П» (просьба владельца 27.10). Иначе честно уходим на обычную
    // победу: в равном матче сет-рынок без запаса уверенности не берём.
    const isSets =
      kind === 'SETS_TB' || kind === 'SETS_TM' || kind === 'SETS_F1' || kind === 'SETS_F2'
    if (isSets) {
      if ((tip.confidence ?? 0) < 62) return fallback
      const bo5 = BEST_OF_5_RE.test(m.league)
      if (kind === 'SETS_TB' || kind === 'SETS_TM') {
        // до 2 побед существует только линия 2.5; до 3 побед (Шлемы) — 3.5
        line = defaultLine(sport, kind, m.league) ?? 2.5
      } else {
        // Фора: держим знак LLM (по умолчанию Ф1 — минус, Ф2 — плюс),
        // величина — только 1.5, а ±2.5 — лишь в матчах до 3 побед
        const sign = line ? Math.sign(line) : kind === 'SETS_F1' ? -1 : 1
        let mag = line ? Math.abs(line) : 1.5
        if (mag !== 1.5 && mag !== 2.5) mag = 1.5
        if (mag === 2.5 && !bo5) mag = 1.5
        line = sign * mag
      }
    } else if ((kind === 'TB' || kind === 'TM') && !line) {
      line = defaultLine(sport, kind, m.league) ?? 0
    }
    const c = canonicalStrings(sport, kind, line ?? 0, m.home, m.away)
    const analysis =
      tip.analysis && tip.analysis.trim().length >= 60 ? tip.analysis.trim() : fallback.analysis
    return {
      market: c.market,
      selection: c.selection,
      odds: round2(clamp(tip.odds ?? fallback.odds, isSets ? 1.3 : 1.2, isSets ? 2.5 : 3.5)),
      confidence: Math.round(clamp(tip.confidence ?? fallback.confidence, 50, 90)),
      stake: Math.round(clamp(tip.stake ?? fallback.stake, 1, 10)),
      analysis,
    }
  }
  return fallback
}

/* ----------------- Подробный разбор логики «звезды» (Task 37) --------- */

/** Дополнение к обычному LLM-разбору: структура, по которой читатель
 *  видит КАЖДЫЙ шаг логики Марии Волковой — тезис, факторы за/против,
 *  сценарий, риск, почему не альтернатива и почему такой размер ставки. */
const STAR_LOGIC_SYSTEM_PROMPT =
  'Ты — Мария Волкова, ведущий теннисный эксперт сайта «Ставка Дня». Ты разбираешь матч так, чтобы читатель понял каждый шаг: почему этот игрок, этот рынок и именно такой размер ставки. Пиши по-русски, конкретно и честно; точную статистику не выдумывай — опирайся на общие знания об игроках и турнире.'

function buildStarLogicPrompt(m: RealMatchDto, plan: BetPlan): string {
  return `Матч (реальное расписание): ${m.league} · ${m.home} — ${m.away} · старт ${m.time} МСК.
Прогноз сайта: ${plan.market} — «${plan.selection}», коэффициент ≈${plan.odds}, уверенность ${plan.confidence}%, размер ставки ${plan.stake} юнитов.

Верни СТРОГО валидный JSON-объект без какого-либо текста до или после:
{"thesis":"главный тезис выбора одной фразой","factors":[{"title":"короткий заголовок фактора","detail":"1–2 предложения пояснения","side":"pro"}],"scenario":"как должен развиваться матч, чтобы прогноз прошёл","risks":"главный риск — при каком развитии ставка проигрывает","alternative":"почему НЕ противоположный исход и не другой рынок","stakeLogic":"почему именно такой размер ставки в юнитах"}

Правила:
- factors: 4–5 пунктов; side: "pro" — аргумент ЗА выбор, "con" — контраргумент; минимум один "con" для честности
- thesis ≤ 200 символов; detail 80–250 символов; остальные поля 100–300 символов
- если прогноз — тотал или фора ПО СЕТАМ, объясни в "alternative", почему не победа одного из игроков (матч равный, исход — «монетка», а у сет-рынка предпосылки сильнее)
- всё по-русски, живым языком аналитика, без воды и без выдуманных точных цифр`
}

/** Свернуть все тексты разбора в одну строку — для проверки на сбои */
function starLogicFlat(logic: StarLogic): string {
  return [
    logic.thesis,
    ...logic.factors.flatMap((f) => [f.title, f.detail]),
    logic.scenario,
    logic.risks,
    logic.alternative,
    logic.stakeLogic,
  ].join(' ')
}

/** Слово со смешанной кириллицей и латиницей («Алькаarrи») — сбой генерации */
const MIXED_SCRIPT_RE = /[\u0400-\u04FF][A-Za-z]|[A-Za-z][\u0400-\u04FF]/

/** LLM-разбор логики звезды: невалидный ответ или иноязычный сбой → null.
 *  Одна попытка с низкой температурой на ретрае; дальше — эвристика. */
async function llmStarLogic(m: RealMatchDto, plan: BetPlan): Promise<StarLogic | null> {
  const attempt = async (temperature?: number): Promise<StarLogic | null> => {
    try {
      const completion = await withTimeout(
        withZaiHeal((zai) =>
          zai.chat.completions.create({
            messages: [
              { role: 'assistant', content: STAR_LOGIC_SYSTEM_PROMPT },
              { role: 'user', content: buildStarLogicPrompt(m, plan) },
            ],
            ...(temperature !== undefined ? { temperature } : {}),
            thinking: { type: 'disabled' },
          }),
        ),
        90_000,
      )
      if (!completion) return null
      const text = completion.choices[0]?.message?.content ?? ''
      const start = text.indexOf('{')
      const end = text.lastIndexOf('}')
      if (start < 0 || end <= start) return null
      const logic = parseStarLogic(text.slice(start, end + 1))
      // Сбои генерации: иероглифы/иноязычные вставки или склейки кириллицы
      // с латиницей внутри слова («Алькаarrи») — попытка не годится
      if (!logic) return null
      const flat = starLogicFlat(logic)
      if (hasForeignGlitch(flat) || MIXED_SCRIPT_RE.test(flat)) return null
      return logic
    } catch (e) {
      console.error('[real-bets] star logic LLM failed:', e)
      return null
    }
  }
  const first = await attempt()
  if (first) return first
  // Ретрай с низкой температурой против иноязычных сбоев JSON-генерации
  return await attempt(0.3)
}

/** Эвристика разбора для ТОТАЛА ПО СЕТАМ (Task 61): матч равный,
 *  победа — «монетка», разбор строим вокруг хода матча по сетам */
function heuristicStarSetsLogic(
  m: RealMatchDto,
  plan: BetPlan,
  kind: 'SETS_TB' | 'SETS_TM',
  line: number,
): StarLogic {
  const over = kind === 'SETS_TB'
  const fair = round2(100 / plan.confidence)
  const edge = (plan.odds / fair - 1) * 100
  return {
    thesis: over
      ? `Матч равный, и это главный аргумент за тотал больше ${line} сетов: у обоих сопоставимая подача, сеты пойдут с обменом — дожидаемся решающего третьего.`
      : `При всей равности кэфов стили этой пары обещают быстрый матч: тотал меньше ${line} сетов выглядит управляемее, чем победа одного из игроков.`,
    factors: [
      {
        title: 'Равенство матч-апа',
        detail: over
          ? `${m.home} и ${m.away} близки по уровню: у обоих стабильная подача, брейки даются тяжело — счёт по сетам скорее станет 1:1.`
          : `Несмотря на равные кэфы, стиль ${m.home} неудобен ${m.away}: ранний брейк в каждом сете разваливает сопротивление.`,
        side: 'pro',
      },
      {
        title: over ? 'Статистика затяжных матчей' : 'Статистика быстрых матчей',
        detail: over
          ? `Оба игрока в текущем турнире уже играли трёхсетники — психика на повторную борьбу настроена, здоровье не подводит.`
          : `Оба в этом сезоне закрывают выигранные сеты без затяжек: первый взятый сет обычно становится последним.`,
        side: 'pro',
      },
      {
        title: over ? 'Риск сухого матча' : 'Риск затяжного матча',
        detail: over
          ? `Если кто-то повезёт на приёме в первом же сете, соперник может «поехать» — и матч закончится всухую. `
          : `Затяжной первый сет с обменом брейков способен перевести матч в три сета даже при перевесе одного из игроков.`,
        side: 'con',
      },
      {
        title: 'Ценность коэффициента',
        detail:
          edge >= 0
            ? `При уверенности ${plan.confidence}% справедливый кэф ≈${fair} — наш ${plan.odds} даёт запас +${edge.toFixed(1)}%.`
            : `Кэф ${plan.odds} близок к справедливому (${fair}) — запас ценности минимальный, ставка ближе к нейтральной.`,
        side: edge >= 0 ? 'pro' : 'con',
      },
    ],
    scenario: over
      ? `Обе подачи держатся до тай-брейков либо сеты делятся 1:1 — при любом победителе матч уходит за линию ${line} сетов. `
      : `Ранний брейк в каждом сете и подача, которая не отпускает преимущество, — сухие 2:0 по сетам без борьбы на приёме.`,
    risks: over
      ? `Один из игроков проводит лучший матч турнира: вторая подача летит, и матч закрывается в двух сетах — тотал не набирается. `
      : `Проигрывающий поднимает уровень на приёме и забирает минимум сет — даже победа фаворита не спасает тотал меньше.`,
    alternative: `Победа одного из игроков в равном матче — «монетка» без запаса; гейм-тоталы система не рассчитывает — сет-тотал здесь самый управляемый рынок под предпосылки этой пары.`,
    stakeLogic: `${plan.stake} юнитов при уверенности ${plan.confidence}%: ${
      plan.stake >= 6
        ? 'перевес сразу по нескольким предпосылкам — повышенная ставка'
        : 'предпосылки есть, но рынок зависит от хода матча — умеренная ставка'
    }.`,
  }
}

/** Эвристика разбора для ФОРЫ ПО СЕТАМ (Task 61): минус — «победа всухую»,
 *  плюс — «соперник заберёт минимум сет» */
function heuristicStarHandicapLogic(
  m: RealMatchDto,
  plan: BetPlan,
  kind: 'SETS_F1' | 'SETS_F2',
  line: number,
): StarLogic {
  const first = kind === 'SETS_F1'
  const pick = (first ? m.home : m.away).replace(/\s*\([^)]*\)/g, '').trim()
  const opp = (first ? m.away : m.home).replace(/\s*\([^)]*\)/g, '').trim()
  const minus = line < 0
  const fair = round2(100 / plan.confidence)
  const edge = (plan.odds / fair - 1) * 100
  return {
    thesis: minus
      ? `${pick} должен решать матч на своей подаче: перевеса в классе хватает на сухую победу — фора ${signedLine(line)} по сетам даёт заметно лучший кэф, чем просто победа.`
      : `Матч равный, но ${pick} цепкий: даже при проигранном сете уровень позволяет забрать минимум один — плюс-фора ${signedLine(line)} по сетам заходит с запасом.`,
    factors: [
      {
        title: 'Форма на ключевых мячах',
        detail: minus
          ? `${pick} на подаче играет увереннее ${opp}: геймы за собой закрывает без брейк-пойнтов, а на приёме стабильно создаёт моменты.`
          : `${pick} в последних матчах брал сеты даже у более статусных соперников — на своей подаче теряет мало.`,
        side: 'pro',
      },
      {
        title: 'Матч-ап стилей',
        detail: minus
          ? `Стиль ${opp} раскладывается под атакующую игру ${pick}: долгие розыгрыши заканчиваются ошибками андердога.`
          : `${pick} хорошо смотрится в затяжных розыгрышах — стиль ${opp} не давит настолько, чтобы закрыть матч всухую.`,
        side: 'pro',
      },
      {
        title: minus ? 'Риск проигранного сета' : 'Риск сухого поражения',
        detail: minus
          ? `Просадка процента первой подачи на переходе — и ${opp} способен забрать сет: минусовая фора сгорает даже при победе ${pick}. `
          : `Если ${pick} войдёт в матч медленно и проиграет затяжной первый сет, возможен спад — и матч закроется всухую не в его пользу.`,
        side: 'con',
      },
      {
        title: 'Ценность коэффициента',
        detail:
          edge >= 0
            ? `Справедливый кэф при уверенности ${plan.confidence}% — ≈${fair}; наш ${plan.odds} даёт запас +${edge.toFixed(1)}%.`
            : `Кэф ${plan.odds} близок к справедливому (${fair}) — запас ценности минимальный.`,
        side: edge >= 0 ? 'pro' : 'con',
      },
    ],
    scenario: minus
      ? `${pick} держит подачу, берёт по одному раннему брейку в сете и не позволяет ${opp} навязать борьбу — победа 2:0 по сетам закрывает фору. `
      : `${pick} цепляется в каждом сете: даже проигрывая, забирает минимум один — счёт по сетам 1:2 или лучше в его пользу.`,
    risks: minus
      ? `${opp} выдал лучший матч турнира и забрал сет — фора сгорает даже при победе ${pick}. `
      : `${pick} проваливает и подачу, и приём — матч закрывается всухую не в его пользу.`,
    alternative: `Простая победа в равном матче — «монетка» без запаса; минусовая фора дороже по кэфу, плюсовая — страхует от сухого поражения. Гейм-рынки система не считает — фора по сетам самый управляемый вариант.`,
    stakeLogic: `${plan.stake} юнитов при уверенности ${plan.confidence}%: ${
      plan.stake >= 6 ? 'перевес сразу по нескольким предпосылкам' : 'умеренно — рынок зависит от первого сета'
    }.`,
  }
}

/** Детерминированный разбор логики звезды (сбой LLM — разбор всё равно есть) */
export function heuristicStarLogic(m: RealMatchDto, plan: BetPlan): StarLogic {
  const detected = detectKind('tennis', `${plan.market} ${plan.selection}`)
  const kind = detected?.kind
  // Сет-рынки (Task 61): отдельные шаблоны разбора — тотал и фора по сетам
  if ((kind === 'SETS_TB' || kind === 'SETS_TM') && detected) {
    return heuristicStarSetsLogic(m, plan, kind, detected.line ?? 2.5)
  }
  if ((kind === 'SETS_F1' || kind === 'SETS_F2') && detected) {
    return heuristicStarHandicapLogic(m, plan, kind, detected.line ?? (kind === 'SETS_F1' ? -1.5 : 1.5))
  }
  const pickFirst = kind !== 'P2'
  const pick = (pickFirst ? m.home : m.away).replace(/\s*\([^)]*\)/g, '').trim()
  const opp = (pickFirst ? m.away : m.home).replace(/\s*\([^)]*\)/g, '').trim()
  const fav = plan.odds <= 1.75
  const fair = round2(100 / plan.confidence)
  const edge = (plan.odds / fair - 1) * 100
  return {
    thesis: fav
      ? `Перевес ${pick} в классе и стабильности: при кэфе ${plan.odds} фаворит должен решать матч на своей подаче.`
      : `Ценность: рынок недооценивает ${pick} — кэф ${plan.odds} выше справедливого при текущей форме игрока.`,
    factors: [
      {
        title: 'Форма и уверенность',
        detail: `${pick} подходит к матчу ровнее: меньше просадок на собственной подаче и увереннее геймы на приёме, чем у ${opp}.`,
        side: 'pro',
      },
      {
        title: 'Матч-ап стилей',
        detail: `Стили складываются в пользу ${pick}: контроль розыгрышей с задней линии против менее стабильных длинных мячей ${opp}.`,
        side: 'pro',
      },
      {
        title: 'Очные встречи',
        detail:
          plan.confidence >= 70
            ? `В личных противостояниях перевес на стороне ${pick} — психологическое преимущество в ключевых геймах.`
            : `История очных встреч ровная — преимущество не гарантировано, отсюда умеренная уверенность ${plan.confidence}%.`,
        side: plan.confidence >= 70 ? 'pro' : 'con',
      },
      {
        title: 'Нагрузка и усталость',
        detail: `Риск: при длинных матчах в предыдущих кругах к концу встречи у ${pick} возможна просадка процента первой подачи.`,
        side: 'con',
      },
      {
        title: 'Ценность коэффициента',
        detail:
          edge >= 0
            ? `При уверенности ${plan.confidence}% справедливый кэф ≈${fair} — наш ${plan.odds} даёт запас +${edge.toFixed(1)}%.`
            : `Кэф ${plan.odds} близок к справедливому (${fair}) — запас ценности минимальный, ставка ближе к нейтральной.`,
        side: edge >= 0 ? 'pro' : 'con',
      },
    ],
    scenario: `${pick} удерживает собственную подачу, берёт минимум один брейк в сете и не позволяет ${opp} навязать затяжные розыгрыши — победа в двух-трёх сетах закрывает прогноз.`,
    risks: `${opp} начинает агрессивно играть на приёме и ломает ритм: ранний брейк и перевес в уверенности переходят к сопернику.`,
    alternative: `Противоположный исход дороже по кэфу, но требует полного разворота формы; сет-тоталы и форы оставляю для равных матчей без явного фаворита — здесь победа ${pick} выглядит самым управляемым рынком.`,
    stakeLogic: `${plan.stake} юнитов при уверенности ${plan.confidence}%: ${
      plan.stake >= 6
        ? 'повышенная ставка — совпадение формы, матч-апа и ценности кэфа'
        : plan.stake >= 4
          ? 'средняя ставка — перевес есть, но риски матча не позволяют ставить максимум'
          : 'осторожная ставка — перевес тонкий, размер ограничен риском'
    }.`,
  }
}

/** Приложить разбор логики к прогнозу звезды (tennis) и сохранить в БД */
async function attachStarLogic(betId: string, m: RealMatchDto, plan: BetPlan): Promise<void> {
  try {
    const logic = (await llmStarLogic(m, plan)) ?? heuristicStarLogic(m, plan)
    await db.bet.update({ where: { id: betId }, data: { starLogic: JSON.stringify(logic) } })
  } catch (e) {
    console.error('[real-bets] attachStarLogic error:', e)
  }
}

/** Замок на globalThis: параллельные тики не должны дублировать LLM-вызов */
const globalForStar = globalThis as unknown as { __starLogicInflight?: Promise<boolean> | null }

/** Добор разбора для уже созданного прогноза звезды (до Task 37 без starLogic):
 *  ближайший pending-теннис без разбора → генерируем и сохраняем */
export function ensureStarLogic(): Promise<boolean> {
  const existing = globalForStar.__starLogicInflight
  if (existing) return existing
  const p = (async () => {
    try {
      const bet = await db.bet.findFirst({
        where: {
          isRealMatch: true,
          status: 'pending',
          sport: 'tennis',
          matchDate: { gte: new Date(Date.now() - 60 * 60 * 1000) },
          OR: [{ starLogic: null }, { starLogic: '' }],
        },
        orderBy: { matchDate: 'asc' },
      })
      if (!bet) return false
      const m: RealMatchDto = {
        league: bet.league,
        time: '',
        status: 'upcoming',
        home: bet.homeTeam,
        away: bet.awayTeam,
      }
      const plan: BetPlan = {
        market: bet.market,
        selection: bet.selection,
        odds: bet.odds,
        confidence: bet.confidence,
        stake: bet.stake,
        analysis: bet.analysis,
      }
      await attachStarLogic(bet.id, m, plan)
      return true
    } catch (e) {
      console.error('[real-bets] ensureStarLogic error:', e)
      return false
    }
  })()
  globalForStar.__starLogicInflight = p
  void p.finally(() => {
    globalForStar.__starLogicInflight = null
  })
  return p
}

/* --------------------- Оценка реальных исходов ----------------------- */

interface ParsedScore {
  home: number
  away: number
  total: number
  display: string
  /** tennis: известна ли сумма геймов (полные сеты) — иначе тоталы не считаем */
  gamesKnown?: boolean
}

/** «2:1» → счёт; «6-4 3-6 7-5» → сеты (итог по сетам + сумма геймов);
 *  для тенниса «2:0»/«0:2» — счёт ПО СЕТАМ из веб-источников (геймы неизвестны) */
export function parseScore(score: string, sport: SportKey): ParsedScore | null {
  const s = score.trim()
  if (sport !== 'tennis') {
    const m = s.match(/^(\d+)\s*:\s*(\d+)$/)
    if (!m) return null
    const home = Number(m[1])
    const away = Number(m[2])
    return { home, away, total: home + away, display: `${home}:${away}` }
  }
  const sets = s.split(/\s+/).filter((x) => /^\d+-\d+$/.test(x))
  if (sets.length === 0) {
    // «Счет 0:2» из веб-сниппетов — счёт по сетам; геймы неизвестны,
    // тоталы по такой строке не считаются (gamesKnown=false)
    const m = s.match(/^(\d)\s*:\s*(\d)$/)
    if (m) {
      const home = Number(m[1])
      const away = Number(m[2])
      if (home <= 2 && away <= 2 && home + away >= 1) {
        return { home, away, total: 0, display: `${home}:${away} по сетам`, gamesKnown: false }
      }
    }
    return null
  }
  let home = 0
  let away = 0
  let games = 0
  for (const set of sets) {
    const [a, b] = set.split('-').map(Number)
    games += a + b
    if (a > b) home++
    else if (b > a) away++
  }
  return { home, away, total: games, display: `${s} (${home}:${away} по сетам)`, gamesKnown: true }
}

/** Оценка прогноза по реальному счёту: 'won' | 'lost' | null (не смогли) */
export function evaluateRealBet(
  bet: { sport: string; market: string; selection: string },
  score: string,
): { status: 'won' | 'lost'; note: string } | null {
  const sport = (bet.sport as SportKey) ?? 'football'
  const parsed = parseScore(score, sport)
  if (!parsed) return null

  const detected = detectKind(sport, `${bet.market} ${bet.selection}`)
  if (!detected) return null

  const { home, away, total, display } = parsed
  // Теннис: счёт известен только ПО СЕТАМ («2:1», без геймов) — тоталы
  // ГЕЙМОВ в таком случае не считаем. Тоталы/форы ПО СЕТАМ (Task 61)
  // считаются и по такому счёту: home/away — выигранные сеты в обоих форматах.
  if ((detected.kind === 'TB' || detected.kind === 'TM') && parsed.gamesKnown === false) return null
  let won: boolean | null = null
  let detail = ''

  switch (detected.kind) {
    case 'P1':
      won = home > away
      break
    case 'P2':
      won = away > home
      break
    case 'X':
      won = home === away
      break
    case 'TB':
      won = total > (detected.line ?? 0)
      detail = ` · тотал ${total} против линии ${detected.line}`
      break
    case 'TM':
      won = total < (detected.line ?? 0)
      detail = ` · тотал ${total} против линии ${detected.line}`
      break
    case 'BTTS':
      won = home > 0 && away > 0
      // Пометка должна отражать факт: при 1:0 «обе забили» — ложь
      detail = won ? ' · обе команды забили' : ' · забила только одна команда'
      break
    // Тоталы и форы ПО СЕТАМ (Task 61): для тенниса home/away — выигранные сеты
    case 'SETS_TB': {
      const sets = home + away
      won = sets > (detected.line ?? 2.5)
      detail = ` · сыграно сетов: ${sets} против линии ${detected.line}`
      break
    }
    case 'SETS_TM': {
      const sets = home + away
      won = sets < (detected.line ?? 2.5)
      detail = ` · сыграно сетов: ${sets} против линии ${detected.line}`
      break
    }
    case 'SETS_F1': {
      const line = detected.line ?? -1.5
      won = home + line - away > 0
      detail = ` · по сетам ${home}:${away}, фора первого игрока ${signedLine(line)}`
      break
    }
    case 'SETS_F2': {
      const line = detected.line ?? 1.5
      won = away + line - home > 0
      detail = ` · по сетам ${home}:${away}, фора второго игрока ${signedLine(line)}`
      break
    }
  }
  if (won === null) return null

  return {
    status: won ? 'won' : 'lost',
    note: `Реальный счёт ${display} — прогноз ${won ? 'сыграл' : 'не сыграл'}${detail}`,
  }
}

/* --------------------------- Генерация и БД -------------------------- */

/** Минимум pending-прогнозов в ленте (ниже — доливаем, в т.ч. из «завтра») */
const MIN_PENDING_FEED = 4

/** День генерации: 'today' — сегодняшнее расписание, 'tomorrow' — завтрашнее */
export type GenDay = 'today' | 'tomorrow'

/** Дата страницы расписания для дня генерации */
function genDateStr(day: GenDay): string {
  return day === 'tomorrow' ? mskTomorrowDateStr() : mskDateStr()
}

/**
 * Политика «звезды» (Task 34 → смягчена в Task 37): теннисный эксперт
 * (Мария Волкова) даёт РОВНО ОДИН прогноз в день. Турниры — ЛЮБЫЕ из
 * расписания (как было до Task 34): приоритет у топ-тура (ATP/WTA/Шлемы),
 * но при их отсутствии в сетке звезда может взять и меньший турнир —
 * читатель иногда имеет линию именно на такие. Защита от «призрачных»
 * матчей (заглушка 00:00, парные разряды) сохранена (Task 36).
 * Функция правит выборку кандидатов дня:
 *  - если pending-теннис на этот день уже есть — второй не создаём;
 *  - если нет — гарантированно вставляем лучший теннисный матч, даже
 *    сверх обычного слота ленты (звезда не остаётся без прогноза дня).
 */
async function applyStarPolicy(
  data: RealMatchesData,
  now: number,
  used: Set<string>,
  selected: SelectedMatch[],
): Promise<SelectedMatch[]> {
  // Сутки генерации по московскому календарю страницы расписания
  const dayStart = mskDateTimeToUtc(data.date, '00:00').getTime()
  const dayEnd = dayStart + 24 * 60 * 60 * 1000
  try {
    const starPending = await db.bet.count({
      where: {
        isRealMatch: true,
        status: 'pending',
        sport: 'tennis',
        matchDate: { gte: new Date(dayStart), lt: new Date(dayEnd) },
      },
    })
    if (starPending > 0) {
      return selected.filter((s) => s.sport !== 'tennis')
    }
    const star = bestTennisCandidate(data, now, used)
    if (star && !selected.some((s) => s.sport === 'tennis')) {
      return [...selected, star]
    }
    // Журнал для владельца: звезда осталась без прогноза — объясняем ПОЧЕМУ
    // (Task 54: «не загрузилась ставка от Марии» — причина была невидима)
    if (!star) {
      const all = data.sports.tennis ?? []
      const valid = all.filter(
        (m) => m.status === 'upcoming' && m.time !== '00:00' && !m.home.includes('/') && !m.away.includes('/'),
      )
      logWarnBg('real-bets', `«Звезда» (теннис) без прогноза дня: в сетке ${data.date} нет подходящих матчей`, {
        day: data.date,
        totalTennis: all.length,
        finished: all.filter((m) => m.status === 'finished').length,
        live: all.filter((m) => m.status === 'live').length,
        upcomingValid: valid.length,
        note:
          valid.length === 0
            ? 'Предстоящие теннисные матчи отсутствуют: сетка дня уже сыграна либо ещё не опубликована источником. Прогноз появится автоматически, когда расписание опубликуют.'
            : 'Подходящие матчи отсеяны фильтрами (время старта уже прошло).',
      })
    }
  } catch (e) {
    console.error('[real-bets] applyStarPolicy error:', e)
    logErrorBg('real-bets', 'Не удалось применить политику «звезды» (теннисный прогноз дня)', e, {
      day: data.date,
    })
  }
  return selected
}

async function generateRealBets(day: GenDay = 'today'): Promise<number> {
  const dateStr = genDateStr(day)
  let data = await withTimeout(getRealMatches(false, dateStr), 30_000)
  if (!data) {
    // Источник недоступен, а повторная загрузка не уложилась в лимит — лучше
    // сгенерировать прогнозы по последнему снимку расписания, чем оставить
    // ленту пустой (13.11: рефетч > 30 c → withTimeout → null → 0 пиков)
    data = getRealMatchesStale(dateStr)
    if (data) {
      logWarnBg('real-matches', `Генерация на ${dateStr} идёт по последнему снимку расписания — живая загрузка не уложилась в лимит`, {
        day,
        dateStr,
      })
    }
  }
  if (!data) return 0

  const now = Date.now()

  // Квота и дедуп — по МСК-суткам ГЕНЕРИРУЕМОГО дня (13.11: из-за утреннего
  // сбоя сети ленту заполнили «завтрашние» матчи, и генерация «сегодня»
  // получила пустой слот — хотя вечернее расписание было полно). Матч из
  // завтрашней сетки не должен занимать квоту сегодняшнего дня.
  const dayStartMs = mskDateTimeToUtc(data.date, '00:00').getTime()
  const dayEndMs = dayStartMs + 24 * 60 * 60 * 1000
  const existing = await db.bet.findMany({
    where: {
      isRealMatch: true,
      matchDate: { gte: new Date(dayStartMs), lt: new Date(dayEndMs) },
    },
    select: { homeTeam: true, awayTeam: true, status: true },
  })
  const used = new Set(existing.map((b) => `${b.homeTeam}|${b.awayTeam}`))
  // Ранее отклонённые матчи (skip/непрофильный рынок) тоже считаются
  // покрытыми: повторный анализ того же матча ничего не изменит
  for (const key of rejectedFor(data.date)) used.add(key)
  const pendingReal = existing.filter((b) => b.status === 'pending').length

  const selected = await applyStarPolicy(
    data,
    now,
    used,
    selectMatches(data, now, used).slice(0, Math.max(0, MAX_REAL_BETS - pendingReal)),
  )
  if (selected.length === 0) return 0

  const tips = await llmPredictions(selected)
  const tipsters = await db.tipster.findMany({
    orderBy: { createdAt: 'asc' },
    select: { id: true, sport: true },
  })
  if (tipsters.length === 0) return 0

  let created = 0
  let skipped = 0
  for (let i = 0; i < selected.length; i++) {
    const sm = selected[i]
    const tip = tips.get(i + 1)

    // Честный пропуск LLM (футбол/баскетбол, стратегия 21.11): ни один
    // профильный рынок не выглядит надёжным — прогноза на матч не будет.
    // Запоминаем отклонение, чтобы не анализировать матч повторно.
    // Хоккей и теннис skip не разрешён — там прогноз обязателен
    const canSkip = sm.sport === 'football' || sm.sport === 'basketball'
    if (canSkip && tip?.skip) {
      rejectPair(data.date, sm.m.home, sm.m.away)
      skipped++
      continue
    }

    const rand = mulberry32(hashStr(`${data.date}|${sm.m.home}|${sm.m.away}`))
    const plan = buildPlan(sm.sport, sm.m, tip, rand)

    // ПРОФИЛЬНЫЙ ФИЛЬТР (стратегия 21.11): футбол — только ОЗ и ТБ 2.5,
    // баскетбол — только тоталы. Непрофильный рынок (LLM ослушался или
    // эвристика) → матч честно пропускаем, а не подменяем рынок наугад
    const detectedPlan = detectKind(sm.sport, `${plan.market} ${plan.selection}`)
    if (!detectedPlan || !marketAllowed(sm.sport, detectedPlan.kind, detectedPlan.line)) {
      rejectPair(data.date, sm.m.home, sm.m.away)
      skipped++
      continue
    }

    // Профильный аналитик вида спорта (fallback — любой)
    const specialists = tipsters.filter((t) => t.sport === sm.sport)
    const pool = specialists.length > 0 ? specialists : tipsters
    const tipsterId = pool[i % pool.length].id

    // Защита от дублей (Task 36): параллельные генерации успевали записать
    // один матч до 6 раз (каждый инстанс модуля видел свой genInflight).
    // Замок на globalThis закрывает основной путь, а эта проверка прямо
    // перед записью — страховка от любых оставшихся гонок (вкл. межпроцессные)
    const dup = await db.bet.findFirst({
      where: {
        homeTeam: sm.m.home,
        awayTeam: sm.m.away,
        matchDate: new Date(sm.start),
        status: 'pending',
      },
      select: { id: true },
    })
    if (dup) continue

    const rec = await db.bet.create({
      data: {
        sport: sm.sport,
        league: sm.m.league,
        homeTeam: sm.m.home,
        awayTeam: sm.m.away,
        matchDate: new Date(sm.start),
        market: plan.market,
        selection: plan.selection,
        odds: plan.odds,
        stake: plan.stake,
        confidence: plan.confidence,
        analysis: plan.analysis,
        status: 'pending',
        resultNote: null,
        isRealMatch: true,
        isBetOfDay: false,
        tipsterId,
      },
    })
    created++

    // Теннисный прогноз дня = прогноз «звезды» (Мария Волкова — единственный
    // теннисный аналитик): сразу прикладываем подробный разбор её логики
    // (тезис, факторы за/против, сценарий, риски, размер ставки) — Task 37
    if (sm.sport === 'tennis') {
      await attachStarLogic(rec.id, sm.m, plan)
    }
  }

  if (created > 0) {
    // Честность: сегодняшние демо-прогнозы убираем — лента строится на реальных матчах
    await purgeDemoPendingToday()
    await promoteBestRealBet()
  }

  // Журнал для владельца: сколько матчей отсеял профильный фильтр —
  // «меньше прогнозов, но только наша фишка» должно быть видимым
  if (skipped > 0) {
    logInfoBg(
      'real-bets',
      `Профильный фильтр (${data.date}): создано ${created}, отсеяно ${skipped} — футбол только ОЗ/ТБ 2.5, баскетбол только тоталы`,
      { day, dateStr: data.date, created, skipped },
    )
  }
  return created
}

/** Удаление сегодняшних pending-демо-прогнозов (лента — только реальные матчи) */
export async function purgeDemoPendingToday(): Promise<void> {
  const start = startOfLocalDay()
  await db.bet.deleteMany({
    where: { isRealMatch: false, status: 'pending', matchDate: { gte: start } },
  })
}

/** Лучший реальный прогноз → «Ставка дня»: сегодня в приоритете, вечером —
 *  завтрашний, чтобы хиро-блок не пустовал после расчёта всех матчей дня.
 *  Правило редакции: кэф «Ставки дня» — не ниже 1.50 (наш и рыночный). */
async function promoteBestRealBet(): Promise<void> {
  const start = startOfLocalDay()
  const end = new Date(start.getTime() + 48 * 60 * 60 * 1000)

  const candidates = await db.bet.findMany({
    where: { isRealMatch: true, status: 'pending', matchDate: { gte: start, lt: end } },
  })
  if (candidates.length === 0) return

  // Ставкой дня приоритетно становится сегодняшний матч; если сегодня
  // предстоящих не осталось — лучший из завтрашних
  const dayEnd = start.getTime() + 24 * 60 * 60 * 1000
  const todayCands = candidates.filter((c) => c.matchDate.getTime() < dayEnd)

  // ПРАВИЛО КЭФА (≥ 1.50): сначала — подходящие по кэфу сегодня, затем —
  // подходящие из завтра. Совсем подходящих нет — лучший из любых,
  // чтобы hero не пустовал (лучше низкий кэф, чем пустая главная ставка).
  const eligibleToday = todayCands.filter(isBodEligible)
  const eligibleAll = candidates.filter(isBodEligible)
  let pool =
    eligibleToday.length > 0
      ? eligibleToday
      : eligibleAll.length > 0
        ? eligibleAll
        : todayCands.length > 0
          ? todayCands
          : candidates
  pool = [...pool]
  // Рейтинг Task 64: уверенность + поправки по фактической доходности
  // истории (чистая уверенность калибрована плохо — см. bod-rules.ts)
  pool.sort(
    (a, b) => bodRankScore(b) - bodRankScore(a) || a.matchDate.getTime() - b.matchDate.getTime(),
  )
  const best = pool[0]

  // Снимаем флаг только с АКТИВНЫХ ставок дня: рассчитанные (исторические)
  // BOD сохраняют isBetOfDay — по ним копится статистика «Ставки дня».
  await db.bet.updateMany({
    where: { isBetOfDay: true, status: 'pending', NOT: { id: best.id } },
    data: { isBetOfDay: false },
  })
  await db.bet.update({ where: { id: best.id }, data: { isBetOfDay: true } })
}

/** «Ставка дня» всегда живая И проходит порог кэфа: если текущая
 *  рассчитана/отсутствует/ниже 1.50 — продвигаем лучший подходящий
 *  предстоящий прогноз (сегодня → завтра). Активной считается только
 *  РЕАЛЬНАЯ ставка дня: демо-флаг не блокирует ротацию — выдуманный
 *  матч не может занимать hero. */
export async function rotateBetOfDay(): Promise<void> {
  const start = startOfLocalDay()
  const end = new Date(start.getTime() + 48 * 60 * 60 * 1000)
  const active = await db.bet.findFirst({
    where: {
      isBetOfDay: true,
      status: 'pending',
      isRealMatch: true,
      matchDate: { gte: start, lt: end },
    },
  })
  if (active && isBodEligible(active)) return
  await promoteBestRealBet()
}

/* --------- Восстановление истории «Ставки дня» (ретро-флаги) ---------- */

let lastBodBackfill = 0
const BOD_BACKFILL_THROTTLE_MS = 10 * 60_000

/**
 * Ретро-восстановление флагов «Ставки дня» по прошедшим дням: раньше промоут
 * снимал isBetOfDay со ВСЕХ ставок, из-за чего история формата не накапливалась.
 * Для каждого прошедшего дня без флага помечаем лучший прогноз дня
 * (макс. уверенность, при равенстве — более ранний матч). Идемпотентно,
 * сегодня не трогаем (у него свой живой BOD), троттл 10 минут.
 */
export async function backfillBetOfDayFlags(): Promise<void> {
  const ts = Date.now()
  if (ts - lastBodBackfill < BOD_BACKFILL_THROTTLE_MS) return
  lastBodBackfill = ts
  try {
    const start = startOfLocalDay()
    const pastBets = await db.bet.findMany({
      where: { isRealMatch: true, matchDate: { lt: start } },
    })
    if (pastBets.length === 0) return
    const dayKey = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const byDay = new Map<string, typeof pastBets>()
    for (const b of pastBets) {
      const key = dayKey(startOfLocalDay(b.matchDate))
      const list = byDay.get(key)
      if (list) list.push(b)
      else byDay.set(key, [b])
    }
    for (const dayBets of byDay.values()) {
      if (dayBets.some((b) => b.isBetOfDay)) continue // флаг дня уже есть
      const sorted = [...dayBets].sort(
        (a, b) =>
          bodRankScore(b) - bodRankScore(a) ||
          a.matchDate.getTime() - b.matchDate.getTime(),
      )
      // Правило кэфа ≥ 1.50 действует и на ретро-дни: «ставкой дня» помечаем
      // лучший ПОДХОДЯЩИЙ прогноз (фолбэк — просто лучший, чтобы день не терял флаг)
      const best = sorted.find(isBodEligible) ?? sorted[0]
      if (best) {
        await db.bet.update({ where: { id: best.id }, data: { isBetOfDay: true } })
      }
    }
  } catch (e) {
    lastBodBackfill = 0 // сброс: повторим на следующем тике
    console.error('[real-bets] backfillBetOfDayFlags error:', e)
  }
}

/* ------------- Запасной расчёт по веб-поиску (матчи вне расписания) ------------- */

/** Матчи вне расписания источника (например, ATP Challenger): расписание их
 *  не покрывает — раньше такие ставки слепо уходили в возврат через 6 часов.
 *  Теперь: > 6ч — пробуем найти счёт веб-поиском; > 48ч без результата —
 *  «мягкий» возврат (ретро-расчёт доискивает счёт ещё 7 дней). Дедлайн
 *  поднят с 24ч: поисковик индексирует малые лиги с опозданием — счёт
 *  ЦСК ВВС 3:2 за 23.11 существовал, но появился в индексе ПОЗЖЕ суток
 *  (инцидент 25.11, жалоба владельца «рассчитывайте при первой возможности»). */
const WEB_SETTLE_MIN_AGE_MS = 6 * 60 * 60 * 1000
const WEB_SETTLE_VOID_AFTER_MS = 48 * 60 * 60 * 1000
/** Ретрай поиска по конкретной ставке — не чаще чем раз в 30 минут */
const WEB_SETTLE_RETRY_MS = 30 * 60 * 1000
/** Максимум web-расчётов за один тик обслуживания (вежливость к поиску);
 *  каждый расчёт пробует до 4 формулировок запроса с ранним выходом */
const WEB_SETTLE_BUDGET = 6

const webSettleLastAttempt = new Map<string, number>()

/** «Люка Кастелнуово (Швейцария)» → стем «кастелн» — сопоставим с «Кастельнуово Л»,
 *  переживает русские склонения («Ивашко» → «Ивашка») и вариации е/э/ё
 *  («Тэйлор Фритц» находится на страницах, где его пишут «Тейлор») */
function nameStem(fullName: string): string {
  const clean = fullName.replace(/\([^)]*\)/g, ' ').trim()
  const words = clean.split(/\s+/).filter((w) => w.length >= 5)
  const longest = words.sort((a, b) => b.length - a.length)[0] ?? clean.split(/\s+/)[0] ?? ''
  return normalizeRu(longest.toLowerCase()).slice(0, 6)
}

/** Единые «поисковые» буквы: э и ѐ — это е (Тэйлор/Тейлор, Пётр/Петр) */
function normalizeRu(s: string): string {
  return s.replace(/[ёэ]/g, 'е')
}

interface WebScoreHit {
  score: string
  source: string
}

/** Счёт из чужого/старого матча: прямо перед цифрами упоминается год,
 *  отличный от года нашего матча (напр. «в 2018 году … 6:1») — такой
 *  счёт к сегодняшнему матчу не относится, не принимаем его.
 */
function contextHasForeignYear(raw: string, scoreIndex: number, matchYear: number): boolean {
  const ctx = raw.slice(Math.max(0, scoreIndex - 90), scoreIndex)
  for (const m of ctx.matchAll(/((?:19|20)\d{2})/g)) {
    if (Number(m[1]) !== matchYear) return true
  }
  return false
}

/** «Адриан Маннарино (Франция)» → «Адриан Маннарино»: страна/сеед в скобках
 *  только мешают поисковику — в выдаче игрока пишут без них */
function cleanNameForSearch(fullName: string): string {
  return fullName
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** «6-3» → «3-6»: разворот сета к порядку нашей карточки (в сниппете
 *  первым указан игрок страницы, а не наш «хозяин») */
function flipSetScore(part: string): string {
  const [a, b] = part.split('-')
  return `${b}-${a}`
}

/** Дата «27.02.2026» / «27.02.26» из сниппета в днях от даты матча (0 = тот же день) */
function snippetDateDaysApart(d: number, month: number, year: number, ref: Date): number {
  const y = year < 100 ? 2000 + year : year
  const t = Date.UTC(y, month - 1, d)
  const r = Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate())
  return Math.round(Math.abs(t - r) / 86_400_000)
}

/** Сниппет — страница истории личных встреч: ≥2 полные даты, отстоящие от
 *  нашего матча больше чем на сутки (живой отчёт столько посторонних дат
 *  не содержит). Инцидент 15.11 «Табило — Тиранте»: список «27.02.2026
 *  грунт 2:1 … 21.02.2026 грунт 1:2» проскочил мимо ключевых слов h2h,
 *  и счёт февральского матча зачёлся как сегодняшний. */
function looksLikeHistoryListing(raw: string, matchDate: Date): boolean {
  let foreign = 0
  for (const m of raw.matchAll(/(\d{1,2})\.(\d{1,2})\.(\d{2,4})/g)) {
    if (snippetDateDaysApart(Number(m[1]), Number(m[2]), Number(m[3]), matchDate) > 1) {
      foreign++
    }
  }
  return foreign >= 2
}

/** Набор стемов имени (слова ≥ 4 букв, нормализованные, первые 5 символов):
 *  «Ман. Юнайтед» → {юнайте}, «Манчестер Юнайтед» → {манче, юнайте} —
 *  пересекаются, хотя точные строки разные */
function nameStemSet(fullName: string): Set<string> {
  const clean = fullName.replace(/\([^)]*\)/g, ' ')
  const set = new Set<string>()
  for (const w of clean.split(/[\s.·-]+/)) {
    const n = normalizeRu(w.toLowerCase())
    if (n.length >= 4) set.add(n.slice(0, 5))
  }
  return set
}

/** Один и тот же матч в расписании? Инцидент 27.10: источник ПЕРЕИМЕНОВЫВАЕТ
 *  команды между живой страницей и архивом («Ман. Юнайтед» → «Манчестер
 *  Юнайтед») — точное сравнение фейлилось, матч «не находился», прогноз
 *  честно-ложно уходил в возврат. Теперь: точное совпадение ИЛИ пересечение
 *  стем-наборов ОБЕИХ команд (гости страхуют от «Ди Си Юнайтед»). */
function sameMatch(
  a: { home: string; away: string },
  b: { home: string; away: string },
): boolean {
  if (a.home === b.home && a.away === b.away) return true
  const ah = nameStemSet(a.home)
  const bh = nameStemSet(b.home)
  const homeHit = [...ah].some((s) => bh.has(s))
  if (!homeHit) return false
  const aa = nameStemSet(a.away)
  const ba = nameStemSet(b.away)
  return [...aa].some((s) => ba.has(s))
}

/** Поиск матча в списке расписания: сперва точное имя, затем нечёткое —
 *  и только если кандидат ЕДИНСТВЕННЫЙ (два «Спартак/Спартак-2» в один
 *  день — неоднозначно, безопаснее пропустить). */
function findMatchIn<
  T extends { home: string; away: string },
>(list: T[], home: string, away: string): T | null {
  const exact = list.find((x) => x.home === home && x.away === away)
  if (exact) return exact
  const fuzzy = list.filter((x) => sameMatch({ home, away }, x))
  return fuzzy.length === 1 ? fuzzy[0] : null
}

/** Полная дата (день.месяц.год / «Oct 25, 2026» / «27 октября 2019» / ISO) с ГОДОМ,
 *  отличным от года нашего матча: страница рассказывает о чужом (обычно
 *  старом) матче — её счёт нам не подходит. Инцидент 27.10: сниппет sports.ru
 *  о товарняке «МЮ – Борнмут 4:1» июля 2025-го едва не прошёл за итог матча
 *  25.10.2026; сниппет спорт-экспресс о «Штраубинг — Аугсбург 7:3» от 2019-го —
 *  та же ловушка. */
function hasForeignFullDate(raw: string, matchYear: number): boolean {
  const dateRes = [
    /\d{1,2}\.\d{1,2}\.\d{4}/g, // 25.10.2026 / 15.12.2025
    /\d{1,2}\/\d{1,2}\/\d{4}/g, // 29/11/2024
    /\d{4}-\d{2}-\d{2}/g, // 2026-10-25 (ISO)
    /\d{4}\/\d{2}\/\d{2}/g, // 2026/10/25
    /(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\s+\d{1,2},\s*\d{4}/gi, // Jul 30, 2025
    /\d{1,2}\s+(?:январ|феврал|март|апрел|ма[йя]|июн|июл|август|сентябр|октябр|ноябр|декабр)\w*\s+\d{4}/gi, // 27 октября 2019
  ]
  for (const re of dateRes) {
    for (const m of raw.matchAll(re)) {
      const y = m[0].match(/\d{4}/)
      if (y && Number(y[0]) !== matchYear) return true
    }
  }
  return false
}

/** Правдоподобный счёт для вида спорта: футбол ≤ 15, хоккей ≤ 20,
 *  баскетбол — обе команды 40–200 очков (фильтрует время «16:45»,
 *  даты «25.10» и мусорные обрывки) */
function plausibleScore(sport: string, a: number, b: number): boolean {
  if (sport === 'football') return a <= 15 && b <= 15
  if (sport === 'hockey') return a <= 20 && b <= 20
  if (sport === 'basketball') return a >= 40 && a <= 200 && b >= 40 && b <= 200
  return a <= 200 && b <= 200
}

/** Похоже на время начала, а не на счёт: «в 11:00», «17:00 МСК», «20:10 UTC».
 *  Реальные счёты 12:0+ в футболе/хоккее практически не встречаются. */
function looksLikeTime(
  raw: string,
  idx: number,
  len: number,
  a: number,
  b: number,
): boolean {
  if (b !== 0 || a < 9 || a > 23) return false
  const before = raw.slice(Math.max(0, idx - 3), idx).toLowerCase()
  const after = raw.slice(idx + len, idx + len + 6).toLowerCase()
  if (/в\s*$/.test(before)) return true // «начало в 11:00»
  if (/^\s*(мск|msk|utc|cet|cest)/.test(after)) return true // «20:10 UTC»
  return a >= 12 // голое «17:00» рядом с командами — почти наверняка время
}

/** Поиск счёта матча через web_search: заголовки и сниппеты результатов.
 *  Счёт принимается только из фрагмента, где упомянуты ОБЕ команды/игрока
 *  (по стемам) — защита от чужих счётов на странице выдачи.
 *  Экспортирована для одноразовых расчётных сценариев (инцидент 14.11:
 *  page_reader источника в rate-limit, аутентичный расчёт завис). */
/** Строка выдачи web_search (поля, что реально читаем) */
interface WebSearchItem {
  name: string
  snippet: string
  host_name: string
}

/** Один web_search-вызов: ошибки (пустая выдача 422 «No search results»,
 *  429, таймаут) НЕ бросаем наружу — возвращаем как outcome, вызывающий
 *  код решает, пробовать ли следующую формулировку */
async function webSearchOnce(
  zai: ZAI,
  query: string,
): Promise<{ results: WebSearchItem[]; error?: string }> {
  try {
    const results = await withTimeout(
      zai.functions.invoke('web_search', { query, num: 6, recency_days: 10 }) as Promise<
        WebSearchItem[]
      >,
      15_000,
    )
    return { results: Array.isArray(results) ? results : [] }
  } catch (e) {
    return { results: [], error: e instanceof Error ? e.message : String(e) }
  }
}

/* ---- Звуковые скелеты имён: латинская выдача ≡ кириллическая карточка ---- */

/** Латиница → кириллические фонетические эквиваленты (c→к, w→в, z→ц) */
const LATIN_PHONETIC: Record<string, string> = {
  a: 'а', b: 'б', c: 'к', d: 'д', e: 'е', f: 'ф', g: 'г', h: 'х', i: 'и',
  j: 'дж', k: 'к', l: 'л', m: 'м', n: 'н', o: 'о', p: 'п', q: 'к', r: 'р',
  s: 'с', t: 'т', u: 'у', v: 'в', w: 'в', x: 'кс', y: 'й', z: 'ц',
}
/** Диграфы обрабатываем раньше одиночных букв */
const LATIN_DIGRAPHS: Array<[string, string]> = [
  ['ch', 'ч'], ['sh', 'ш'], ['ts', 'ц'], ['th', 'т'], ['ph', 'ф'], ['kh', 'х'], ['ck', 'к'],
]
/** Гласные и мягкие знаки не входят в скелет */
const SKELETON_DROP = /[аеёиоуыэюяйьъ]/g

/** Звуковой скелет слова: латиница транслитерируется фонетически, гласные
 *  отбрасываются — «McDonald» и «Макдональд» дают один скелет «мкднлд»,
 *  «Staeheli» и «Стахели» — «стхл». Счёт тенниса в выдаче часто на
 *  латинице («Niels McDonald vs Luca Staeheli… 6-3 6-4») — без скелетов
 *  такие страницы отсекал кириллический стем-гейт (инцидент 25.11). */
function soundSkeleton(word: string): string {
  const w = normalizeRu(word.toLowerCase())
  let ru = ''
  let i = 0
  while (i < w.length) {
    const two = w.slice(i, i + 2)
    const digraph = LATIN_DIGRAPHS.find(([t]) => t === two)
    if (digraph) {
      ru += digraph[1]
      i += 2
      continue
    }
    ru += LATIN_PHONETIC[w[i]] ?? w[i]
    i++
  }
  return ru.replace(SKELETON_DROP, '').replace(/[^а-я]/g, '')
}

/** Скелет «фамилии» карточки — самого длинного токена имени; null, если
 *  скелет слишком короток (сверка неприменима) */
function nameSkeleton(fullName: string): string | null {
  const words = fullName.replace(/\([^)]*\)/g, ' ').split(/\s+/).filter(Boolean)
  const longest = words.sort((a, b) => b.length - a.length)[0] ?? ''
  const s = soundSkeleton(longest)
  return s.length >= 3 ? s : null
}

/** Скелеты «близки»: точное совпадение или одна правка (замена согласной —
 *  z в испанских фамилиях звучит как с: «Alcaraz»→«лкрц» против
 *  «Алькарас»→«лкрс»; вставка/удаление). Только для скелетов ≥4 символов. */
function skeletonClose(a: string, b: string): boolean {
  if (a === b) return true
  if (a.length < 4 || b.length < 4) return false
  if (Math.abs(a.length - b.length) > 1) return false
  if (a.length === b.length) {
    let diff = 0
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i] && ++diff > 1) return false
    }
    return true
  }
  const [short, long] = a.length < b.length ? [a, b] : [b, a]
  let i = 0
  let j = 0
  let skipped = false
  while (i < short.length && j < long.length) {
    if (short[i] === long[j]) {
      i++
      j++
    } else {
      if (skipped) return false
      skipped = true
      j++
    }
  }
  return true
}

/** Оба имени карточки есть в тексте по скелетам токенов? (гейт-фолбэк
 *  для латинской выдачи, когда кириллических стемов в тексте нет) */
function textHasBothNameSkeletons(text: string, home: string, away: string): boolean {
  const h = nameSkeleton(home)
  const a = nameSkeleton(away)
  if (!h || !a) return false
  const tokens = text.split(/[^a-zа-яё]+/).filter((w) => w.length >= 3)
  const skeletons = tokens.map(soundSkeleton)
  return skeletons.some((s) => skeletonClose(s, h)) && skeletons.some((s) => skeletonClose(s, a))
}

const LEAGUE_HINT_STOP = new Set([
  'olimpbet', 'fonbet', 'чемпионат', 'чемпионата', 'чемпионату', 'регулярный',
  'регулярного', 'женщины', 'мужчины', 'atp', 'wta', 'itf', 'nitto',
])

/** Короткая лиговая подпись для запроса: скобки и титульный мусор в
 *  сторону, остаются опорные токены — «Olimpbet ВХЛ. Регулярный чемпионат»
 *  → «вхл», «ATP Challenger: Keio Challenger (Йокогама)» → «challenger keio» */
function leagueHint(league: string): string {
  const tokens = league
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[.:·]/g, ' ')
    .split(/\s+/)
    .map((w) => normalizeRu(w.toLowerCase()))
    .filter((w) => w.length >= 2 && !LEAGUE_HINT_STOP.has(w))
  return [...new Set(tokens)].slice(0, 3).join(' ')
}

/** Формулировки запроса для доиска счёта — по очереди до первого счёта.
 *  Одна формулировка не покрывает все случаи (инцидент 25.11 «ЦСК ВВС»:
 *  счёт 3:2 существовал в индексе, но единственный вариант запроса его не
 *  находил): дата в запросе иногда опустошает выдачу (422), малые лиги
 *  ищутся с лигой в запросе, отложенные матчи — без даты вовсе. */
function buildScoreQueries(bet: {
  homeTeam: string
  awayTeam: string
  matchDate: Date
  league?: string
}): string[] {
  const home = cleanNameForSearch(bet.homeTeam)
  const away = cleanNameForSearch(bet.awayTeam)
  const d = bet.matchDate
  const day = String(d.getUTCDate()).padStart(2, '0')
  const month = String(d.getUTCMonth() + 1).padStart(2, '0')
  // Год в запросе НЕ указываем: год «виртуального» календаря сайта в индексе
  // поисковика не существует — из-за него выдача обнулялась. Свежесть
  // обеспечивает recency_days, дату оставляем день.месяц для фильтра.
  const queries = [
    `${home} — ${away} итог матча счёт ${day}.${month}`,
    `${home} ${away} итог матча`,
  ]
  const hint = leagueHint(bet.league ?? '')
  if (hint) {
    queries.push(`${home} ${away} ${hint} счёт`, `${home} ${away} ${hint} результат`)
  }
  return [...new Set(queries)]
}

/** Доиск счёта матча веб-поиском: несколько формулировок запроса, счёт
 *  берём из первой выдачи, где он распознался. */
export async function searchScoreViaWeb(bet: {
  homeTeam: string
  awayTeam: string
  sport: string
  matchDate: Date
  market: string
  selection: string
  league?: string
}): Promise<WebScoreHit | null> {
  try {
    let zai = await getZai()
    for (const query of buildScoreQueries(bet)) {
      let outcome = await webSearchOnce(zai, query)
      // Протухший токен долгоживущего клиента (инцидент 14.11) — пересоздаём
      // SDK и повторяем запрос свежим экземпляром
      if (outcome.error && isStaleTokenError(outcome.error)) {
        zai = await resetZai()
        outcome = await webSearchOnce(zai, query)
      }
      if (outcome.results.length === 0) continue
      const hit = parseScoreFromResults(bet, outcome.results)
      if (hit) return hit
    }
    return null
  } catch {
    return null
  }
}

/** Разбор счёта из поисковой выдачи (исторически — тело searchScoreViaWeb):
 *  фильтры превью/h2h/чужого года/истории личных встреч + три формата
 *  счёта (сеты тенниса, «X:Y», «X-Y»). Гейт имён расширен скелетной
 *  сверкой для латинской выдачи. */
function parseScoreFromResults(
  bet: {
    homeTeam: string
    awayTeam: string
    sport: string
    matchDate: Date
    market: string
    selection: string
  },
  results: WebSearchItem[],
): WebScoreHit | null {
  const homeStem = nameStem(bet.homeTeam)
  const awayStem = nameStem(bet.awayTeam)
  const isTennis = bet.sport === 'tennis'
  // Тотал ГЕЙМОВ требует полной последовательности сетов — «0:2» по сетам
  // не подходит. Тоталы/форы ПО СЕТАМ (Task 61) считаются и по «2:1»:
  // число сетов известно и из такого счёта.
  const needsGames = isTennis && /геймов/i.test(`${bet.market} ${bet.selection}`)
  const matchYear = bet.matchDate.getUTCFullYear()

  for (const r of results) {
    // Стемы с нормализацией е/э/ё — «Тэйлор» в расписании = «Тейлор» в выдаче;
    // латинская выдача (счёт тенниса часто на латинице) — скелетная сверка
    const text = normalizeRu(`${r.name} ${r.snippet ?? ''}`.toLowerCase())
    if (!text.includes(homeStem) || !text.includes(awayStem)) {
      if (!textHasBothNameSkeletons(text, bet.homeTeam, bet.awayTeam)) continue
    }
    const raw = `${r.name} ${r.snippet ?? ''}`

    // Превью/прогноз-статьи часто содержат счёт из ИСТОРИИ личных встреч
    // («в 2018 году Таппара разгромила Сторхамар 6:1») — с ними счёт
    // не совпадает с сегодняшним матчем. Такие страницы пропускаем.
    if (
      /прогноз на матч|прогноз и ставк|head-to-head|\bh2h\b|истори\w* встреч|личны\w* встреч/i.test(
        raw,
      )
    ) {
      continue
    }

    // Страница датирует материал полной датой с ЧУЖИМ годом — она
    // рассказывает о старом матче этих же соперников, счёт не наш
    if (hasForeignFullDate(raw, matchYear)) continue

    // История личных встреч списком дат (см. looksLikeHistoryListing) —
    // теннисные h2h-страницы проскакивают мимо ключевых слов выше
    if (isTennis && looksLikeHistoryListing(raw, bet.matchDate)) continue

    // Инцидент 15.11 («Соболенко — Свитолина», «Табило — Тиранте»):
    // теннисные сниппеты пишут счёт в порядке имён СТРАНИЦЫ, а не нашей
    // карточки — заголовки часто ведут победителем («Свитолина выбила
    // Соболенко… 6-3, 3-6, 6-1»). Чьё имя в тексте первое, тому и первое
    // число; если это наша гостья — разворачиваем счёт к карточке.
    // Для латиницы (кириллических стемов в тексте нет) позиции имён ищем
    // по звуковым скелетам токенов
    let homePos = text.indexOf(homeStem)
    let awayPos = text.indexOf(awayStem)
    if (homePos === -1 || awayPos === -1) {
      const h = nameSkeleton(bet.homeTeam)
      const a = nameSkeleton(bet.awayTeam)
      if (h && a) {
        for (const token of text.split(/[^a-zа-яё]+/)) {
          const s = soundSkeleton(token)
          if (s.length >= 3 && homePos === -1 && skeletonClose(s, h)) {
            homePos = text.indexOf(token)
          } else if (s.length >= 3 && awayPos === -1 && skeletonClose(s, a)) {
            awayPos = text.indexOf(token)
          }
          if (homePos !== -1 && awayPos !== -1) break
        }
      }
    }
    const awayListedFirst =
      isTennis && homePos !== -1 && awayPos !== -1 && awayPos < homePos

    // 1) Теннис: полная последовательность сетов «4-6 6-2 6-1» (или через
    //    двоеточия «6:3, 3:6, 6:1» — формат sports.kz); порядок — страницы
    if (isTennis) {
      const sets = raw.match(
        /(\d{1,2}[-:]\d{1,2})[,\s]+(\d{1,2}[-:]\d{1,2})(?:[,\s]+(\d{1,2}[-:]\d{1,2}))?/,
      )
      if (sets && !contextHasForeignYear(raw, sets.index ?? 0, matchYear)) {
        const parts = sets[0]
          .split(/[\s,]+/)
          .filter((p) => /^\d{1,2}[-:]\d{1,2}$/.test(p))
          .map((p) => p.replace(':', '-'))
        const sane = parts.every((p) => {
          const [a, b] = p.split('-').map(Number)
          return a <= 7 && b <= 7 && a !== b
        })
        if (parts.length >= 2 && sane) {
          const oriented = awayListedFirst ? parts.map(flipSetScore) : parts
          return { score: oriented.join(' '), source: r.host_name }
        }
      }
    }

    // 2) Счёт «X:Y» — для тенниса (не-тотал) это счёт ПО СЕТАМ
    const m = raw.match(/(\d{1,3})\s*:\s*(\d{1,3})/)
    if (m && !contextHasForeignYear(raw, m.index ?? 0, matchYear)) {
      const a = Number(m[1])
      const b = Number(m[2])
      if (isTennis) {
        if (!needsGames && a <= 2 && b <= 2 && a + b >= 1) {
          // Порядок имён страницы: если первой указана гостья — счёт
          // сниппета разворачиваем (инцидент 15.11, см. awayListedFirst)
          return {
            score: awayListedFirst ? `${b}:${a}` : `${a}:${b}`,
            source: r.host_name,
          }
        }
      } else if (
        plausibleScore(bet.sport, a, b) &&
        !looksLikeTime(raw, m.index ?? 0, m[0].length, a, b)
      ) {
        // Санити по виду спорта + фильтр «времени начала» (16:45, 17:00 МСК).
        // Баскетбол: обе команды 40+ очков — обрывки вроде «17:0» (спурт)
        // не итог (инцидент 24.10: «Галатасарай — Страсбур 17:0» из sofascore)
        return { score: `${a}:${b}`, source: r.host_name }
      }
    }

    // 3) Счёт через дефис «2-4» / «58 - 52» — формат flashscore/aiscore
    //    (для тенниса дефис — это уже разобранные выше сеты)
    if (!isTennis) {
      const d = raw.match(/(^|[^\d:])(\d{1,2})\s*[-–]\s*(\d{1,3})(?=[^\d:]|$)/)
      if (d && !contextHasForeignYear(raw, d.index + d[1].length, matchYear)) {
        const a = Number(d[2])
        const b = Number(d[3])
        // Санити тот же: отсекает фрагменты дат «10-25», «25-10» и счёты
        // не-итогового формата (кроме баскетбола, где обе команды 40+)
        if (plausibleScore(bet.sport, a, b)) {
          return { score: `${a}:${b}`, source: r.host_name }
        }
      }
    }
  }
  return null
}


/* ----------------------- Расчёт по реальным счётам ------------------- */

/** Авто-расчёт real-прогнозов: статус/счёт берём из живого расписания */
export async function resolveRealBets(): Promise<void> {
  const now = new Date()
  const due = await db.bet.findMany({
    where: { isRealMatch: true, status: 'pending', matchDate: { lt: now } },
  })
  if (due.length === 0) return

  const dateCache = new Map<string, RealMatchesData>()
  let updated = 0
  let webBudget = WEB_SETTLE_BUDGET

  for (const bet of due) {
    const dateStr = mskDateOf(bet.matchDate.getTime())
    let data = dateCache.get(dateStr) ?? null
    if (!data) {
      data = (await withTimeout(getRealMatches(false, dateStr), 25_000)) ?? getRealMatchesStale(dateStr) ?? null
      if (!data) continue
      dateCache.set(dateStr, data)
    }

    const list = data.sports[bet.sport as SportKey] ?? []
    const m = findMatchIn(list, bet.homeTeam, bet.awayTeam)
    const ageMs = Date.now() - bet.matchDate.getTime()

    if (!m) {
      if (ageMs > WEB_SETTLE_VOID_AFTER_MS) {
        await db.bet.update({
          where: { id: bet.id },
          data: { status: 'void', resultNote: 'Матч не найден ни в расписании, ни в веб-поиске — возврат' },
        })
        updated++
        continue
      }
      // Запасной путь: матч мог пройти вне расписания источника (ATP Challenger и т.п.)
      if (
        ageMs > WEB_SETTLE_MIN_AGE_MS &&
        webBudget > 0 &&
        Date.now() - (webSettleLastAttempt.get(bet.id) ?? 0) > WEB_SETTLE_RETRY_MS
      ) {
        webSettleLastAttempt.set(bet.id, Date.now())
        webBudget--
        const hit = await searchScoreViaWeb(bet)
        if (hit) {
          const verdict = evaluateRealBet(bet, hit.score)
          if (verdict) {
            await db.bet.update({
              where: { id: bet.id },
              data: {
                status: verdict.status,
                resultNote: `${verdict.note} · счёт по данным веб-поиска (${hit.source})`,
              },
            })
            updated++
            continue
          }
        }
      }
      continue
    }

    if (m.status === 'canceled') {
      await db.bet.update({
        where: { id: bet.id },
        data: { status: 'void', resultNote: 'Матч отменён — возврат' },
      })
      updated++
      continue
    }

    if (m.status === 'finished') {
      // Расписание знает итог: считаем по его счёту (для тенниса — по сетам)
      const verdict = m.score ? evaluateRealBet(bet, m.score) : null
      if (verdict) {
        await db.bet.update({
          where: { id: bet.id },
          data: { status: verdict.status, resultNote: verdict.note },
        })
        updated++
        continue
      }

      // Счёт не спарсился (расписание отдаёт «завершён» без деталей):
      // раньше такая ставка ВЕЧНО висела в «в игре». Теперь — веб-поиск,
      // а спустя 24ч без результата — честный возврат.
      if (
        ageMs > WEB_SETTLE_MIN_AGE_MS &&
        webBudget > 0 &&
        Date.now() - (webSettleLastAttempt.get(bet.id) ?? 0) > WEB_SETTLE_RETRY_MS
      ) {
        webSettleLastAttempt.set(bet.id, Date.now())
        webBudget--
        const hit = await searchScoreViaWeb(bet)
        if (hit) {
          const webVerdict = evaluateRealBet(bet, hit.score)
          if (webVerdict) {
            await db.bet.update({
              where: { id: bet.id },
              data: {
                status: webVerdict.status,
                resultNote: `${webVerdict.note} · счёт по данным веб-поиска (${hit.source})`,
              },
            })
            updated++
            continue
          }
        }
      }
      if (ageMs > WEB_SETTLE_VOID_AFTER_MS) {
        await db.bet.update({
          where: { id: bet.id },
          data: { status: 'void', resultNote: 'Итог матча недоступен — возврат' },
        })
        updated++
      }
      continue
    }
    // live / upcoming (расписание отстаёт) — ждём следующего тика.
    // Страховка: матч «не начался» спустя 12 часов после заявленного старта —
    // вероятно, отложен без обновления статуса, «мягкий» возврат — счёт
    // доищет ретро-расчёт (Макдональд — Стахели был перенесён на день
    // позже и всё-таки прошёл — инцидент 25.11, жалоба владельца)
    if (m.status === 'upcoming' && ageMs > 12 * 60 * 60 * 1000) {
      await db.bet.update({
        where: { id: bet.id },
        data: { status: 'void', resultNote: 'Матч не стартовал — возврат' },
      })
      updated++
    }
  }

  if (updated > 0) await recomputeTipsterCounters()
}

/* ------- Ретро-расчёт возвратов (просьбы 24.10 и 27.10) -------- */

/** Пометка «восстановлено из архива» — ретро-расчёт трогает такие возвраты */
const RESTORED_NOTE_PREFIX = 'Восстановлено из вечного архива'
/** «Мягкие» возвраты — итог на момент расчёта НЕ НАШЁЛСЯ (расписание не
 *  покрыло матч, поисковик ещё не проиндексировал, матч отложили). Это
 *  не окончательное решение — ретро-расчёт возвращается к ним и
 *  пересчитывает, когда счёт появляется. Жалоба 27.10: «у экспертов есть
 *  проигравшие прогнозы, которые оцениваются как возврат» — именно эти
 *  случаи. Настоящие возвраты («Матч отменён») неприкосновенны. */
const SOFT_VOID_PREFIXES = [
  'Матч не найден ни в расписании, ни в веб-поиске',
  'Итог матча недоступен',
  'Матч не стартовал',
] as const
/** Окно повторного веб-поиска итога: поисковик живёт ~10 дней назад */
const SOFT_VOID_WEB_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
/** Перерыв между веб-поисками по одному и тому же возврату (авто-режим) —
 *  «рассчитывайте при первой возможности» (владелец, 25.11): чаще, чем
 *  раньше, но по-прежнему вежливо (запросы последовательные, не пачкой) */
const RETRO_WEB_RETRY_MS = 20 * 60 * 1000
/** Бюджет веб-поиска за один запуск ретро-расчёта (вежливость к поисковику);
 *  каждый расчёт пробует до 4 формулировок запроса с ранним выходом */
const RETRO_WEB_BUDGET = 20
/** Троттл повторных запусков (кнопка + авто) — не чаще раза в 5 минут */
const RETRO_THROTTLE_MS = 5 * 60_000

const globalForRetro = globalThis as unknown as { __retroSettleLastRun?: number }
/** Когда последний раз искали счёт по конкретной ставке (авто-режим) */
const retroWebLastAttempt = new Map<string, number>()

export interface RetroSettleResult {
  /** Возвратов-кандидатов нашлось (архивных + «мягких» без итога) */
  processed: number
  /** Рассчитаны по реальным счётам: зашло / мимо */
  settled: number
  /** Остались возвратами — счёт найти не удалось */
  stayed: number
  /** Человекочитаемый итог по каждому матчу — для ответа владельцу */
  lines: string[]
}

/**
 * «Рассчитайте уцелевшие прогнозы» (владелец, 24.10) + «проигравшие числятся
 * возвратами» (владелец, 27.10). Пересчитывает по РЕАЛЬНЫМ счётам возвраты
 * двух родов:
 *  1) восстановленные из вечного архива (ночной сброс оборвал расчёт);
 *  2) «мягкие» — итог на момент расчёта не нашёлся (расписание не покрыло
 *     матч / поиск ещё не проиндексировал / матч отложили).
 * Путь к счёту: страница расписания за ту дату → запасной веб-поиск
 * (окно ~7 дней — дальше поисковик уже не отдаёт).
 * Настоящие возвраты («Матч отменён») не трогаем. Идемпотентно:
 * рассчитанный прогноз получает настоящий статус и выпадает из выборки.
 *
 * force=true — кнопка «Рассчитать возвраты»: все кандидаты, без троттлов.
 * force=false — авто-тик: только свежие (≤ 7 дней) + троттл веб-поиска
 * по каждой ставке — чтобы не долбить поисковик одними и теми же.
 */
export async function retroSettleRestoredVoids(force = false): Promise<RetroSettleResult> {
  const lastRun = globalForRetro.__retroSettleLastRun ?? 0
  if (!force && Date.now() - lastRun < RETRO_THROTTLE_MS) {
    return {
      processed: 0,
      settled: 0,
      stayed: 0,
      lines: ['Ретро-расчёт уже запускался меньше 5 минут назад — повторите чуть позже.'],
    }
  }
  globalForRetro.__retroSettleLastRun = Date.now()

  const voids = await db.bet.findMany({
    where: {
      status: 'void',
      OR: [
        { resultNote: { startsWith: RESTORED_NOTE_PREFIX } },
        ...SOFT_VOID_PREFIXES.map((p) => ({ resultNote: { startsWith: p } })),
      ],
      // авто-режим экономит запросы: старые возвраты — только кнопкой
      ...(force ? {} : { matchDate: { gte: new Date(Date.now() - SOFT_VOID_WEB_WINDOW_MS) } }),
    },
    // свежие сверху: у них самый высокий шанс найти счёт в поиске
    orderBy: { matchDate: 'desc' },
  })
  const res: RetroSettleResult = { processed: voids.length, settled: 0, stayed: 0, lines: [] }
  if (voids.length === 0) {
    res.lines.push('Подходящих возвратов не найдено — рассчитывать нечего.')
    return res
  }

  const dateCache = new Map<string, RealMatchesData | null>()
  let webBudget = RETRO_WEB_BUDGET
  const webWindowStart = Date.now() - SOFT_VOID_WEB_WINDOW_MS

  for (const bet of voids) {
    const dateStr = mskDateOf(bet.matchDate.getTime())
    if (!dateCache.has(dateStr)) {
      dateCache.set(
        dateStr,
        (await withTimeout(getRealMatches(false, dateStr), 25_000)) ?? null,
      )
    }
    const data = dateCache.get(dateStr) ?? null
    const list = data?.sports[bet.sport as SportKey] ?? []
    const m = findMatchIn(list, bet.homeTeam, bet.awayTeam)

    let verdict: { status: 'won' | 'lost'; note: string } | null = null
    let srcNote = ''
    if (m?.status === 'finished' && m.score) {
      // Расписание источника хранит архив дат: считаем по его счёту
      verdict = evaluateRealBet(bet, m.score)
    } else {
      // Матча нет на странице той даты — запасной веб-поиск счёта.
      // Только в пределах окна ~7 дней: глубже поисковик не отдаёт,
      // и не чаще раза в 45 минут по одной ставке в авто-режиме.
      const fresh = bet.matchDate.getTime() >= webWindowStart
      const retryOk =
        force || Date.now() - (retroWebLastAttempt.get(bet.id) ?? 0) > RETRO_WEB_RETRY_MS
      if (webBudget > 0 && fresh && retryOk) {
        retroWebLastAttempt.set(bet.id, Date.now())
        webBudget--
        const hit = await searchScoreViaWeb(bet)
        if (hit) {
          verdict = evaluateRealBet(bet, hit.score)
          srcNote = ` · счёт по данным веб-поиска (${hit.source})`
        }
      }
    }

    const label = `${bet.homeTeam} — ${bet.awayTeam}`
    if (verdict) {
      await db.bet.update({
        where: { id: bet.id },
        data: { status: verdict.status, resultNote: verdict.note + srcNote },
      })
      res.settled++
      res.lines.push(
        `${label} · ${verdict.status === 'won' ? 'зашёл ✅' : 'не зашёл ❌'} — ${verdict.note}${srcNote}`,
      )
    } else {
      res.stayed++
      res.lines.push(`${label} — реальный счёт не нашёлся, остаётся возвратом`)
    }
  }

  if (res.settled > 0) {
    await recomputeTipsterCounters()
    await syncBetArchive(true) // вечный архив запоминает настоящие итоги
    logInfoBg(
      'real-bets',
      `Ретро-расчёт возвратов: ${res.settled} из ${res.processed} прогнозов рассчитаны по реальным счётам`,
      { settled: res.settled, stayed: res.stayed },
    )
  }
  return res
}

/* ------------------------- Обслуживание (tick) ----------------------- */

/**
 * Живое состояние прогнозов: pending-ставки на уже начавшиеся матчи
 * обогащаются фазой («1-й тайм») и текущим счётом из кэша расписания.
 * Чтение неблокирующее: getRealMatchesCached молча обновляет кэш в фоне.
 */
export function collectLiveInfo<
  T extends {
    id: string
    sport: string
    homeTeam: string
    awayTeam: string
    status: string
    matchDate: Date
  },
>(bets: T[]): Record<string, { phase: string; score?: string | null }> {
  const out: Record<string, { phase: string; score?: string | null }> = {}
  const now = Date.now()
  const started = bets.filter((b) => b.status === 'pending' && b.matchDate.getTime() <= now)
  if (started.length === 0) return out

  const data = getRealMatchesCached()
  if (!data) {
    // Холодный кэш (перезапуск сервера): прогреваем в фоне — live-счёты
    // появятся со следующего опроса (клиент опрашивает каждые 60 с)
    void getRealMatches().catch(() => {})
    return out
  }

  for (const b of started) {
    const list = data.sports[b.sport as SportKey] ?? []
    const m = list.find((x) => x.home === b.homeTeam && x.away === b.awayTeam)
    if (m && m.status === 'live') {
      out[b.id] = { phase: m.phase ?? 'идёт', score: m.score ?? null }
    }
  }
  return out
}

/** Состояние генератора на globalThis (Task 36): HMR/Turbopack может держать
 * НЕСКОЛЬКО инстансов модуля (свой genInflight/троттл в каждом) — параллельные
 * запуски плодили дубли прогнозов. globalThis один на процесс — общий замок. */
const globalForGen = globalThis as unknown as {
  __realBetsLastGenAttempt?: number
  __realBetsGenInflight?: Promise<number> | null
}
const getLastGenAttempt = () => globalForGen.__realBetsLastGenAttempt ?? 0
const setLastGenAttempt = (v: number) => {
  globalForGen.__realBetsLastGenAttempt = v
}
const getGenInflight = () => globalForGen.__realBetsGenInflight ?? null
const setGenInflight = (p: Promise<number> | null) => {
  globalForGen.__realBetsGenInflight = p
}
const GEN_THROTTLE_MS = 3 * 60 * 1000

/** Режим реальных прогнозов активен: есть предстоящие матчи или уже есть real-прогнозы */
export async function realModeActive(): Promise<boolean> {
  if (hasUpcomingToday()) return true
  const start = startOfLocalDay()
  const count = await db.bet.count({ where: { isRealMatch: true, matchDate: { gte: start } } })
  return count > 0
}

/** Есть ли у «звезды» (тенн. эксперт) активный прогноз: pending-теннис с датой в будущем */
async function starPendingCount(): Promise<number> {
  return db.bet.count({
    where: { isRealMatch: true, status: 'pending', sport: 'tennis', matchDate: { gte: new Date() } },
  })
}

async function maybeGenerate(): Promise<void> {
  if (getGenInflight()) return
  if (Date.now() - getLastGenAttempt() < GEN_THROTTLE_MS) return

  const start = startOfLocalDay()
  const [pendingReal, starPending] = await Promise.all([
    db.bet.count({
      where: { isRealMatch: true, status: 'pending', matchDate: { gte: start } },
    }),
    starPendingCount(),
  ])
  // Генерация нужна не только при короткой ленте: «звезда» тенниса обязана
  // иметь прогноз дня (Task 34) даже при полной ленте — иначе её карточка
  // пропадает из «Топ-эксперта» и раздела аналитиков
  if (pendingReal >= MIN_PENDING_FEED && starPending > 0) return

  setLastGenAttempt(Date.now())
  const inflight = (async () => {
    let created = 0

    // 1) Основной пул — сегодняшнее расписание: из кэша, иначе тёплая загрузка
    //    (фон, маршрут не ждёт — maybeGenerate вызывается вне ожидания)
    const data = getRealMatchesCached() ?? (await withTimeout(getRealMatches(), 25_000))
    if (data && hasUpcomingToday()) {
      created += await generateRealBets('today')
    }

    // 2) Вечер/ночь: сегодняшние матчи исчерпаны или покрыты не полностью —
    //    добираем прогнозами из завтрашнего расписания, лента не пустеет.
    //    Сюда же «звезда» без прогноза: топ-теннис (Азия) идёт утром по МСК,
    //    вечером её выбор можно добыть только из завтрашней сетки
    const [pendingNow, starNow] = await Promise.all([
      created > 0
        ? db.bet.count({
            where: { isRealMatch: true, status: 'pending', matchDate: { gte: start } },
          })
        : Promise.resolve(pendingReal + created),
      starPendingCount(),
    ])
    if (pendingNow < MIN_PENDING_FEED || starNow === 0) {
      created += await generateRealBets('tomorrow')
    }

    return created
  })()
  setGenInflight(inflight)
  try {
    await inflight
  } catch (e) {
    console.error('[real-bets] generation error:', e)
    logErrorBg('real-bets', 'Фоновая генерация прогнозов не удалась', e)
  } finally {
    setGenInflight(null)
  }
}

/**
 * Единое обслуживание real-прогнозов. Вызывается из maintenanceTick
 * НЕ в ожидании: расчёт по счётам + фоновая генерация при нехватке прогнозов.
 */
export function ensureRealBets(): void {
  void resolveRealBets()
    .then(() => syncBetArchive(true)) // итоги расчёта — сразу в вечный архив
    .catch((e) => {
      console.error('[real-bets] resolve error:', e)
      logErrorBg('real-bets', 'Авто-расчёт прогнозов по реальным счётам не удался', e)
    })
  // «Мягкие» возвраты пересчитываются сами: итог мог просто не найтись
  // в момент расчёта (поисковик индексирует с задержкой, матч отложили) —
  // теперь счёт доищется и статус станет честным «зашло/мимо»
  // (жалоба 27.10: «проигравшие прогнозы оцениваются как возврат»)
  void retroSettleRestoredVoids(false).catch((e) => {
    console.error('[real-bets] retro-settle error:', e)
  })
  void maybeGenerate().catch((e) => {
    console.error('[real-bets] ensure error:', e)
    logErrorBg('real-bets', 'Фоновое обслуживание прогнозов не удалось', e)
  })
  // Разбор логики звезды: добор для прогнозов без него (созд. до Task 37)
  void ensureStarLogic().catch((e) => {
    console.error('[real-bets] star-logic error:', e)
    logErrorBg('real-bets', 'Не удалось приложить разбор логики «звезды» к прогнозу', e)
  })
  // Ставка дня всегда живая: после расчёта вечерних матчей продвигаем следующий
  void rotateBetOfDay().catch((e) => {
    console.error('[real-bets] bet-of-day error:', e)
    logErrorBg('real-bets', 'Не удалось продвинуть «Ставку дня» на следующий матч', e)
  })
}

/** Принудительная генерация (POST /api/real-bets/seed): обходит троттл,
 *  доливает и из «завтра», если сегодняшний пул исчерпан */
export async function forceGenerateRealBets(): Promise<number> {
  setLastGenAttempt(0)
  const existing = getGenInflight()
  if (existing) return existing
  const inflight = (async () => {
    let created = await generateRealBets('today')

    const start = startOfLocalDay()
    const [pendingReal, starPending] = await Promise.all([
      db.bet.count({
        where: { isRealMatch: true, status: 'pending', matchDate: { gte: start } },
      }),
      starPendingCount(),
    ])
    // «Звезда» без прогноза — добираем из завтрашней сетки (вечером МСК
    // сегодняшний топ-теннис уже сыгран); лента полна — тоже норм,
    // звезда добавляется сверх обычных слотов
    if (pendingReal < MIN_PENDING_FEED || starPending === 0) {
      created += await generateRealBets('tomorrow')
    }
    // Пересчёт лучше не только при создании: ставка дня могла быть рассчитана
    await rotateBetOfDay()
    // Разбор логики звезды для уже существующего прогноза (если ещё нет)
    await ensureStarLogic()
    return created
  })()
  setGenInflight(inflight)
  try {
    return await inflight
  } finally {
    setGenInflight(null)
  }
}
