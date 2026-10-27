/**
 * QA-скрипт сет-рынков тенниса (Task 61): ТБ/ТМ по сетам (2.5/3.5) и фора
 * по сетам (±1.5/±2.5). Проверяет без обращения к сети/БД:
 *  - detectKind: распознавание строк LLM и канонических строк;
 *  - canonicalStrings: канонизация + обратное распознавание (round-trip);
 *  - evaluateRealBet: расчёт по полному счёту сетов и по счёту «X:Y по сетам»;
 *  - buildPlan: гейты (уверенность <62 → fallback; bo3/bo5 линии; кэфы).
 *
 * Запуск: bun run .zscripts/qa-set-markets.ts
 * Импортирует НЕэкспортируемые функции через (real-bets as any).
 */
import {
  evaluateRealBet,
} from '../src/lib/real-bets'
import * as rb from '../src/lib/real-bets'

const internal = rb as any

let pass = 0
let fail = 0
function check(name: string, cond: boolean, extra?: unknown) {
  if (cond) {
    pass++
    console.log(`  ✅ ${name}`)
  } else {
    fail++
    console.log(`  ❌ ${name}${extra !== undefined ? ' → ' + JSON.stringify(extra) : ''}`)
  }
}

console.log('\n[1] detectKind — строки, которыми отвечает LLM:')
const t = (market: string, selection: string) =>
  internal.detectKind('tennis', `${market} ${selection}`)

check('«ТБ 2.5 сетов» → SETS_TB 2.5', JSON.stringify(t('Тотал сетов', 'ТБ 2.5 сетов — тотал больше 2.5 сетов')) === '{"kind":"SETS_TB","line":2.5}', t('Тотал сетов', 'ТБ 2.5 сетов — тотал больше 2.5 сетов'))
check('«ТМ 2.5 сетов» → SETS_TM 2.5', t('Тотал сетов', 'ТМ 2.5 сетов')['kind'] === 'SETS_TM')
check('«ТМ 3.5 сетов» (Шлем) → line 3.5', t('Тотал сетов', 'ТМ 3.5 сетов')['line'] === 3.5)
check('«Ф1 -1.5 по сетам» → SETS_F1 -1.5', JSON.stringify(t('Фора по сетам', 'Ф1 -1.5 по сетам')) === '{"kind":"SETS_F1","line":-1.5}')
check('«Ф2 +1.5 по сетам» → SETS_F2 +1.5', JSON.stringify(t('Фора по сетам', 'Ф2 +1.5 по сетам')) === '{"kind":"SETS_F2","line":1.5}')
check('«Ф2(+1.5)» скобки → SETS_F2', t('Фора по сетам', 'Ф2(+1.5) по сетам')['kind'] === 'SETS_F2')
check('«Ф1 -2.5 по сетам» → -2.5', t('Фора по сетам', 'Ф1 -2.5 по сетам')['line'] === -2.5)
check('«фора первого игрока -1.5» → SETS_F1', JSON.stringify(t('Фора по сетам', 'фора первого игрока -1.5 по сетам')) === '{"kind":"SETS_F1","line":-1.5}', t('Фора по сетам', 'фора первого игрока -1.5 по сетам'))
check('«фора второго игрока +1.5» → SETS_F2', t('Фора по сетам', 'фора второго игрока +1.5 по сетам')?.['kind'] === 'SETS_F2')
check('«фора» без линии → null (НЕ П1!)', t('Фора по сетам', 'фора первого игрока по сетам') === null, t('Фора по сетам', 'фора первого игрока по сетам'))
check('«Ф1» без линии → null', t('Фора по сетам', 'Ф1 по сетам') === null)

console.log('\n[2] detectKind — старые рынки не сломаны:')
check('«П1 — победа Хуркача» → P1', t('Победа в матче', 'П1 — победа Хуркач')?.['kind'] === 'P1')
check('«П2 — победа Бергс» → P2', t('Победа в матче', 'П2 — победа Бергс')?.['kind'] === 'P2')
check('«ТБ 22.5 геймов» → TB 22.5 (гейм-тотал остался)', JSON.stringify(t('Тотал геймов', 'ТБ 22.5 — тотал больше 22.5 геймов')) === '{"kind":"TB","line":22.5}')
check('футбол «ТБ 2.5» → TB (не сет-рынок)', internal.detectKind('football', 'Тотал голов ТБ 2.5 — тотал больше 2.5 голов')?.['kind'] === 'TB')

console.log('\n[3] canonicalStrings + round-trip:')
const canon = (kind: string, line: number, home: string, away: string) =>
  internal.canonicalStrings('tennis', kind, line, home, away)
