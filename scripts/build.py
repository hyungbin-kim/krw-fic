#!/usr/bin/env python3
"""Build pipeline for the KRW rates & FX dashboard.

Two commands:

  ingest   data/raw/*.xlsx  ->  data/master.csv + data/series.csv
           Merges an Infomax export into the long-format master. Rows already
           present are overwritten only when the new file actually has a value,
           so a short weekly export never erases history.

  pack     data/master.csv  ->  site/meta.json + site/panel.bin
           Produces what the web app fetches. Run in CI; the binary never has
           to be committed.

Why a long-format CSV is the source of truth: git stores every version of a
binary file in full, so committing a 4.5 MB xlsx (or a 1.7 MB panel.bin) each
week adds ~90-230 MB a year and walks into the 1 GB repo guidance within a few
years. A text master deltas to roughly 10 KB per weekly append.

Usage:
  python scripts/build.py ingest data/raw/*.xlsx
  python scripts/build.py pack --b64        # --b64 for hosts that won't serve .bin
"""
import argparse
import base64
import csv
import datetime
import json
import os
import re
import struct
import sys

import openpyxl

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MASTER = os.path.join(ROOT, "data", "master.csv")
MPC = os.path.join(ROOT, "data", "mpc.csv")
CATALOG = os.path.join(ROOT, "data", "series.csv")
SITE = os.path.join(ROOT, "site")

# ----------------------------------------------------------------- tenors
TENOR_RE = re.compile(r"(\d+)\s*(일|주|개월|년)\s*\)?\s*$")
ASCII_TENOR_RE = re.compile(r"(ON|TN|(\d+)\s*([WMY]))\s*\)?\s*$", re.I)
UNIT_YEARS = {"일": 1 / 365, "주": 7 / 365, "개월": 1 / 12, "년": 1.0}


def parse_tenor(name):
    s = name.strip()
    m = TENOR_RE.search(s)
    if m:
        n, u = int(m.group(1)), m.group(2)
        yrs = n * UNIT_YEARS[u]
        if u == "일":
            lab = f"{n}D"
        elif u == "주":
            lab = f"{n}W"
        elif u == "개월":
            lab = f"{n // 12}Y" if n % 12 == 0 else f"{n}M"
        else:
            lab = f"{n}Y"
        return lab, yrs
    m = ASCII_TENOR_RE.search(s)
    if m:
        tok = m.group(1).upper().replace(" ", "")
        if tok == "ON":
            return "ON", 1 / 365
        if tok == "TN":
            return "TN", 2 / 365
        n, u = int(m.group(2)), m.group(3).upper()
        return f"{n}{u}", {"W": 7 / 365, "M": 1 / 12, "Y": 1.0}[u] * n
    return None, None


# An Infomax block can carry several value columns for one instrument. The
# close-equivalent keeps the plain id; the rest get a suffix so open/high/low
# ride alongside without colliding.
FIELD_SUFFIX = {
    # close-equivalents seen in these exports
    "중간값": ("", ""), "종가": ("", ""), "대표수익률": ("", ""), "현재가": ("", ""),
    "MID": ("", ""), "MID종가": ("", ""),
    # open / high / low, whenever they are added to the export
    "시가": ("_OPEN", " Open"), "MID시가": ("_OPEN", " Open"), "OPEN": ("_OPEN", " Open"),
    "고가": ("_HIGH", " High"), "MID고가": ("_HIGH", " High"), "HIGH": ("_HIGH", " High"),
    "저가": ("_LOW", " Low"), "MID저가": ("_LOW", " Low"), "LOW": ("_LOW", " Low"),
    "MAR": ("_MAR", " MAR"),
    # the futures export carries price and cheapness side by side; classify()
    # tells them apart by field, so neither needs a suffix added here
    "저평가": ("", ""),
    # vendor-computed day-over-day change, in the series' own unit
    "전일대비": ("_CHG", " Chg"), "MID전일대비": ("_CHG", " Chg"),
}


