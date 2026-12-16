import { db } from '../src/lib/db'

async function main() {
  // 1. Настройки рассылки
  const s = await db.digestSettings.findFirst()
  console.log('=== DigestSettings ===')
  if (s) {
    console.log({
      sendHour: s.sendHour,
      telegramEnabled: s.telegramEnabled,
      chatTitle: s.telegramChatTitle,
      hasToken: !!s.telegramBotToken,
      hasChatId: !!s.telegramChatId,
      updatedAt: s.updatedAt?.toISOString?.() ?? s.updatedAt,
    })
  } else console.log('нет строки настроек')

  // 2. Все записи журнала отправок (включая неудачные)
  const logs = await db.digestLog.findMany({ orderBy: { createdAt: 'asc' } })
  console.log('\n=== DigestLog (все,' + ' ' + logs.length + ') ===')
  for (const l of logs) {
    console.log(`${l.id} | ${l.createdAt.toISOString()} | date=${l.digestDate} | ${l.channel} | ok=${l.success} | err=${l.error ?? '-'}`)
  }

  // 3. Текст последней успешной отправки (что именно ушло сегодня)
  const last = logs.filter((l) => l.success).at(-1)
  if (last) {
    console.log('\n=== Текст последней успешной отправки (' + last.digestDate + ') ===')
    console.log(last.message?.slice(0, 700))
    console.log('... [длина ' + (last.message?.length ?? 0) + ']')
  }

  // 4. Журнал ошибок за 14–16.12
  console.log('\n=== ErrorLog (все, свежие сверху) ===')
  const errs = await db.errorLog.findMany({
    orderBy: { lastSeenAt: 'desc' },
    take: 40,
  })
  for (const e of errs) {
    console.log(`${e.lastSeenAt.toISOString()} | ${e.scope} | x${e.count} | ${String(e.message).slice(0, 110)}`)
  }
  if (!errs.length) console.log('(пусто)')

  // 5. Сколько ставок в БД (санити-чек, что история жива)
  const betCount = await db.bet.count()
  console.log('\nВсего Bet строк:', betCount)
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1) })
