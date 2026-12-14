#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Данные утреннего дайджеста v6 (14.12): вчера 13.12 + НБА-ночь 14.12 утро + тренд стратегии."""
import json, datetime as dt

MSK = dt.timezone(dt.timedelta(hours=3))
def msk(s): return dt.datetime.fromisoformat(s.replace('Z', '+00:00')).astimezone(MSK)

hist = [json.load(open(f'/tmp/hist{i}.json')) for i in (1, 2, 3)]
allb = []
for h in hist:
    allb += h['bets'] if isinstance(h, dict) else h
print(f"== HISTORY: страниц 3, всего ставок {len(allb)} (уникальных {len({b['id'] for b in allb})})")

# --- Вчерашняя карточка: МСК-день 13.12 + НБА-ночь 14.12 00:00-12:00 ---
lo = dt.datetime(2026, 12, 13, 0, 0, tzinfo=MSK)
hi_nba = dt.datetime(2026, 12, 14, 12, 0, tzinfo=MSK)
card = []
for b in allb:
    md = msk(b['matchDate'])
    is_yest = lo <= md < lo + dt.timedelta(days=1)
    is_nba = (b.get('sport') == 'basketball' and 'НБА' in (b.get('league') or '')
              and lo + dt.timedelta(days=1) <= md < hi_nba)
    if is_yest or is_nba:
        card.append((md, 'DAY' if is_yest else 'NBA-NIGHT', b))
card.sort(key=lambda x: x[0])
print(f"\n== КАРТОЧКА 13.12 + НБА-ночь: {len(card)} пиков ==")
pl = {'won': 0.0, 'lost': 0.0, 'void': 0.0, 'pending': 0.0}
for i, (md, tag, b) in enumerate(card, 1):
    st = b.get('status'); od = b.get('odds') or 0; sk = b.get('stake') or 0
    pl[st] = pl.get(st, 0) + (sk * (od - 1) if st == 'won' else (-sk if st == 'lost' else 0))
    print(f"\n[{i}] {tag} {md.strftime('%d.%m %H:%M')} МСК | {b.get('sport')} | {b.get('league')}")
    print(f"    {b.get('homeTeam')} — {b.get('awayTeam')}")
    print(f"    {b.get('market')} | {b.get('selection')} | кэф {od} | стейк {sk} | conf {b.get('confidence')}")
    print(f"    СД={b.get('isBetOfDay')} starLogic={'да' if b.get('starLogic') else 'нет'} tipster={(b.get('tipster') or {}).get('name')} leg={b.get('isExpressLeg')}")
    print(f"    СТАТУС: {st} | resultNote: {b.get('resultNote')!r}")
    if b.get('marketNote'): print(f"    marketNote: {b['marketNote']}")
    print(f"    ANALYSIS: {(b.get('analysis') or '').strip()}")
print(f"\n== P/L пиков 13.12: won=+{pl['won']:.2f} lost={pl['lost']:.2f} void={pl['void']:.2f} pending={pl['pending']:.2f} => {pl['won']+pl['lost']+pl['void']:.2f} ед. ==")

# --- Тренд стратегии (только одиночные, без ног экспресса), по дням МСК ---
print("\n== ТРЕНД СТРАТЕГИИ (только одиночные, isExpressLeg=False) за последние 10 дней МСК ==")
days = {}
for b in allb:
    if b.get('isExpressLeg'): continue
    md = msk(b['matchDate']); d = md.strftime('%d.%m')
    if md < dt.datetime(2026, 12, 4, tzinfo=MSK): continue
    st = b.get('status'); sk = b.get('stake') or 0; od = b.get('odds') or 0
    pnl = sk * (od - 1) if st == 'won' else (-sk if st == 'lost' else 0)
    rec = days.setdefault(d, {'w': 0, 'l': 0, 'v': 0, 'p': 0, 'pnl': 0.0, 'stake': 0.0})
    rec['stake'] += sk if st in ('won', 'lost', 'void') else 0
    rec['pnl'] += pnl
    rec[{'won': 'w', 'lost': 'l', 'void': 'v', 'pending': 'p'}.get(st, 'p')] += 1
for d in sorted(days):
    r = days[d]
    wr = r['w'] * 100 // max(1, r['w'] + r['l'])
    print(f"  {d}: {r['w']}W/{r['l']}L/{r['v']}V/{r['p']}P | стейки {r['stake']:.0f} ед. | P/L {r['pnl']:+.2f} | винрейт {wr}%")
tot = sum(r['pnl'] for r in days.values())
tw = sum(r['w'] for r in days.values()); tl = sum(r['l'] for r in days.values())
print(f"  ИТОГО за период: {tw}W/{tl}L, P/L {tot:+.2f} ед., ROI {tot*100/max(1,sum(r['stake'] for r in days.values())):.1f}%")

# --- Telegram: журнал отправок ---
print("\n== TELEGRAM (журнал DigestLog, последние записи) ==")
d = json.load(open('/tmp/digest.json'))
print("site summary (13.12):", json.dumps(d['digest'].get('summary'), ensure_ascii=False)[:250])
print("settings:", json.dumps(d.get('settings'), ensure_ascii=False)[:200])
print("moscowHour:", d.get('moscowHour'), "| bot:", json.dumps(d.get('bot'), ensure_ascii=False)[:160])

# --- Сегодня ---
b0 = (json.load(open('/tmp/bod.json')).get('bet') or {})
md0 = msk(b0['matchDate'])
print(f"\n== СД СЕГОДНЯ: {md0.strftime('%d.%m %H:%M')} МСК | {b0.get('league')} | {b0.get('homeTeam')} — {b0.get('awayTeam')} | {b0.get('selection')} @ {b0.get('odds')} x {b0.get('stake')} | conf {b0.get('confidence')} | {(b0.get('tipster') or {}).get('name')}")
print("    ANALYSIS:", (b0.get('analysis') or '')[:400])
t = json.load(open('/tmp/bets_today.json'))
tb = t['bets'] if isinstance(t, dict) else t
print(f"\n== СЕГОДНЯ: {len(tb)} пиков ==")
hi_t = dt.datetime(2026, 12, 15, 12, 0, tzinfo=MSK)
for b in sorted(tb, key=lambda x: x['matchDate']):
    md = msk(b['matchDate'])
    tag = 'TODAY' if lo + dt.timedelta(days=1) <= md < lo + dt.timedelta(days=2) else ('NIGHT/NEXT' if lo + dt.timedelta(days=2) <= md < hi_t else 'OTHER')
    print(f"  {tag} {md.strftime('%d.%m %H:%M')} МСК | {b.get('sport')} | {b.get('league')} | {b.get('homeTeam')} — {b.get('awayTeam')} | {b.get('selection')} @ {b.get('odds')} x {b.get('stake')} | conf {b.get('confidence')} | {(b.get('tipster') or {}).get('name')} | starLogic={'да' if b.get('starLogic') else 'нет'} | СД={b.get('isBetOfDay')}")
    print(f"      analysis: {(b.get('analysis') or '')[:220]}")
ex = json.load(open('/tmp/express.json'))
print("\n== ЭКСПРЕСС сегодня:", json.dumps(ex.get('express'), ensure_ascii=False)[:200])
print("== ТИПСТЕРЫ ==")
for x in (json.load(open('/tmp/tipsters.json')) if isinstance(json.load(open('/tmp/tipsters.json')), list) else json.load(open('/tmp/tipsters.json')).get('tipsters', [])):
    print(f"  {x.get('name')} | {x.get('role')} | {x.get('sport')} | W{x.get('wins')}/L{x.get('losses')}")