def classify(name, field):
    """Infomax series name + field -> (id, label, group, unit, tenorYears)."""
    n = name.strip()
    # Policy rates carry no tenor and must be matched before parse_tenor, whose
    # ASCII pass would otherwise read the "(FFR)" suffix as a tenor token.
    if "기준금리" in n:
        if n.startswith("한국") or "한국" in n:
            return "BOK_BASE", "BOK Base Rate", "POLICY", "PCT", None
        if n.startswith("미국") or "FFR" in n or "연방기금" in n:
            return "FFR_UPPER", "Fed Funds Upper", "POLICY", "PCT", None
    tl, yrs = parse_tenor(n)
    if "USDKRW" in n and "스팟" in n:
        if field == "MAR":
            return "USDKRW_MAR", "USDKRW MAR", "FX", "KRW", None
        return "USDKRW", "USDKRW Spot", "FX", "KRW", None
    if "스왑포인트" in n:
        return f"FXSW_{tl}", f"FX Swap {tl}", "FXSWAP", "JEON", yrs
    if "CD(91" in n:
        return "CD91", "CD 91D", "CD", "PCT", 91 / 365
    if "국고채권" in n:
        return f"KTB_{tl}", f"KTB {tl}", "KTB", "PCT", yrs
    if "CRS" in n:
        return f"CCS_{tl}", f"CCS {tl}", "CCS", "PCT", yrs
    if "IRS" in n and "원화" in n:
        return f"IRS_{tl}", f"IRS {tl}", "IRS", "PCT", yrs
    if "SOFR" in n:
        return f"SOFR_{tl}", f"SOFR OIS {tl}", "SOFR", "PCT", yrs
    # KTB futures. The tenor leads the name here ("3년국채 연결") instead of
    # trailing it, so parse_tenor - anchored at the end - never sees it.
    if "국채" in n and ("연결" in n or "선물" in n):
        m = re.search(r"(\d+)\s*년", n)
        if m:
            k = int(m.group(1))
            tl, yrs = f"{k}Y", float(k)
            if field == "저평가":
                return (f"KTBF_{tl}_CHEAP", f"KTB Futures {tl} Cheapness",
                        "KTBF_CHEAP", "PT", yrs)
            return f"KTBF_{tl}", f"KTB Futures {tl}", "KTBF", "PT", yrs
    return None


# A rate or a price is never exactly 0.000 -- the feed writes 0 where there was
# no quote. Swap points (JEON) legitimately sit at and cross zero, and so does
# futures cheapness: it is 0 on 5% of days and negative on 65% of them, so it
# is exempted below the way a day-change series is.
ZERO_IS_MISSING = {"PCT", "KRW", "PT"}
ZERO_IS_REAL_SUFFIX = ("_CHG", "_CHEAP")

# Cross-checking 249k vendor day-changes against differences computed from the
# levels agreed 98.2% of the time, but USDKRW agreed only 22%: the level comes
# from 중간값 while the vendor change tracks a different price field (and not
# MAR either, at 0.9%). Mixing them means the MPC tab would report a move the
# level never made. Until the matching close column is exported, USDKRW is
# differenced off its own level like any derived indicator.
DROP_SERIES = {"USDKRW_CHG", "USDKRW_MAR_CHG"}


