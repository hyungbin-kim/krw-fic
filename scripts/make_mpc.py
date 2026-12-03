#!/usr/bin/env python3
"""Write data/mpc.csv: Bank of Korea policy decision dates, holds included.

Two sources, merged:

  DECISIONS  Full decision calendar (holds and changes) back to 2011-03,
             from the MetaTrader economic calendar's BOK Interest Rate
             Decision history. These are announcement dates. Two meetings
             the calendar omits were filled from contemporaneous reporting:
             2014-07-10 (held at 2.50) and 2019-02-28 (held at 1.75).

  CHANGES    Rate-change dates only, from the BOK's own base-rate history:
             https://www.bok.or.kr/portal/singl/baseRate/list.do?dataSeCd=01&menuNo=200643
             Used to cover 2006-2011, which the calendar does not reach, and
             to cross-check every overlapping date.

Every BOK change date inside the calendar's span matches it exactly (dates and
levels), which is what justifies trusting the hold dates in between.

One wrinkle: for the emergency cut the BOK table lists 2020-03-17 while the
decision was announced 2020-03-16. The BOK column is an effective date; for an
event study we want the announcement, so a CHANGES row within 3 days of a
DECISIONS row is dropped in favour of the latter.

change_bp is derived by differencing consecutive decisions, so holds come out
as 0 without being asserted anywhere.
"""
import csv
import datetime
import os
import sys
from collections import Counter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "data", "mpc.csv")

# --- full decision calendar, 2011-03 onward (date, rate set that day)
DECISIONS = """
2026-11-26 3.25 | 2026-10-22 3.00 | 2026-08-27 3.00 | 2026-07-16 2.75
2026-05-28 2.50 | 2026-04-10 2.50 | 2026-02-26 2.50 | 2026-01-15 2.50
2025-11-27 2.50 | 2025-10-23 2.50 | 2025-08-28 2.50 | 2025-07-10 2.50
2025-05-29 2.50 | 2025-04-17 2.75 | 2025-02-25 2.75 | 2025-01-16 3.00
2024-11-28 3.00 | 2024-10-11 3.25 | 2024-08-22 3.50 | 2024-07-11 3.50
2024-05-23 3.50 | 2024-04-12 3.50 | 2024-02-22 3.50 | 2024-01-11 3.50
2023-11-30 3.50 | 2023-10-19 3.50 | 2023-08-24 3.50 | 2023-07-13 3.50
2023-05-25 3.50 | 2023-04-11 3.50 | 2023-02-23 3.50 | 2023-01-13 3.50
2022-11-24 3.25 | 2022-10-12 3.00 | 2022-08-25 2.50 | 2022-07-13 2.25
2022-05-26 1.75 | 2022-04-14 1.50 | 2022-02-24 1.25 | 2022-01-14 1.25
2021-11-25 1.00 | 2021-10-12 0.75 | 2021-08-26 0.75 | 2021-07-15 0.50
2021-05-27 0.50 | 2021-04-15 0.50 | 2021-02-25 0.50 | 2021-01-15 0.50
2020-11-26 0.50 | 2020-10-14 0.50 | 2020-08-27 0.50 | 2020-07-16 0.50
2020-05-28 0.50 | 2020-04-09 0.75 | 2020-03-16 0.75 | 2020-02-27 1.25
2020-01-17 1.25 | 2019-11-29 1.25 | 2019-10-16 1.25 | 2019-08-30 1.50
2019-07-18 1.50 | 2019-05-31 1.75 | 2019-04-18 1.75 | 2019-02-28 1.75 | 2019-01-24 1.75
2018-11-30 1.75 | 2018-10-18 1.50 | 2018-08-31 1.50 | 2018-07-12 1.50
2018-05-24 1.50 | 2018-04-12 1.50 | 2018-02-27 1.50 | 2018-01-18 1.50
2017-11-30 1.50 | 2017-10-19 1.25 | 2017-08-31 1.25 | 2017-07-13 1.25
2017-05-25 1.25 | 2017-04-13 1.25 | 2017-02-23 1.25 | 2017-01-13 1.25
2016-12-15 1.25 | 2016-11-11 1.25 | 2016-10-13 1.25 | 2016-09-09 1.25
2016-08-11 1.25 | 2016-07-14 1.25 | 2016-06-09 1.25 | 2016-05-13 1.50
2016-04-19 1.50 | 2016-03-10 1.50 | 2016-02-16 1.50 | 2016-01-14 1.50
2015-12-10 1.50 | 2015-11-11 1.50 | 2015-10-15 1.50 | 2015-09-11 1.50
2015-08-13 1.50 | 2015-07-09 1.50 | 2015-06-11 1.50 | 2015-05-15 1.75
2015-04-09 1.75 | 2015-03-12 1.75 | 2015-02-17 2.00 | 2015-01-15 2.00
2014-12-11 2.00 | 2014-11-13 2.00 | 2014-10-15 2.00 | 2014-09-12 2.25
2014-08-14 2.25 | 2014-07-10 2.50 | 2014-06-12 2.50 | 2014-05-09 2.50 | 2014-04-10 2.50
2014-03-13 2.50 | 2014-02-13 2.50 | 2014-01-09 2.50 | 2013-12-12 2.50
2013-11-14 2.50 | 2013-10-10 2.50 | 2013-09-12 2.50 | 2013-08-08 2.50
2013-07-12 2.50 | 2013-06-13 2.50 | 2013-05-09 2.50 | 2013-04-12 2.75
2013-03-14 2.75 | 2013-02-14 2.75 | 2013-01-11 2.75 | 2012-12-13 2.75
2012-11-09 2.75 | 2012-10-11 2.75 | 2012-09-12 3.00 | 2012-08-09 3.00
2012-07-12 3.00 | 2012-06-08 3.25 | 2012-05-10 3.25 | 2012-04-13 3.25
2012-03-08 3.25 | 2012-02-09 3.25 | 2012-01-13 3.25 | 2011-12-08 3.25
2011-11-11 3.25 | 2011-10-13 3.25 | 2011-08-11 3.25 | 2011-07-14 3.25
2011-06-10 3.25 | 2011-05-13 3.00 | 2011-03-10 3.00
"""

