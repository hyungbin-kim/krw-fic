# KRW Rates & FX Analytics

A static dashboard over 20 years of Korean rates and FX: USDKRW spot and swap
points, KRW IRS, USDKRW CCS, CD 91D, KTB and USD SOFR OIS. No server — every
calculation runs in the browser.

Current data: **172 raw series × 5,025 business days (2006-11-27 → 2026-12-01)**,
plus 199 derived indicators, including KTB futures with their cheapness, the BOK
base rate and the Fed funds upper bound.

---

## Layout

```
data/
  master.csv        single source of truth, long format (date, series_id, value). committed
  series.csv        series catalogue (name, group, unit, tenor, source). committed
  mpc.csv           BOK decision dates (date, rate, change_bp). committed
  raw/              Infomax xlsx exports. NOT committed (.gitignore)
scripts/
  build.py          ingest (xlsx → master.csv) / pack (master.csv → site)
  make_mpc.py       BOK decision calendar → data/mpc.csv
site/
  index.html        shell and styles
  app.js            analytics engine, charts and UI. no external dependencies
  meta.json         generated. not committed
  panel.bin         generated. not committed
```

### Why master.csv is the source of truth

Git stores **every version of a binary file in full**. Committing a 4.5 MB xlsx
or a 1.7 MB panel.bin every week adds 90–230 MB a year and walks into GitHub's
1 GB repo guidance within a few years. A long-format text master deltas to about
10 KB per weekly append. The binary is built in CI and never enters git history.

---

## Setup

```bash
pip install openpyxl

# drop the Infomax exports in data/raw/ then
python scripts/build.py ingest data/raw/*.xlsx
python scripts/build.py pack

# serve locally (file:// blocks the fetch calls)
cd site && python -m http.server 8000
```

On GitHub, set **Settings → Pages → Source to "GitHub Actions"** and every push
to `main` deploys.

---

## Weekly update

```bash
# 1. overwrite the files in data/raw/ with a fresh Infomax export
python scripts/build.py ingest data/raw/*.xlsx

# 2. review and commit
git diff --stat data/master.csv
git add data/master.csv data/series.csv && git commit -m "data: 2026-12-02" && git push
```

Actions rebuilds the panel and deploys, about a minute. `ingest` **merges** —
it only overwrites a (series, date) cell when the new file actually has a value,
so a three-month export will not erase history.

---

## Deploying

The site is static: no server, every number computed in the browser. It is built
and published by `.github/workflows/pages.yml` on every push to `main`.

```bash
gh repo create <name> --public --source=. --remote=origin --push
```

The workflow asks the API to enable Pages itself, so a first deploy normally
needs nothing else; if it reports `Get Pages site failed`, set **Settings →
Pages → Source: GitHub Actions** and re-run. The first deploy takes a couple of
minutes; after that the site lives at `https://<user>.github.io/<name>/`.

`DEPLOY.md` walks through the same thing without a terminal, using GitHub
Desktop or the browser alone.

Two things decide whether this works:

- **The repository has to be public**, unless the account is on a paid plan.
  A Pages site is public either way — making the repository private does not
  make the site private, it only hides the source.
- **Pages must be set to build from GitHub Actions**, not from a branch. The
  workflow uploads `site/` as an artifact; a branch-based Pages source would
  serve the repository root instead and the panel would never be built.

`site/meta.json` and `site/panel.bin` are generated, so they are in
`.gitignore` and CI rebuilds them from `data/master.csv` on every deploy. To
preview locally, run `python scripts/build.py pack` first and serve `site/`.

### Updating the data

```bash
python scripts/build.py ingest <new-export>.xlsx   # merges into data/master.csv
git commit -am "data through YYYY-MM-DD" && git push
```

The push triggers the workflow, which packs the panel and redeploys. `ingest`
merges by date and series id, so re-exporting an overlapping window is safe.

### On a phone

The layout reflows and the page itself never scrolls sideways. The tab strip
and any table wider than the screen scroll horizontally on their own; the tab
strip fades on whichever side has more behind it. The charts are canvas and
respond to touch, but a twenty-year daily series on a 390px screen is a
compromise — the Carry, Data and Series tabs read better on a phone than the
chart tabs do.

---

