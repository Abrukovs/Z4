import { db } from '../src/lib/db'
async function main() {
  const today = await db.bet.findMany({ where: { createdAt: { gte: new Date('2026-12-17T00:00:00Z') } }, orderBy: { createdAt: 'asc' }, select: { id:true, match:true, market:true, pick:true, sport:true, league:true, createdAt:true, matchDate:true } })
  console.log('Создано сегодня (UTC с 00:00):', today.length)
  for (const b of today) console.log(`  ${b.createdAt.toISOString()} | ${b.match} | ${b.market} ${b.pick} | ${b.sport} | ${b.league}`)
  const s = await db.digestSettings.findFirst()
  console.log('DigestSettings:', JSON.stringify(s))
  const errs = await db.errorLog.findMany({ orderBy: { createdAt: 'desc' }, take: 8, select: { createdAt:true, source:true, message:true } })
  for (const e of errs) console.log('ERR', e.createdAt.toISOString(), e.source, (e.message||'').slice(0,120))
}
main().then(()=>process.exit(0)).catch(e=>{console.error(e);process.exit(1)})
