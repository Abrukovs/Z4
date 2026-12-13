import { db } from '../src/lib/db'

async function main() {
  const logs = await db.digestLog.findMany({ orderBy: { createdAt: 'desc' }, take: 15 })
  console.log('Последние записи журнала:', logs.length)
  for (const l of logs) {
    console.log(`${l.createdAt.toISOString()} | ${l.digestDate} | ${l.channel} | ok=${l.success} | err=${l.error ?? '-'} | len=${l.message?.length ?? 0}`)
  }
  const total = await db.digestLog.count({})
  console.log('Всего записей в журнале:', total)
}
main().then(()=>process.exit(0)).catch(e=>{console.error(e);process.exit(1)})