## Carry and roll-down

The Carry & Roll tab prices today's curves rather than reading a series. For any
position that gains when its rate falls — a swap receiver, a long bond:

```
carry = F(h->n) - S(n)        what the forward adds over spot
roll  = S(n)    - S(n-h)      sliding down an unchanged curve
total = F(h->n) - S(n-h)      what it makes if the curve does not move
```

`F(h->n)` is the forward par rate, so carry and roll are not added by hand; the
forward already contains both. The same total also equals the roll plus the
coupon accrual divided by the remaining annuity, and the two routes agree to
0.05bp — that cross-check is what keeps the signs honest, since the accrual is
an annualised rate earned for only `h` years and adding it to a rate-space roll
without dividing by the annuity overstates carry roughly tenfold.

**Curves.** Each product is bootstrapped sequentially onto log discount factors
on a quarterly grid, and every curve reprices the par rates it was built from to
0.0000 bp — shown in the tab so the check is visible rather than claimed. The
interpolation hardly matters: linear-on-par, linear-on-log-DF and monotone-cubic
-on-zero agree inside 0.07 bp, because both `S(n)` and `F(h->n)` are anchored by
quoted instruments and the interpolation largely cancels in the difference.

**Short anchors**, which do matter. The 3M point is not quoted — the shortest
IRS is 6M — and the front carry rests on it. IRS is anchored on CD 91, its own
floating index; CCS and FX swaps on the KRW rate implied by the 3M FX swap
points against SOFR, because that is where their KRW leg is actually funded.
Anchoring the cross-currency curves on CD would double-count the basis. Moving
the anchor 10bp moves 1Y carry by about 7bp and 10Y by 0.6bp.

**KTB** has no par-swap curve to bootstrap. A benchmark is taken at exactly its
nominal term, bought at par and financed in repo; the breakeven forward price is
`P(1 + r·h)` less the coupon accrued, and its yield at the shortened maturity is
the forward yield. The repo rate is an input on the tab because the answer is
sensitive to it — about 1bp of 3Y carry per 5bp of repo.

**Aging, not rescheduling.** Holding a swap does not move its coupons: the
remaining payments stay on the original quarterly grid and the first period left
is a stub. Generating dates from the horizon instead was worth 20bp of nonsense
on a one-month horizon and nothing at all on three months, where the stub
happens to be a full quarter.

**Spreads** are reported for the position that gains when the spread rises, so
`X = A - B` is short A and long B; flies are short two of the belly against one
of each wing. Weights are 1:1 in rate space, matching how these series are
defined here — a DV01-neutral trade would weight the legs differently.

An aged tenor that falls off the short end of a curve is reported as such rather
than filled: the CCS and KTB curves start at 1Y, so a 1Y position has no 9M
point to roll to.

The engine is cross-checked against an independent numpy/scipy implementation
(`scripts/curve.py`, `scripts/carry.py`); the two agree on every tenor of every
product.

---

## Data handling

**An exact zero in a rate or price series is treated as "not quoted" and
dropped.** Cases confirmed in the source:

- USDKRW: 2024-12-31 and 2025-12-31 are 0, with 1,470.9 / 1,471.2 either side
- CCS: 137 values during the 2008–09 CRS freeze. CCS 10Y runs 2.5% → exactly
  0.000 → 2.45%

Swap points genuinely cross zero, so theirs are left alone. **Zeros in the
day-change series are also left alone** — a change of exactly 0 means the rate
did not move, which is a real observation, not a gap. Dropped counts are kept in
`series.csv` under `zerosDropped` and shown in the Series tab.

**Never-quoted placeholder blocks are removed.** A vendor screen sometimes
carries a tenor that exists as a column but was never priced: the export fills
every row with 0.00, and real numbers appear only once the desk starts quoting
it. Nothing in the file marks the difference, so the block would otherwise read
as thousands of observations of "zero" and flow into every mean, sigma and
correlation. Two tells identify it, and `pack` needs both:

- **Long runs of exact zeros** (20+ rows). A swap point honestly prints 0.00 on
  a day, but not for weeks. The longest honest run across every level series
  here is 8 rows (FX Swap 1W, March 2012), so the threshold sits well clear of
  anything real. `_CHG` series are exempt — there "unchanged" *is* the
  observation, and CD 91D honestly sits still for months (a 177-row run).