# ----------------------------------------------------------------- ingest
def read_workbook(path):
    """-> (catalog dict, {(sid, date): value})"""
    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    ws = wb[wb.sheetnames[0]]
    rows = ws.iter_rows(values_only=True)
    next(rows)
    r1, r2 = list(next(rows)), list(next(rows))
    ncol = len(r2)

    cat, reg, cur = {}, [], None
    i = 0
    while i < ncol:
        if r2[i] == "일자":
            if r1[i]:
                cur = str(r1[i])
            j = i + 1
            while j < ncol and r2[j] != "일자":
                if r2[j] is not None:
                    fld = str(r2[j])
                    c = classify(cur, fld)
                    if c is None:
                        print(f"  ! skipped column: {cur} / {fld}", file=sys.stderr)
                    else:
                        sid, label, group, unit, yrs = c
                        if fld not in FIELD_SUFFIX:
                            print(f"  ! unmapped field '{fld}' on {cur} - treating "
                                  f"it as the close; add it to FIELD_SUFFIX if that "
                                  f"is wrong", file=sys.stderr)
                        suf, lsuf = FIELD_SUFFIX.get(fld, ("", ""))
                        if suf and not sid.endswith(suf):
                            sid, label = sid + suf, label + lsuf
                        if sid is None or "None" in str(sid):
                            raise SystemExit(f"FATAL: cannot parse tenor from '{cur}'")
                        if sid in DROP_SERIES:
                            j += 1
                            continue
                        if sid in cat and cat[sid]["source"] != cur.strip():
                            raise SystemExit(
                                f"FATAL: id collision '{sid}'\n  {cat[sid]['source']}\n  {cur.strip()}")
                        cat[sid] = dict(id=sid, label=label, group=group, unit=unit,
                                        tenorYears=yrs, source=cur.strip(),
                                        field=str(r2[j]), zerosDropped=0)
                        reg.append((i, j, sid, unit))
                j += 1
            i = j
        else:
            i += 1

    vals = {}
    for row in rows:
        for dcol, vcol, sid, unit in reg:
            d = row[dcol] if dcol < len(row) else None
            v = row[vcol] if vcol < len(row) else None
            if d is None or not isinstance(v, (int, float)):
                continue
            # A level of exactly 0 is a non-quote; a CHANGE of exactly 0 is a
            # real observation (the rate did not move), so never scrub those.
            if (v == 0.0 and unit in ZERO_IS_MISSING
                                and not sid.endswith(ZERO_IS_REAL_SUFFIX)):
                cat[sid]["zerosDropped"] += 1       # keep the record
                continue
            if isinstance(d, (datetime.datetime, datetime.date)):
                ds = d.strftime("%Y-%m-%d")
            else:
                continue
            vals[(sid, ds)] = float(v)
    wb.close()
    return cat, vals