const tb2 = canon('SETS_TB', 2.5, 'Хуркач', 'Бергс')
check('market = «Тотал сетов»', tb2.market === 'Тотал сетов', tb2)
check('selection = «ТБ 2.5 — тотал больше 2.5 сетов»', tb2.selection === 'ТБ 2.5 — тотал больше 2.5 сетов')
check('round-trip ТБ 2.5', t(tb2.market, tb2.selection)?.['kind'] === 'SETS_TB' && t(tb2.market, tb2.selection)?.['line'] === 2.5)
const f1 = canon('SETS_F1', -1.5, 'Хуркач', 'Бергс')
check('Ф1 selection содержит знак', f1.selection === 'Ф1 -1.5 — фора первого игрока -1.5 по сетам', f1)
const rtF1 = t(f1.market, f1.selection)
check('round-trip Ф1 -1.5', rtF1?.['kind'] === 'SETS_F1' && rtF1?.['line'] === -1.5, rtF1)
const f2 = canon('SETS_F2', 1.5, 'Хуркач', 'Бергс')
const rtF2 = t(f2.market, f2.selection)
check('round-trip Ф2 +1.5', rtF2?.['kind'] === 'SETS_F2' && rtF2?.['line'] === 1.5, rtF2)

console.log('\n[4] evaluateRealBet — полный счёт сетов (gamesKnown=true):')
const ev = (market: string, selection: string, score: string) =>
  evaluateRealBet({ sport: 'tennis', market, selection }, score)
check('ТБ 2.5 сетов, 3 сета → won', ev('Тотал сетов', 'ТБ 2.5 — тотал больше 2.5 сетов', '6-4 4-6 7-5')?.status === 'won')
check('ТБ 2.5 сетов, 2 сета → lost', ev('Тотал сетов', 'ТБ 2.5 — тотал больше 2.5 сетов', '6-3 6-2')?.status === 'lost')
check('ТМ 2.5 сетов, 2 сета → won', ev('Тотал сетов', 'ТМ 2.5 — тотал меньше 2.5 сетов', '6-3 6-2')?.status === 'won')
check('ТМ 2.5 сетов, 3 сета → lost', ev('Тотал сетов', 'ТМ 2.5 — тотал меньше 2.5 сетов', '4-6 6-3 6-2')?.status === 'lost')
check('ТМ 3.5 сетов, 2 сета (Шлем) → won', ev('Тотал сетов', 'ТМ 3.5 — тотал меньше 3.5 сетов', '6-3 6-4')?.status === 'won')
check('Ф1 -1.5, 2:0 → won', ev('Фора по сетам', 'Ф1 -1.5 — фора первого игрока -1.5 по сетам', '6-3 6-2')?.status === 'won')
check('Ф1 -1.5, 2:1 → lost', ev('Фора по сетам', 'Ф1 -1.5 — фора первого игрока -1.5 по сетам', '6-3 4-6 6-2')?.status === 'lost')
check('Ф2 +1.5, 1:2 → won', ev('Фора по сетам', 'Ф2 +1.5 — фора второго игрока +1.5 по сетам', '6-3 4-6 6-2')?.status === 'won')
check('Ф2 +1.5, 0:2 → lost', ev('Фора по сетам', 'Ф2 +1.5 — фора второго игрока +1.5 по сетам', '6-2 6-4')?.status === 'lost')

console.log('\n[5] evaluateRealBet — счёт «X:Y по сетам» из веб-поиска (gamesKnown=false):')
check('ТБ 2.5 сетов, «2:1» → won', ev('Тотал сетов', 'ТБ 2.5 — тотал больше 2.5 сетов', '2:1')?.status === 'won')
check('ТБ 2.5 сетов, «2:0» → lost', ev('Тотал сетов', 'ТБ 2.5 — тотал больше 2.5 сетов', '2:0')?.status === 'lost')
check('ТМ 2.5 сетов, «0:2» → won', ev('Тотал сетов', 'ТМ 2.5 — тотал меньше 2.5 сетов', '0:2')?.status === 'won')
check('Ф1 -1.5, «2:0» → won', ev('Фора по сетам', 'Ф1 -1.5 — фора первого игрока -1.5 по сетам', '2:0')?.status === 'won')
check('Ф2 +1.5, «2:1» → won', ev('Фора по сетам', 'Ф2 +1.5 — фора второго игрока +1.5 по сетам', '2:1')?.status === 'won')
check('Ф2 +1.5, «2:0» → lost', ev('Фора по сетам', 'Ф2 +1.5 — фора второго игрока +1.5 по сетам', '2:0')?.status === 'lost')
check('Гейм-тотал по «2:1» → null (не считаем)', ev('Тотал геймов', 'ТБ 22.5 — тотал больше 22.5 геймов', '2:1') === null)
check('П1 по «2:1» → won (не сломано)', ev('Победа в матче', 'П1 — победа Хуркач', '2:1')?.status === 'won')
const note = ev('Тотал сетов', 'ТБ 2.5 — тотал больше 2.5 сетов', '2:1')?.note
check('note вменяемый', !!note && note.includes('сыграно сетов: 3'), note)