- **Marooned clusters.** What survives is split wherever the series goes quiet
  for more than half a year, and a cluster under 20 rows sitting beside a real
  one is discarded. A series that is merely young — one short cluster and
  nothing else — is left alone.

In this dataset the rule fires on exactly two series. **FX Swap ON and TN were
filled with 0.00 from 2006 to 2022** (3,648 and 3,637 rows, plus six isolated
stray values in 2007/2009/2010 while 1W and 1M were quoting normally), then sent
nothing at all for two and a half years. Their real history begins
**2025-01-02**, which is now what the app shows. Counts are kept per series in
`meta.json` under `placeholderDropped` and reported by every build.

**An isolated one-day hole is filled with the previous close.** A single
missing business day between two quotes is a dropped cell, not a market event.
The trap is the date axis: it is the union of the KRW and USD calendars, so
every Korean public holiday appears as a one-day hole in all KRW series while
the US trades through — 2,608 of the 2,928 isolated holes are holidays, not
errors. A hole is therefore filled only when the series' own market was open
that day, measured by how many of its peers quoted. That leaves ~320 real
vendor drops, plus their day-change twins. Counts are in `meta.json` under
`gapsFilled`. Longer gaps are never filled.

**USDKRW uses its own level.** The vendor `전일대비` column for USDKRW tracks a
different price field from the `중간값` level (22% agreement, and not MAR
either at 0.9%), so taking both would make the MPC tab report a move the level
never made. `USDKRW_CHG` is dropped at ingest (`DROP_SERIES`) and USDKRW is
differenced off its own level like any derived indicator. Every other
instrument's vendor change is kept.

**Policy rates are sampled onto the market axis.** The BOK base rate and the
Fed funds upper bound are published on a calendar basis — the same number on a
Saturday as on the Friday. The date axis is built from the market series only,
and the policy rates are read onto it; otherwise they would put 2,283
non-trading days on every chart.

**KTB futures carry two value columns.** The export gives a price and a
cheapness (저평가) per contract, and they need opposite zero handling: a
futures price is never 0, so a zero there is a non-quote, while cheapness is
exactly 0 on 5% of days and negative on 65% of them. Cheapness is therefore
exempted from the zero scrub alongside the day-change series
(`ZERO_IS_REAL_SUFFIX`). The tenor also leads these names — `3년국채 연결`
rather than `...(3년)` — so `parse_tenor`, which is anchored at the end of the
string, never sees it and `classify` reads it directly.

**The FX-swap implied KRW rate runs from a week out, not from three months.**
It needs only the swap point and the matching-tenor SOFR OIS, both of which are
quoted at 1W, 1M and 2M; an earlier version built it in the same loop as the
basis and so inherited the basis's 3M floor, which was a coding shortcut rather
than a reason. ON and TN stay out on their own merits: annualising a one- or
two-day point multiplies it by 365 or 182, so one jeon of quoting granularity is
worth 27bp at ON and 14bp at TN against 0.3bp at 3M, and today's 8-jeon ON point
implies 6.08% where the rest of the curve sits near 3.3%. The **basis** still
starts at 3M, because it needs a KRW leg of matching tenor and IRS has no point
under 6M — below that the only leg available is CD 91 and the tenor mismatch
would swamp the number.

**Curves and flies span more than the benchmark tenors.** Spreading only the
seven benchmarks left the whole front end out: the desk trades 6M, 9M and 18M,
the flies here already used them, and yet 1Y/18M had no curve to sit in.
`CURVE_SET` now gives IRS ten tenors and CCS eight; KTB has no point under a
year and the SOFR short end is money-market rather than curve, so those two
stay on the benchmark set. 1Y/2Y/3Y stops being consecutive once the front
tenors join, so it is named explicitly rather than left to the loop.

**The two markets keep different calendars.** The date axis is the union of the
KRW and USD business days (5,022). CD 91D has 4,949 of them, SOFR OIS 1Y has
1,254, and 1,185 days have both. Correlations align on days where both series
quote before computing anything.

### Day-change data

