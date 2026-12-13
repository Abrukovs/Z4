#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Сборка данных утреннего дайджеста v5: вчера (карточка + НБА-ночь) + сегодня."""
import json, datetime as dt

MSK = dt.timezone(dt.timedelta(hours=3))
hist = json.load(open('/tmp/bets_history.json'))
expr = json.load(open('/tmp/express.json'))
dig  = json.load(open('/tmp/digest.json'))
tod  = json.load(open('/tmp/bets_today.json'))
bod  = json.load(open('/tmp/bod.json'))
tips = json.load(open('/tmp/tipsters.json'))

bets = hist['bets'] if isinstance(hist, dict) else hist
print(f"== HISTORY: total={hist.get('total')} totalPages={hist.get('totalPages')} shown={len(bets)}")

def msk(s):
    return dt.datetime.fromisoformat(s.replace('Z', '+00:00')).astimezone(MSK)

# Окно вчерашней карточки: МСК-день 12.12 + НБА-ночь (13.12 00:00–12:00 МСК)
lo = dt.datetime(2026, 12, 12, 0, 0, tzinfo=MSK)
hi_nba = dt.datetime(2026, 12, 13, 12, 0, tzinfo=MSK)

card = []
for b in bets:
    md = msk(b['matchDate'])
    is_yest = lo <= md < lo + dt.timedelta(days=1)
    is_nba_night = (b.get('sport') == 'basketball' and 'НБА' in (b.get('league') or '')
                    and lo + dt.timedelta(days=1) <= md < hi_nba)
    if is_yest or is_nba_night:
        card.append((md, 'DAY' if is_yest else 'NBA-NIGHT', b))

card.sort(key=lambda x: x[0])
print(f"\n== ВЧЕРАШНЯЯ КАРТОЧКА (12.12 МСК + НБА-ночь): {len(card)} ставок ==")
pl = {'won': 0.0, 'lost': 0.0, 'void': 0.0, 'pending': 0}
stakes = {'won': 0.0, 'lost': 0.0, 'void': 0.0, 'pending': 0.0}
for i, (md, tag, b) in enumerate(card, 1):
    st = b.get('status')
    od = b.get('odds') or 0
    sk = b.get('stake') or 0
    pl[st] = pl.get(st, 0) + (sk * (od - 1) if st == 'won' else (-sk if st == 'lost' else 0))
    stakes[st] = stakes.get(st, 0) + sk
    print(f"\n[{i}] {tag} {md.strftime('%d.%m %H:%M')} МСК | {b.get('sport')} | {b.get('league')}")
    print(f"    {b.get('homeTeam')} — {b.get('awayTeam')}")
    print(f"    {b.get('market')} | {b.get('selection')} | кэф {od} | стейк {sk} ед. | conf {b.get('confidence')}")
    print(f"    СД={b.get('isBetOfDay')} starLogic={b.get('starLogic')} tipster={((b.get('tipster') or {}).get('name'))} ({(b.get('tipster') or {}).get('role')})")
    print(f"    СТАТУС: {st} | score: {b.get('score')!r} | resultNote: {b.get('resultNote')!r}")
    print(f"    marketNote: {b.get('marketNote')!r} | marketOdds: {b.get('marketOdds')} | marketSource: {b.get('marketSource')}")
    print(f"    ANALYSIS: {(b.get('analysis') or '').strip()}")
print(f"\n== P/L вчерашних пиков: won=+{pl['won']:.2f} lost={pl['lost']:.2f} void={pl['void']:.2f} pending={pl['pending']:.2f} => итог {pl['won']+pl['lost']+pl['void']:.2f} ед.; стейки: {stakes}")

# Экспресс вчера
print("\n== ЭКСПРЕСС: history за 12.12 ==")
h = expr.get('history') or []
yest_exp = None
for e in h:
    d = e.get('date') or e.get('dateKey') or ''
    if '2026-12-12' in str(d):
        yest_exp = e
if yest_exp:
    print(json.dumps(yest_exp, ensure_ascii=False, indent=1)[:2500])
else:
    print("Записи за 12.12 НЕТ (формат на паузе с 21.11). Dates seen:", [str(e.get('date') or e.get('dateKey')) for e in h][:10])

# Telegram-лог
print("\n== TELEGRAM-ЛОГ (из /api/digest) ==")
for lg in (dig.get('logs') or [])[-5:]:
    print(" ", json.dumps(lg, ensure_ascii=False)[:300])
print("bot:", json.dumps(dig.get('bot'), ensure_ascii=False)[:300], "| moscowHour:", dig.get('moscowHour'))

# Сегодня: СД
b0 = bod.get('bet') or {}
print("\n== СЕГОДНЯ: СТАВКА ДНЯ ==")
print(json.dumps({k: b0.get(k) for k in ('sport','league','homeTeam','awayTeam','matchDate','market','selection','odds','stake','confidence','analysis')}, ensure_ascii=False, indent=1))
print("tipster СД:", json.dumps(b0.get('tipster'), ensure_ascii=False)[:300])

# Сегодня: все пики
tb = tod['bets'] if isinstance(tod, dict) else tod
print(f"\n== СЕГОДНЯ: /api/bets?tab=today → {len(tb)} ставок ==")
lo_t = dt.datetime(2026, 12, 13, 0, 0, tzinfo=MSK)
hi_t = dt.datetime(2026, 12, 14, 12, 0, tzinfo=MSK)
for b in tb:
    md = msk(b['matchDate'])
    tag = 'TODAY' if lo_t <= md < lo_t + dt.timedelta(days=1) else ('NBA-NIGHT' if lo_t + dt.timedelta(days=1) <= md < hi_t else 'OTHER')
    print(f"  {tag} {md.strftime('%d.%m %H:%M')} МСК | {b.get('league')} | {b.get('homeTeam')} — {b.get('awayTeam')} | {b.get('selection')} | кэф {b.get('odds')} | стейк {b.get('stake')} | conf {b.get('confidence')} | СД={b.get('isBetOfDay')} | {(b.get('tipster') or {}).get('name')} | starLogic={b.get('starLogic')} | status={b.get('status')}")

# Сегодня: экспресс текущий
ex = expr.get('express') or {}
print("\n== СЕГОДНЯ: ЭКСПРЕСС (текущий) ==")
print(json.dumps(ex, ensure_ascii=False, indent=1)[:3000])

# Типстеры
print("\n== ТИПСТЕРЫ ==")
for t in (tips if isinstance(tips, list) else tips.get('tipsters', [])):
    print(f"  {t.get('name')} | {t.get('role')} | {t.get('sport')} | W{t.get('wins')}/L{t.get('losses')}")
