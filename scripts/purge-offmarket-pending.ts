/* Task 63 (стратегия 21.11): чистка pending-прогнозов вне профиля сайта.
 * Футбол теперь — только «Обе забьют» и ТБ 2.5; баскетбол — только тоталы.
 * Скрипт удаляет СЕГОДНЯШНИЕ и будущие pending real-прогнозы на запрещённые
 * рынки из БД И из вечного архива (data/bet-history.json + зеркало), чтобы
 * ночной restore их не воскресил. История (won/lost/void) не трогается.
 * Запуск: bun scripts/purge-offmarket-pending.ts */
import { PrismaClient } from '@prisma/client'
import { promises as fs } from 'fs'
import path from 'path'

const db = new PrismaClient()

const MSK = 3 * 60 * 60 * 1000
// Сегодняшние МСК-сутки: pending-прогнозы от 00:00 МСК
const mskMidnightUtc = Math.floor((Date.now() + MSK) / 86400e3) * 86400e3 - MSK
const since = new Date(mskMidnightUtc)

/** Разрешённые рынки по политике 21.11 (зеркало marketAllowed из real-bets.ts) */
function allowed(sport: string, market: string, selection: string): boolean {
  const text = `${market} ${selection}`
  if (sport === 'football') {
    // «Обе забьют — да» или «ТБ 2.5 — тотал больше 2.5 голов»
    return /обе забьют/i.test(text) || /тб\s*2[.,]5/i.test(text)
  }
  if (sport === 'basketball') {
    // только тоталы очков (ТБ/ТМ с любой линией)
    return /тотал очков/i.test(text) && /т[бм]\s*\d/i.test(text)
  }
  return true // хоккей и теннис — без изменений
}

const ARCHIVE_PATH = path.join(process.cwd(), 'data', 'bet-history.json')
const MIRROR_PATH = path.join(process.cwd(), '.git', 'local-backup', 'bet-history.json')

async function purgeArchive(ids: Set<string>): Promise<number> {
  let removed = 0
  for (const filePath of [ARCHIVE_PATH, MIRROR_PATH]) {
    try {
      const raw = await fs.readFile(filePath, 'utf8')
      const parsed = JSON.parse(raw)
      if (!parsed || !Array.isArray(parsed.bets)) continue
      const before = parsed.bets.length
      parsed.bets = parsed.bets.filter((b: { id?: string }) => !ids.has(b.id ?? ''))
      if (parsed.bets.length === before) continue
      parsed.updatedAt = new Date().toISOString()
      const tmp = `${filePath}.${process.pid}.tmp`
      await fs.writeFile(tmp, JSON.stringify(parsed, null, 1), 'utf8')
      await fs.rename(tmp, filePath)
      removed += before - parsed.bets.length
      console.log(`[archive] ${filePath}: удалено ${before - parsed.bets.length}`)
    } catch {
      // нет файла/битый JSON — пропускаем
    }
  }
  return removed
}

const pending = await db.bet.findMany({
  where: { isRealMatch: true, status: 'pending', matchDate: { gte: since } },
  select: { id: true, sport: true, market: true, selection: true, homeTeam: true, awayTeam: true, isBetOfDay: true },
})

const victims = pending.filter((b) => !allowed(b.sport, b.market, b.selection))
console.log(
  `pending real с ${since.toISOString()}: ${pending.length}, вне профиля: ${victims.length}`,
)
for (const v of victims) {
  console.log(`  ✂ ${v.sport}: ${v.homeTeam} — ${v.awayTeam} · ${v.selection}`)
}

if (victims.length > 0) {
  const ids = new Set(victims.map((v) => v.id))
  const res = await db.bet.deleteMany({ where: { id: { in: [...ids] } } })
  console.log(`[db] удалено из БД: ${res.count}`)
  const arch = await purgeArchive(ids)
  console.log(`[archive] всего удалено из архивов: ${arch}`)

  // Статьи «Разбор матча» построены из удалённых прогнозов (заголовок и текст
  // рекламируют уже не существующий рынок) — убираем, генератор создаст
  // свежие разборы по актуальным ставкам (дедуп по matchRef это позволит)
  const matchRefs = victims.map((v) => `${v.homeTeam} — ${v.awayTeam}`)
  const stale = await db.article.findMany({
    where: {
      category: 'Разбор матча',
      matchRef: { in: matchRefs },
      publishedAt: { gte: since },
    },
    select: { id: true, title: true },
  })
  if (stale.length > 0) {
    await db.article.deleteMany({ where: { id: { in: stale.map((a) => a.id) } } })
    for (const a of stale) console.log(`[articles] удалён устаревший разбор: ${a.title.slice(0, 70)}`)
  }

  // Если среди удалённых была «Ставка дня» — снимаем флаг не трогая историю:
  // следующий тик rotateBetOfDay сам продвинет живую замену
  const bodVictims = victims.filter((v) => v.isBetOfDay)
  if (bodVictims.length > 0) {
    console.log(`[bod] удалённая «Ставка дня»: ${bodVictims.map((v) => `${v.homeTeam} — ${v.awayTeam}`).join('; ')} — ротация подберёт замену`)
  }
} else {
  console.log('Чистка не требуется: все pending-прогнозы уже в профиле')
}

await db.$disconnect()
