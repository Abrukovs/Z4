/**
 * Мини-сервис «Пульс» (heartbeat) — независимый тикер ленивой логики сайта.
 *
 * Проблема: генерация пиков, расчёт завершённых матчей и утренняя отправка
 * Telegram-дайджеста в «Ставке Дня» ленивые — срабатывают от HTTP-запросов
 * к Next.js. Пока владелец не заходит на сайт, ничего не происходит:
 * пики не генерируются, дайджест не уходит. Платформенный cron-job
 * запускается, но агентский ход периодически не доезжает до чата,
 * и тика тоже не происходит.
 *
 * Решение: этот сервис каждые 30 минут дёргает два эндпоинта основного
 * приложения (http://localhost:3000):
 *   • GET /api/bet-of-day — будит maintenanceTick: расчёт завершённых
 *     матчей (pending → won/lost) и догенерацию карточки до лимита;
 *   • GET /api/digest     — будит ленивую отправку утреннего Telegram-
 *     дайджеста (идемпотентно: не чаще одного сообщения в сутки,
 *     после часа отправки из настроек).
 *
 * Писатель в БД один — Next.js-приложение; сервис только делает HTTP-вызовы.
 *
 * Порт 3034 (health: GET / — статус и время последнего тика).
 * Перезапуск: cd mini-services/heartbeat && bun run dev
 */
const PORT = Number(process.env.HEARTBEAT_PORT ?? 3034)
const MAIN_APP = process.env.MAIN_APP_URL ?? 'http://localhost:3000'
const TICK_MS = 30 * 60 * 1000

interface TickStat {
  at: string
  betOfDay: number
  digest: number
}

let lastTick: TickStat | null = null
let ticks = 0
let failures = 0

async function fetchStatus(url: string): Promise<number> {
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) })
  return res.status
}

async function tick(): Promise<void> {
  const at = new Date().toISOString()
  try {
    const [betOfDay, digest] = await Promise.all([
      fetchStatus(`${MAIN_APP}/api/bet-of-day`),
      fetchStatus(`${MAIN_APP}/api/digest`),
    ])
    lastTick = { at, betOfDay, digest }
    ticks++
    if (betOfDay !== 200 || digest !== 200) failures++
    console.log(`[heartbeat] ${at} bet-of-day=${betOfDay} digest=${digest}`)
  } catch (e) {
    failures++
    lastTick = { at, betOfDay: 0, digest: 0 }
    console.error(`[heartbeat] ${at} fail:`, e instanceof Error ? e.message : String(e))
  }
}

Bun.serve({
  port: PORT,
  fetch() {
    return Response.json({
      service: 'heartbeat',
      port: PORT,
      app: MAIN_APP,
      intervalMs: TICK_MS,
      ticks,
      failures,
      lastTick,
    })
  },
})

console.log(`[heartbeat] listening on :${PORT}, app ${MAIN_APP}, tick every ${TICK_MS / 60000} min`)
tick()
setInterval(tick, TICK_MS)