def load_master():
    data, cat = {}, {}
    if os.path.exists(MASTER):
        with open(MASTER, newline="", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                data[(r["series_id"], r["date"])] = float(r["value"])
    if os.path.exists(CATALOG):
        with open(CATALOG, newline="", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                r["tenorYears"] = float(r["tenorYears"]) if r["tenorYears"] else None
                r["zerosDropped"] = int(r.get("zerosDropped") or 0)
                cat[r["id"]] = r
    return data, cat


def cmd_ingest(files):
    data, cat = load_master()
    before = len(data)
    for p in files:
        c, v = read_workbook(p)
        cat.update(c)
        data.update(v)
        print(f"{os.path.basename(p)}: {len(c)} series, {len(v)} values")

    os.makedirs(os.path.dirname(MASTER), exist_ok=True)
    with open(MASTER, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["date", "series_id", "value"])
        for (sid, d) in sorted(data, key=lambda k: (k[1], k[0])):
            w.writerow([d, sid, repr(data[(sid, d)]).rstrip("0").rstrip(".")
                        if "." in repr(data[(sid, d)]) else data[(sid, d)]])
    with open(CATALOG, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, ["id", "label", "group", "unit", "tenorYears",
                               "source", "field", "zerosDropped"])
        w.writeheader()
        for sid in sorted(cat):
            w.writerow(cat[sid])
    print(f"master.csv: {before} -> {len(data)} values, {len(cat)} series")


# ----------------------------------------------------------------- pack
def load_mpc():
    """data/mpc.csv -> [{date, rate, changeBp}], oldest first.

    date      decision day (본회의일)
    rate      base rate set that day, in percent
    change_bp move in basis points; 0 for a hold
    """
    if not os.path.exists(MPC):
        return []
    out, seen = [], set()
    with open(MPC, newline="", encoding="utf-8-sig") as f:
        for ln, r in enumerate(csv.DictReader(f), start=2):
            d = (r.get("date") or "").strip()
            if not d:
                continue
            if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", d):
                raise SystemExit(f"mpc.csv line {ln}: bad date {d!r}, want YYYY-MM-DD")
            if d in seen:
                raise SystemExit(f"mpc.csv line {ln}: duplicate date {d}")
            seen.add(d)
            e = {"date": d}
            if (r.get("rate") or "").strip():
                e["rate"] = float(r["rate"])
            cb = (r.get("change_bp") or "").strip()
            e["changeBp"] = float(cb) if cb else 0.0
            out.append(e)
    out.sort(key=lambda x: x["date"])
    return out


# A vendor screen sometimes carries a column that exists but was never quoted:
# the export fills every row with 0.00, and once the desk does start quoting the
# tenor, the real numbers appear. Nothing in the file distinguishes the two, so
# the placeholder block reads as thousands of observations of "zero", which then
# flows into every mean, sigma and correlation. Two tells separate it from a
# genuine quote. Both are needed - each alone has a false positive.
#
#   Long runs of exact zeros. A swap point legitimately prints 0.00 on a day,
#   but not for weeks on end. Across every level series in this dataset the
#   longest honest run is 8 rows (FX Swap 1W, March 2012), so the threshold sits
#   far outside anything real. _CHG series are exempt: there "unchanged" IS the
#   observation, and CD 91 honestly sits still for months (a 177-row run).
#
#   Islands. Split what survives into clusters, cutting wherever the series goes
#   quiet for more than half a year, and discard any cluster too small to be a
#   quoted market. A desk that is making a price prints at least weekly, so a
#   handful of rows marooned in an otherwise silent decade is a stray keystroke
#   in the vendor's history. A series that is simply young - one short cluster
#   and nothing else - is left alone; only a remnant beside a real body goes.
ZERO_RUN_MIN = 20     # rows; honest maximum observed anywhere is 8
QUIET_MIN = 120       # rows of silence that start a new cluster, ~6 months
CLUSTER_MIN = 20      # a cluster smaller than this, beside a real one, is noise


def scrub_placeholders(bysid, didx):
    """Drop never-quoted placeholder blocks in place. Returns {sid: n_dropped}."""
    out = {}
    for sid, rows in bysid.items():
        if sid.endswith("_CHG"):
            continue
        # a calendar-published series carries rows off the market axis; those
        # are dropped at pack time and take no part in this
        rows = [r for r in rows if r[0] in didx]
        bysid[sid] = rows
        rows.sort()
        keep = [True] * len(rows)

        run = 0
        for i in range(len(rows) + 1):
            isz = i < len(rows) and rows[i][1] == 0.0
            if isz:
                run += 1
            else:
                if run >= ZERO_RUN_MIN:
                    for j in range(i - run, i):
                        keep[j] = False
                run = 0

        live = [i for i, k in enumerate(keep) if k]
        clusters, cur = [], []
        prev = None
        for i in live:
            at = didx[rows[i][0]]
            if prev is not None and at - prev > QUIET_MIN:
                clusters.append(cur)
                cur = []
            cur.append(i)
            prev = at
        if cur:
            clusters.append(cur)
        if len(clusters) > 1 and max(len(c) for c in clusters) >= CLUSTER_MIN:
            for c in clusters:
                if len(c) < CLUSTER_MIN:
                    for i in c:
                        keep[i] = False

        n_drop = keep.count(False)
        if n_drop:
            out[sid] = n_drop
            kept = [r for r, k in zip(rows, keep) if k]
            bysid[sid] = kept
            # The vendor day-change twin was exempt from the zero-run test, so
            # it still carries the placeholder era. Trim it to the level's real
            # span: a day-change for a day that had no quote is not a move.
            twin = bysid.get(sid + "_CHG")
            if twin and kept:
                lo, hi = kept[0][0], kept[-1][0]
                bysid[sid + "_CHG"] = [r for r in twin if lo <= r[0] <= hi]
    return out


# A single missing business day inside a series that quotes either side of it is
# a dropped cell, not a market event, and the desk convention is to carry the
# previous close across it. The trap is the date axis: it is the union of the
# KRW and USD calendars, so every Korean public holiday shows up as a one-day
# hole in all KRW series while the US trades through. Filling those would invent
# 2,608 quotes on days the Seoul market was shut. So a hole is filled only when
# the series' own market was actually open - measured by how many of its peers
# quoted that day - which leaves the ~320 real vendor drops.
KRW_GROUPS = {"FX", "FXSWAP", "CD", "IRS", "CCS", "KTB", "KTBF", "KTBF_CHEAP"}
USD_SERIES = {"FFR_UPPER"}
MARKET_OPEN_SHARE = 0.5


def market_of(sid, group):
    if sid in USD_SERIES or group == "SOFR":
        return "USD"
    return "KRW"



def fill_single_day_gaps(cols, order, cat, nd):
    """Carry the previous close across isolated one-day holes. -> {sid: n}"""
    live, quoted = {}, {}
    for mkt in ("KRW", "USD"):
        ids = [i for i, sid in enumerate(order)
               if not sid.endswith("_CHG")
               and market_of(sid, cat[sid]["group"]) == mkt]
        n_live = [0] * nd
        n_quote = [0] * nd
        for k in ids:
            c = cols[k]
            idx = [i for i, v in enumerate(c) if v == v]
            if not idx:
                continue
            for i in range(idx[0], idx[-1] + 1):
                n_live[i] += 1
                if c[i] == c[i]:
                    n_quote[i] += 1
        live[mkt], quoted[mkt] = n_live, n_quote

    out = {}
    for k, sid in enumerate(order):
        mkt = market_of(sid.replace("_CHG", ""), cat[sid]["group"])
        n_live, n_quote = live[mkt], quoted[mkt]
        c = cols[k]
        idx = [i for i, v in enumerate(c) if v == v]
        if len(idx) < 2:
            continue
        n = 0
        for i in range(idx[0] + 1, idx[-1]):
            if c[i] == c[i] or c[i - 1] != c[i - 1] or c[i + 1] != c[i + 1]:
                continue
            if n_live[i] and n_quote[i] / n_live[i] >= MARKET_OPEN_SHARE:
                c[i] = c[i - 1]
                n += 1
        if n:
            out[sid] = n
    return out


def cmd_pack(b64):
    data, cat = load_master()
    if not data:
        raise SystemExit("master.csv is empty - run `ingest` first")

    # The date axis is the union of the two markets' business days. Policy rates
    # are published on a calendar basis - the same number on a Saturday as on
    # the Friday - so they are sampled onto that axis rather than allowed to put
    # 2,283 non-trading days on every chart.
    market_dates = {d for (sid, d) in data if cat[sid]["group"] != "POLICY"}
    dates = sorted(market_dates)
    didx = {d: i for i, d in enumerate(dates)}
    order = sorted(cat, key=lambda s: (
        ["FX", "FXSWAP", "CD", "IRS", "CCS", "KTB", "KTBF", "KTBF_CHEAP",
         "SOFR", "POLICY"].index(cat[s]["group"])
        if cat[s]["group"] in ["FX", "FXSWAP", "CD", "IRS", "CCS", "KTB", "KTBF", "KTBF_CHEAP",
         "SOFR", "POLICY"] else 99,
        cat[s]["tenorYears"] or 0))
    nd, ns = len(dates), len(order)
    NAN = float("nan")

    bysid = {}
    for (s, d), v in data.items():
        bysid.setdefault(s, []).append((d, v))

    placeholders = scrub_placeholders(bysid, didx)

    # Columns are laid out first and the stats taken afterwards, because the
    # gap fill needs to see every series at once to tell a holiday from a drop.
    cols, counts = [], []
    for sid in order:
        col = [NAN] * nd
        zeros = raw_n = 0
        for d, v in bysid.get(sid, ()):
            if d not in didx:
                continue
            raw_n += 1
            if v == 0.0:
                zeros += 1
            col[didx[d]] = v
        cols.append(col)
        counts.append((zeros, raw_n))

    filled = fill_single_day_gaps(cols, order, cat, nd)

    meta_series = []
    for k, sid in enumerate(order):
        col = cols[k]
        zeros, raw_n = counts[k]
        present = [i for i, v in enumerate(col) if v == v]
        first, last = (present[0], present[-1]) if present else (-1, -1)

        longest, run, start, worst_at = 0, 0, None, None
        if present:
            for i in range(first, last + 1):
                if col[i] != col[i]:
                    run += 1
                    if run == 1:
                        start = i
                else:
                    if run > longest:
                        longest, worst_at = run, start
                    run = 0
            if run > longest:
                longest, worst_at = run, start

        vals = [v for v in col if v == v]
        c = cat[sid]
        dropped = int(c.get("zerosDropped") or 0)
        ph = int(placeholders.get(sid, 0))
        total = raw_n + dropped
        zshare = (zeros + dropped) / total if total else 0.0
        meta_series.append(dict(
            id=sid, label=c["label"], group=c["group"], unit=c["unit"],
            tenorYears=c["tenorYears"], source=c["source"], field=c["field"],
            offset=k * nd, n=len(vals), firstIdx=first, lastIdx=last,
            firstDate=dates[first] if first >= 0 else None,
            lastDate=dates[last] if last >= 0 else None,
            missingInRange=(last - first + 1 - len(vals)) if first >= 0 else 0,
            longestGap=longest,
            longestGapFrom=dates[worst_at] if worst_at is not None else None,
            min=min(vals) if vals else None, max=max(vals) if vals else None,
            zeroShare=round(zshare, 4), zerosDropped=dropped,
            placeholderDropped=ph, gapsFilled=int(filled.get(sid, 0)),
            lowQuality=(f"{zshare*100:.1f}% of observations are exactly zero "
                        f"- likely not quoted"
                        if zshare > 0.5 and not sid.endswith("_CHG") else None),
        ))

    mpc = load_mpc()

    os.makedirs(SITE, exist_ok=True)
    blob = b"".join(struct.pack(f"<{nd}f", *c) for c in cols)
    with open(os.path.join(SITE, "panel.bin"), "wb") as f:
        f.write(blob)
    panel_file = "panel.bin"
    if b64:
        panel_file = "panel.b64.txt"
        with open(os.path.join(SITE, panel_file), "w") as f:
            f.write(base64.b64encode(blob).decode("ascii"))

    with open(os.path.join(SITE, "meta.json"), "w", encoding="utf-8") as f:
        json.dump(dict(
            generated=datetime.datetime.now(datetime.timezone.utc)
                      .strftime("%Y-%m-%dT%H:%M:%SZ"),
            nDates=nd, nSeries=ns, panelFile=panel_file, mpc=mpc,
            dates=dates, series=meta_series), f, ensure_ascii=False, separators=(",", ":"))

    print(f"packed {ns} series x {nd} dates ({dates[0]} .. {dates[-1]})")
    if mpc:
        inr = [m for m in mpc if dates[0] <= m["date"] <= dates[-1]]
        print(f"  MPC dates: {len(mpc)} ({len(inr)} inside the data range)")
    else:
        print("  MPC dates: none (data/mpc.csv absent) - 금통위 tab will show setup help")
    print(f"  site/{panel_file}  {os.path.getsize(os.path.join(SITE, panel_file))/1e6:.2f} MB")
    print(f"  site/meta.json     {os.path.getsize(os.path.join(SITE,'meta.json'))/1e6:.2f} MB")
    nfill = sum(filled.values())
    if nfill:
        top = sorted(filled.items(), key=lambda x: -x[1])[:4]
        print(f"  filled {nfill} isolated one-day gaps with the previous close "
              f"across {len(filled)} series "
              f"({', '.join(f'{k} {v}' for k, v in top)}...)")
    ph = [m for m in meta_series if m["placeholderDropped"]]
    for m in sorted(ph, key=lambda m: -m["placeholderDropped"]):
        print(f"  scrubbed {m['placeholderDropped']:5d} never-quoted placeholder rows "
              f"from {m['id']} -> real history starts {m['firstDate']}")
    warn = [m for m in meta_series if m["lowQuality"]]
    for m in warn:
        print(f"  ! {m['id']}: {m['lowQuality']}")


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    pi = sub.add_parser("ingest", help="merge xlsx exports into data/master.csv")
    pi.add_argument("files", nargs="+")
    pp = sub.add_parser("pack", help="build site/meta.json + panel from master.csv")
    pp.add_argument("--b64", action="store_true",
                    help="also emit base64 twin for hosts that will not serve .bin")
    a = ap.parse_args()
    if a.cmd == "ingest":
        cmd_ingest(a.files)
    else:
        cmd_pack(a.b64)
