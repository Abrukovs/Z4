import { db } from '../src/lib/db'
import { writeFileSync, readFileSync, existsSync } from 'node:fs'

/* Симуляция платформенного сброса: журнал DigestLog стирается.
 * Полные строки сохраняем в /tmp для восстановления после теста. */
async function main() {
  const mode = process.argv[2] ?? 'wipe'
  if (mode === 'wipe') {
    const rows = await db.digestLog.findMany({ where: { digestDate: '2026-12-15' } })
    writeFileSync('/tmp/digestlog_backup.json', JSON.stringify(rows, null, 2))
    const n = await db.digestLog.deleteMany({ where: { digestDate: '2026-12-15' } })
    console.log('Стерто строк журнала (симуляция сброса):', n.count)
    console.log('Бэкап строк:', '/tmp/digestlog_backup.json')
  } else if (mode === 'restore') {
    if (!existsSync('/tmp/digestlog_backup.json')) {
      console.log('бэкапа нет — восстанавливать нечего')
      return
    }
    const rows = JSON.parse(readFileSync('/tmp/digestlog_backup.json', 'utf8')) as Array<{
      id: string; digestDate: string; channel: string; success: boolean; error: string | null; message: string; createdAt: string
    }>
    for (const r of rows) {
      await db.digestLog.create({
        data: {
          id: r.id, digestDate: r.digestDate, channel: r.channel,
          success: r.success, error: r.error, message: r.message,
          createdAt: new Date(r.createdAt),
        },
      })
    }
    console.log('Восстановлено строк журнала:', rows.length)
  }
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1) })
