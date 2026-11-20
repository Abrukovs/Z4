/**
 * Лечение данных 19.11 (инцидент «история экспрессов дышит» + зеркальный
 * счёт Хеннинг—Гастон):
 *  1) 17.11 П2 Хеннинг—Гастон: сниппет Google дал счёт зеркально (6-3 7-5),
 *     противоречит близнецу П1 от 18.11 (3-6 5-7, Гастон победил) → won.
 *  2) Составы ExpressDay 09–18.11 фиксируются на те, что ушли владельцу
 *     в дайджестах/сводках (утренние карточки), — назад они не пересоберутся.
 */
import { db } from '../src/lib/db'
import { syncBetArchive } from '../src/lib/bet-history'

const MSK = 3 * 3600e3
const dk = (t: number) => new Date(t + MSK).toISOString().slice(0, 10)

// 1) Хеннинг—Гастон 17.11: lost → won
const henning = await db.bet.findUnique({ where: { id: 'cmwiuv1mp000ln4vgq4dibr1x' } })
if (!henning) throw new Error('bet not found')
if (henning.status !== 'won') {
  await db.bet.update({
    where: { id: henning.id },
    data: {
      status: 'won',
      resultNote:
        'Реальный счёт 3-6 5-7 (0:2 по сетам) — прогноз сыграл · исправлено 19.11: сниппет Google отдал счёт зеркально (6-3 7-5 в пользу Хеннинга) и противоречил расчёту близнеца П1 от 18.11 (3-6 5-7, победа Гастона) — направление подтверждено парной ставкой',
      updatedAt: new Date(),
    },
  })
  console.log('Хеннинг П2 17.11: lost → won (+3.60)')
} else {
  console.log('Хеннинг П2 17.11: уже won')
}

// 2) Канонические составы экспрессов (как в дайджестах владельца)
const CANON: Record<string, string[]> = {
  '2026-11-09': ['Црвена', 'Сабадель', 'Дания'],
  '2026-11-10': ['Сонего', 'Сабах', 'Аморебьета'],
  '2026-11-12': ['Тиранте', 'Армения', 'Англия'],
  '2026-11-13': ['Эфес', 'Нидерланды', 'Шотландия'],
  '2026-11-14': ['Косово', 'Австрия', 'Индиана'],
  '2026-11-15': ['Зверев', 'Финляндия', 'Филадельфия'],
  '2026-11-16': ['Алькарас', 'Салават', 'Фарерские'],
  '2026-11-17': ['Уэльс', 'Бней', 'Хеннинг'],
  '2026-11-18': ['АЕК', 'Утебо', 'Фрибург'],
}

const all = await db.bet.findMany({ select: { id: true, homeTeam: true, matchDate: true } })
for (const [day, keys] of Object.entries(CANON)) {
  const legIds: string[] = []
  for (const k of keys) {
    const hits = all.filter((b) => dk(b.matchDate.getTime()) === day && b.homeTeam.includes(k))
    if (hits.length !== 1) throw new Error(`${day}: «${k}» → ${hits.length} совпадений`)
    legIds.push(hits[0].id)
  }
  await db.expressDay.upsert({
    where: { dateKey: day },
    update: { legIds: JSON.stringify(legIds) },
    create: { dateKey: day, legIds: JSON.stringify(legIds) },
  })
  console.log(`${day}: зафиксирован состав [${keys.join(', ')}] (${legIds.length} ноги)`)
}

// Контроль: Хирлингс—Самсон 18.11 (подозрительный «1:1 по сетам → lost»)
const hirl = await db.bet.findFirst({ where: { homeTeam: { contains: 'Хирлингс' } } })
if (hirl) console.log(`\nХирлингс—Самсон 18.11: ${hirl.status} | ${hirl.resultNote}`)

// 3) Сразу в вечный архив (заморозки + исправленная ставка)
await syncBetArchive(true)
console.log('\nАрхив синхронизирован (заморозки экспрессов теперь в вечном архиве)')
process.exit(0)