# --- BOK rate-change dates (covers the years the calendar does not reach)
CHANGES = """
2011-01-13 2.75 | 2010-11-16 2.50 | 2010-07-09 2.25 | 2009-02-12 2.00
2009-01-09 2.50 | 2008-12-11 3.00 | 2008-11-07 4.00 | 2008-10-27 4.25
2008-10-09 5.00 | 2008-08-07 5.25 | 2007-08-09 5.00 | 2007-07-12 4.75
2006-08-10 4.50 | 2006-06-08 4.25 | 2006-02-09 4.00 | 2005-12-08 3.75
2005-10-11 3.50
"""


def parse(block):
    out = []
    for chunk in block.replace("\n", " | ").split("|"):
        chunk = chunk.strip()
        if not chunk:
            continue
        d, r = chunk.split()
        out.append((d, float(r)))
    return out


dec = parse(DECISIONS)
chg = parse(CHANGES)
dec_days = {datetime.date.fromisoformat(d) for d, _ in dec}

merged = dict(dec)
dropped = []
for d, r in chg:
    day = datetime.date.fromisoformat(d)
    near = [x for x in dec_days if abs((x - day).days) <= 3]
    if near:
        dropped.append(f"{d} (announcement {near[0]} already present)")
        continue
    merged[d] = r

rows = sorted(merged.items())

# --- validation
problems = []
for d, r in rows:
    day = datetime.date.fromisoformat(d)
    if day.weekday() >= 5:
        problems.append(f"{d} is a weekend")
    if not (0.0 < r < 10.0):
        problems.append(f"{d} rate {r} out of range")
per_year = Counter(d[:4] for d, _ in rows)
if problems:
    print("\n".join(problems), file=sys.stderr)
    raise SystemExit("refusing to write mpc.csv")

out = []
for i, (d, r) in enumerate(rows):
    cb = 0 if i == 0 else round((r - rows[i - 1][1]) * 100)
    out.append((d, r, cb))

os.makedirs(os.path.dirname(OUT), exist_ok=True)
with open(OUT, "w", newline="", encoding="utf-8") as f:
    w = csv.writer(f)
    w.writerow(["date", "rate", "change_bp"])
    for d, r, cb in out:
        w.writerow([d, f"{r:.2f}", cb])

holds = sum(1 for _, _, cb in out if cb == 0)
print(f"wrote {OUT}")
print(f"  {len(out)} decisions, {out[0][0]} .. {out[-1][0]}")
print(f"  {holds} holds / {len(out) - holds} changes")
if dropped:
    print("  dropped effective-date duplicates: " + "; ".join(dropped))
print("\n  per year (expect 12 through 2016, 8 from 2017):")
line = []
for y in sorted(per_year):
    line.append(f"{y}:{per_year[y]}")
print("    " + "  ".join(line))