Alongside the levels, the Infomax `전일대비` / `MID전일대비` columns are stored as
`_CHG` series. The BOK MPC tab uses them as supplied; derived indicators that
have no vendor change are differenced off their own level.

Levels are what the app shows by default. `_CHG` series are plumbing, so they
are kept out of the pickers and appear only in the Series tab. Ordinary
change analysis (the Correlation tab's "Daily change" mode, for instance) is
computed from levels on the fly.

Cross-checking 249k vendor day-changes against differences computed from the
levels gives **98.2% agreement**:

- KTB, CD 91D, FX swap points: **100%**
- IRS, CCS: 99%. Mismatches cluster on year-end and thin-quote days; the large
  CCS ones sit exactly where zeros were scrubbed
- **USDKRW: 22%** — the level comes from `중간값` while the vendor day-change
  tracks a different price field. It does not match the MAR difference either
  (0.9%). The MPC tab uses the vendor number, so USDKRW's level and day-change
  are different series. Export the matching close column to reconcile them

---

## Tabs

Every tab takes an explicit **From / To** date range, and means, standard
deviations, σ bands, z-scores, percentiles and correlations are all recomputed
over that window alone.

| Tab | What it does |
|---|---|
| Time Series | Up to 8 series. Two units share a chart on left/right axes; three or more split into panels. A single selection gets mean ±1σ/2σ bands |
| Spread | Any A−B, plus a builder for custom spreads and flies |
| Correlation | Heatmap on daily changes (default) or levels, pairwise overlap or a pinned common window. Click a cell for scatter, OLS and rolling correlation |
| Curve | Term structure on two dates with the full-history min–max range behind |
| Seasonality | Average move per calendar month across all history, over a year × month heatmap of the individual months |
| BOK MPC | Decision-day close minus previous close, split by hike / cut / hold |
| Data | Raw data browser with CSV download |
| Series | Coverage, gaps and quality flags per series; definitions of every derived indicator |

### Derived indicators (151)

| Group | Definition | Count |
|---|---|---|
| Bond-Swap Spread (IRS−KTB) | IRS minus KTB | 7 |
| ASW (KTB−CCS) | KTB minus CCS | 7 |
| Basis | CCS − IRS across every shared tenor (17) plus FX swap basis (3M, 6M, 9M, 1Y) | 21 |
| IRS / CCS / KTB / SOFR OIS Curve | 21 each, grouped per product | 84 |
| IRS / CCS / KTB / SOFR OIS Fly | 7 each, grouped per product | 28 |
| FX Swap Implied KRW Rate | SOFR plus the swap point (3M, 6M, 9M, 1Y) | 4 |

Curves and flies are built from the benchmark tenors 1, 2, 3, 5, 10, 20 and 30
years, and ordered by front tenor then back tenor (1Y/2Y, 1Y/3Y, … 2Y/3Y, …).
Anything outside that set can be built in the Spread tab; custom indicators are
stored in the browser and appear in every tab's picker.

**FX swap basis matches the KRW leg to the tenor** — CD 91D for 3M, the same
tenor IRS for 6M, 9M and 1Y. 1W, 1M and 2M are not built: IRS has no point under
six months, so the only available leg would be CD 91D and the tenor mismatch
would swamp the basis. Pairing 1Y against CD 91D dropped the correlation with
CCS−IRS from 0.963 to 0.363.

**The implied KRW rate is computed here, not supplied by the feed.** It is
`SOFR + (swap point / 100) / spot / t × 100`, a first-order approximation rather
than the exact `(1 + r_krw·t) / (1 + r_usd·t)`. The difference is under 1 bp at
1Y.

Swap points are assumed to be in **jeon** (1/100 KRW). The data supports it: on
2026-11-25 the 1Y point of −1,530 jeon is −15.30 KRW, which on a spot of 1,343.1
is −1.139%. Subtract that from SOFR 1Y at 4.519% and you get 3.380%, against
CD 91D at 3.390% — covered interest parity holding to within 1 bp.

---

## BOK MPC dates

`data/mpc.csv` holds **166 decisions** (160 inside the data range, 116 holds and
44 changes), generated by `scripts/make_mpc.py` from two sources:

| Source | Range | Content |
|---|---|---|
| BOK 기준금리 추이 | 1999– | rate **changes** only |
| BOK rate-decision calendar | 2011-03– | every decision, **holds included** |

Dates and levels agree on every overlapping entry (2011-03-10, 2012-07-12,
2013-05-09, 2014-08-14, 2015-03-12, 2016-06-09, 2018-11-30, 2022-10-12 and
more), which is what justifies trusting the hold dates in between. Two meetings
the calendar omits were filled from contemporaneous reporting: 2014-07-10 (held
at 2.50) and 2019-02-28 (held at 1.75).

### Coverage

```
2012–2025   complete (12/yr through 2016, 8/yr from 2017, 9 in 2020 incl. the emergency meeting)
2011        9 of 12
2007–2010   rate changes only
```

Where only rate changes are on file the sample is conditioned on the BOK having
moved, so average reactions run high. The app shows the same warning. To fill
2006–2010, add the dates to the `DECISIONS` block in `make_mpc.py`.

`2008-10-27` and `2020-03-16` were **unscheduled** meetings. The BOK rate table
dates the 2020 cut 2020-03-17 because that is the effective date; the
announcement was the 16th, which is what an event study wants.

### Date validation

- all 160 in-range dates fall on real business days in the panel (0 unmatched)
- mean absolute D−1→D+1 move in CD 91D: **16.64 bp on change days, 0.42 bp on
  holds, 0.70 bp on ordinary days**. CD only responds when policy moves, so
  holds looking like ordinary days is the correct result
- KTB 3Y: 10.26 bp on changes, 3.72 bp on holds, 4.13 bp otherwise
- 11 of the 12 largest daily CD 91D moves in 20 years land within a week of a
  decision. The twelfth, 2009-01-08, is the day before the 2009-01-09 cut

Malformed or duplicated rows stop the build and name the line.

---

## Seasonality notes

Each cell is the last quote of that month minus the last quote of the month
before, in the series' own move unit. The base month is read from the full
history, so the first month inside the window is not blank.

The **Mean row at the top is the point of the tab**: the average move for each
calendar month across every year on file. The year rows below are the raw
material behind it.

**The two blocks use different colour scales, and that is deliberate.**
Averaging cancels most of the month-to-month noise, so for USDKRW the means
span about ±15 KRW while single months reach ±59. On one shared scale the Mean
row would be a uniform grey stripe. The legend states both ranges — compare
shades within a block, never across them.

Year rows saturate at the 90th percentile of absolute monthly moves rather than
the maximum, otherwise November and December 2008 (+178 and −209 KRW on
USDKRW) would flatten every other cell.

Hover any cell for its exact value; the Mean row also reports how many years are
behind each average. Tenors that started late have far fewer. With 20 years of
history a monthly mean carries a standard error of roughly a fifth of the
monthly standard deviation, so treat small differences between months as noise.

## Correlation notes

Daily changes are the default because a correlation on levels mostly records a
shared trend and pushes nearly every pair above 0.9.

**Two-axis charts** scale each axis independently, so how closely two lines
appear to track is partly a choice of scaling. Read the number in the
Correlation tab, not the picture.

**Pairwise overlap** is the default, so cells cover different periods — hover
for the period and count. Pin a common window before feeding the matrix to
anything like a PCA; that truncates everything to the shortest series (SOFR OIS,
from 2021-12).

Same-day correlation between USD and KRW rates reads low (0.13–0.18) because of
the time difference: US moves land on the next Korean business day. There is no
lead-lag analysis yet.

---

## Licensing note

A GitHub Pages site is public even when its repository is private; private
publishing requires GitHub Enterprise Cloud
([docs](https://docs.github.com/en/enterprise-cloud@latest/pages/getting-started-with-github-pages/changing-the-visibility-of-your-github-pages-site)).
The data here came off an Infomax terminal and the desk has confirmed that
publishing it is not a problem, so the site is public. If that ever changes,
`site/` is static and will run unmodified behind an internal web server or from
`python -m http.server`.

---

## Public sources worth wiring in

Spot, CD 91D and KTB are available free from the Bank of Korea ECOS OpenAPI with
no usage restriction. Switching those three to ECOS removes the licensing
question for them and lets Actions refresh them automatically. IRS, CCS, swap
points and SOFR OIS have no public 20-year history and still need the terminal.
