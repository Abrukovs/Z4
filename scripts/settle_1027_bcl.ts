import { db } from '../src/lib/db';
import { evaluateRealBet } from '../src/lib/real-bets';
import { recomputeTipsterCounters } from '../src/lib/tipster-counters';
import { syncBetArchive } from '../src/lib/bet-history';
import { computeExpressDays, loadFrozenExpressDays } from '../src/lib/express-history';
import type { Bet, Tipster } from '@prisma/client';

type BT = Bet & { tipster: Tipster | null };
const mskDay = (d: Date) => new Date(d.getTime() + 3*3600e3).toISOString().slice(0,10);
const r2 = (v: number) => Math.round(v*100)/100;
const profitOf = (b: Bet) => b.status === 'won' ? b.stake*(b.odds-1) : b.status === 'lost' ? -b.stake : 0;

function dayReport(all: BT[], frozen: Map<string,string[]>, key: string) {
  const bets = all.filter(b => mskDay(b.matchDate) === key);
  const singles = bets.filter(b => !b.isBetOfDay);
  const sd = bets.filter(b => b.isBetOfDay);
  const singlesP = r2(singles.reduce((p,b) => p + profitOf(b), 0));
  const sdP = r2(sd.reduce((p,b) => p + profitOf(b), 0));
  const counts = { won: singles.filter(b=>b.status==='won').length, lost: singles.filter(b=>b.status==='lost').length, void: singles.filter(b=>b.status==='void').length, pending: singles.filter(b=>b.status==='pending').length };
  const exp = computeExpressDays(all, frozen).days.find(d => d.date === key);
  return { key, counts, singlesP, sdP, express: exp ? { status: exp.status, profit: exp.profit, legs: exp.legs.map(l=>`${l.homeTeam.slice(0,18)} ${l.status}`).join(' | ') } : null, total: r2(singlesP + sdP + (exp?.profit ?? 0)) };
}

async function main() {
  const frozen = await loadFrozenExpressDays();
  const allBefore = await db.bet.findMany({ include: { tipster: true } }) as BT[];

  console.log('=========== BEFORE ===========');
  for (const k of ['2026-10-27','2026-11-17','2026-11-18','2026-11-19']) {
    console.log(JSON.stringify(dayReport(allBefore, frozen, k)));
  }

  // ---- Settle: verified scores from web search ----
  const targets = [
    { suffix: 'g38wg2', score: '72:80', src: '365scores.com' },  // Мурсия П2
    { suffix: 'ortzvj', score: '72:80', src: '365scores.com' },  // Мурсия П1
    { suffix: 'f14gkm', score: '77:72', src: '3stepsbasket.com' }, // Игокеа ТБ 158.5
    { suffix: '', id: 'cmwiuv1md0009n4vg90ux0w5z', score: '2:2', src: 'onlajny.eu', extra: ' · 2:2 с учётом ОТ (осн. время 2:1, ОТ 0:1)' }, // Пльзень ТБ 5.5
  ];

  for (const t of targets) {
    const bet = t.id
      ? await db.bet.findUnique({ where: { id: t.id } })
      : await db.bet.findFirst({ where: { id: { endsWith: t.suffix } } });
    if (!bet) { console.log(`NOT FOUND: ${t.suffix || t.id}`); continue; }
    const v = evaluateRealBet(bet, t.score);
    if (!v) { console.log(`EVALUATE NULL: ${bet.homeTeam}`); continue; }
    const note = v.note + (t.extra ?? '') + ` · счёт по данным веб-поиска (${t.src})`;
    await db.bet.update({ where: { id: bet.id }, data: { status: v.status, resultNote: note } });
    const p = v.status === 'won' ? bet.stake*(bet.odds-1) : -bet.stake;
    console.log(`SETTLED: ${bet.homeTeam} — ${bet.awayTeam} | ${bet.selection} @${bet.odds} ×${bet.stake} → ${v.status.toUpperCase()} (${p>=0?'+':''}${r2(p)})`);
    console.log(`  ${note}`);
  }

  await recomputeTipsterCounters();
  await syncBetArchive(true);
  console.log('\nCounters recomputed, archive synced.');

  const allAfter = await db.bet.findMany({ include: { tipster: true } }) as BT[];
  console.log('\n=========== AFTER ===========');
  for (const k of ['2026-10-27','2026-11-17','2026-11-18','2026-11-19']) {
    console.log(JSON.stringify(dayReport(allAfter, frozen, k)));
  }

  // Tipster deltas
  for (const name of ['Дмитрий Орлов','Игорь Морозов']) {
    const t = await db.tipster.findFirst({ where: { name } });
    if (t) console.log(`${name}: W${t.wins} / L${t.losses}`);
  }
}
main().catch(e => { console.error(e); process.exit(1); });