console.log('\n[6] buildPlan — гейты редкости и линий:')
const m = { league: 'ATP 500', home: 'Хуркач', away: 'Бергс', time: '15:00', status: 'upcoming' } as any
const rand0 = () => 0.5
const tipLowConf = { market: 'Тотал сетов', selection: 'ТБ 2.5 сетов', odds: 1.9, confidence: 58, stake: 5, analysis: 'Равный матч, три сета.' }
const p1 = internal.buildPlan('tennis', m, tipLowConf, rand0)
check('conf 58 → fallback на П1/П2', p1.market === 'Победа в матче', p1)
const tipOk = { market: 'Тотал сетов', selection: 'ТБ 2.5 сетов', odds: 2.8, confidence: 70, stake: 5, analysis: 'Равный матч, оба держат подачу, ждём три сета — предпосылки сильнее победы.' }
const p2 = internal.buildPlan('tennis', m, tipOk, rand0)
check('conf 70 → сет-тотал принят', p2.market === 'Тотал сетов' && p2.selection.includes('ТБ 2.5'), p2)
check('кэф зажат ≤2.5', p2.odds <= 2.5, p2.odds)
const tipBo3 = { market: 'Тотал сетов', selection: 'ТБ 3.5 сетов', odds: 2.2, confidence: 70, stake: 5, analysis: 'Очень равный матч, затянется надолго, будет четыре сета минимум при таком раскладе.' }
const p3 = internal.buildPlan('tennis', m, tipBo3, rand0)
check('bo3: 3.5 зажат в 2.5', p3.selection.includes('2.5'), p3.selection)
const slam = { league: 'Уимблдон', home: 'Алькарас', away: 'Синнер', time: '15:00', status: 'upcoming' } as any
const p4 = internal.buildPlan('tennis', slam, { market: 'Тотал сетов', selection: 'ТБ 3.5 сетов', odds: 2.1, confidence: 72, stake: 6, analysis: 'Финал Шлема, оба в топ-форме, матч пойдёт как минимум четыре сета — история личных встреч это подтверждает.' }, rand0)
check('bo5 (Уимблдон): линия 3.5 сохранена', p4.selection.includes('3.5'), p4.selection)
const tipF1 = { market: 'Фора по сетам', selection: 'Ф1 -1.5 по сетам', odds: 1.95, confidence: 68, stake: 4, analysis: 'Хуркач на класс сильнее, должен закрыть всухую — фора даёт лучший кэф против низкой победы.' }
const p5 = internal.buildPlan('tennis', m, tipF1, rand0)
check('Ф1 -1.5 канонизирован', p5.market === 'Фора по сетам' && p5.selection.includes('Ф1 -1.5'), p5)
const tipF2noSign = { market: 'Фора по сетам', selection: 'Ф2 2.5 по сетам', odds: 1.6, confidence: 66, stake: 3, analysis: 'Бергс цепкий, заберёт минимум сет даже при поражении — плюсовая фора зайдёт.' }
const p6 = internal.buildPlan('tennis', m, tipF2noSign, rand0)
check('Ф2 без знака в bo3 → +1.5', p6.selection.includes('Ф2 +1.5'), p6.selection)

console.log('\n[7] heuristicStarLogic — сет-рынки:')
const planSets = { market: 'Тотал сетов', selection: 'ТБ 2.5 — тотал больше 2.5 сетов', odds: 1.95, confidence: 68, stake: 4, analysis: 'тест' } as any
const sl1 = internal.heuristicStarLogic(m, planSets)
check('эвристика тотала: thesis про равный матч', sl1.thesis.includes('равный'), sl1.thesis)
check('эвристика тотала: 4 фактора', sl1.factors.length === 4)
const planHcp = { market: 'Фора по сетам', selection: 'Ф2 +1.5 — фора второго игрока +1.5 по сетам', odds: 1.6, confidence: 70, stake: 5, analysis: 'тест' } as any
const sl2 = internal.heuristicStarLogic(m, planHcp)
check('эвристика форы: pick = второй игрок', sl2.thesis.includes('Бергс'), sl2.thesis)
check('эвристика форы: risks про сухое поражение', sl2.risks.includes('всухую'), sl2.risks)
const planP1 = { market: 'Победа в матче', selection: 'П1 — победа Хуркач', odds: 1.65, confidence: 72, stake: 5, analysis: 'тест' } as any
const sl3 = internal.heuristicStarLogic(m, planP1)
check('эвристика П1 не сломана', sl3.thesis.includes('Хуркач') || sl3.thesis.includes('Перевес'), sl3.thesis)

console.log(`\nИтог: ${pass} прошло, ${fail} упало`)
if (fail > 0) process.exit(1)
