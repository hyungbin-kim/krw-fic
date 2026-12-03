/* KRW Rates & FX Analytics — engine + UI
   Data: Infomax exports (USDKRW spot/swap points, KRW IRS, CCS, CD91, KTB, USD SOFR OIS)
   No external dependencies. */
'use strict';

// ============================================================ state
let META = null, DATES = [], PANEL = null, ND = 0;
const SMAP = Object.create(null);         // id -> raw series meta
const DERIV = Object.create(null);        // id -> derived meta
const CACHE = Object.create(null);        // id -> Float64Array
const OBS = Object.create(null);          // id -> Int32Array of indices with data
let dateIdx = Object.create(null);

const UNIT_LABEL = { PCT: '%', KRW: 'KRW', JEON: 'jeon', BP: 'bp', PT: 'pt' };
const GROUP_LABEL = {
  FX: 'USDKRW', FXSWAP: 'FX Swap Points', IRS: 'KRW IRS', CCS: 'USDKRW CCS',
  CD: 'CD', KTB: 'KTB', SOFR: 'USD SOFR OIS',
  D_BSS: 'Bond-Swap Spread (IRS−KTB)', D_ASW: 'ASW (KTB−CCS)', D_BASIS: 'Basis',
  D_CURVE_IRS: 'IRS Curve', D_CURVE_CCS: 'CCS Curve',
  D_CURVE_KTB: 'KTB Curve', D_CURVE_SOFR: 'SOFR OIS Curve',
  POLICY: 'Policy Rate',
  KTBF: 'KTB Futures', KTBF_CHEAP: 'KTB Futures Cheapness',
  D_FLY_IRS: 'IRS Fly', D_FLY_CCS: 'CCS Fly',
  D_FLY_KTB: 'KTB Fly', D_FLY_SOFR: 'SOFR OIS Fly',
  D_FXIMP: 'FX Swap Implied KRW Rate',
  D_DAY: 'Intraday Change (Close−Open)', D_OTHER: 'Other', D_CUSTOM: 'Custom',
  CHG: 'Day Change (vendor)', OHLC: 'Open / High / Low',
};
const GROUP_ORDER = [
  // instruments first, then curves, flies, and the cross-product spreads
  'FX', 'FXSWAP', 'D_FXIMP',
  // the policy rates anchor everything below them, so they head the rates block
  'POLICY',
  'KTB', 'KTBF', 'KTBF_CHEAP', 'CD', 'IRS', 'CCS', 'SOFR',
  'D_CURVE_KTB', 'D_CURVE_IRS', 'D_CURVE_CCS', 'D_CURVE_SOFR',
  'D_FLY_KTB', 'D_FLY_IRS', 'D_FLY_CCS', 'D_FLY_SOFR',
  'D_BSS', 'D_ASW', 'D_BASIS',
  'D_DAY', 'D_OTHER', 'D_CUSTOM', 'OHLC', 'CHG'];
// short product names for labels inside the per-product curve/fly groups
const PROD = { IRS: 'IRS', CCS: 'CCS', KTB: 'KTB', SOFR: 'SOFR OIS' };
// plumbing groups: real series, but they would double the pickers
const HIDDEN_GROUPS = new Set(['CHG', 'OHLC']);

const SERIES_COLORS_L = ['#257de0','#f47230','#00b894','#f2a600','#ee7fac','#008a17','#6a4ce2','#ec4647'];
const SERIES_COLORS_D = ['#338ced','#e76624','#00a888','#d28e05','#e24d8b','#0aac23','#9887ef','#eb6263'];
const MAX_SERIES = 8;

// Benchmark tenors used to generate curves and flies. The full tenor set would
// produce 171 IRS pairs alone; anything outside this list is still reachable
// through the custom builder.
const BENCH = ['1Y', '2Y', '3Y', '5Y', '10Y', '20Y', '30Y'];
/* Curves and flies are spread across these tenors, per product. BENCH alone
   left the whole front end out: the KRW desk trades 6M, 9M and 18M, the flies
   here already used them, and yet 1Y/18M had no curve to sit in. KTB has no
   point under a year and SOFR's short end is money-market rather than curve,
   so those two stay on the benchmark set. */
const CURVE_SET = {
  IRS: ['6M', '9M', '1Y', '18M', '2Y', '3Y', '5Y', '10Y', '20Y', '30Y'],
  CCS: ['1Y', '18M', '2Y', '3Y', '5Y', '10Y', '20Y', '30Y'],
  KTB: BENCH,
  SOFR: BENCH,
};

// 1 won = 100 jeon. Validated against CIP: 1Y point -15.30 KRW on spot 1343
// implies SOFR 1Y - 1.139% = 3.38%, versus CD91 3.39%.
const JEON_PER_WON = 100;

function isDark() {
  const t = document.documentElement.getAttribute('data-theme');
  if (t) return t === 'dark';
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}
function palette() { return isDark() ? SERIES_COLORS_D : SERIES_COLORS_L; }
function cssv(n) { return getComputedStyle(document.documentElement).getPropertyValue(n).trim(); }

// ============================================================ data access
function raw(id) {
  const s = SMAP[id];
  if (s) return PANEL.subarray(s.offset, s.offset + ND);
  if (CACHE[id]) return CACHE[id];
  const d = DERIV[id];
  if (d) { CACHE[id] = d.compute(); return CACHE[id]; }
  return null;
}
function metaOf(id) { return SMAP[id] || DERIV[id] || null; }
function allIds() { return Object.keys(SMAP).concat(Object.keys(DERIV)); }

/* Index positions where a series actually quotes. Stepping +/-k on the shared
   date axis would cross days the KRW or USD market was shut; stepping along
   this list means "k business days for THIS series". */
function obsIdx(id) {
  if (OBS[id]) return OBS[id];
  const a = raw(id), out = [];
  for (let i = 0; i < ND; i++) if (a[i] === a[i]) out.push(i);
  return (OBS[id] = Int32Array.from(out));
}
function posAtOrBefore(oi, idx) {
  let lo = 0, hi = oi.length - 1, r = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (oi[m] <= idx) { r = m; lo = m + 1; } else hi = m - 1; }
  return r;
}

// ============================================================ derived series
function mkDeriv(id, label, group, unit, tenorYears, deps, fn, note, extra) {
  if (deps.some((d) => !SMAP[d] && !DERIV[d])) return false;
  DERIV[id] = Object.assign({
    id, label, group, unit, tenorYears, derived: true, deps, note,
    compute() {
      const arrs = deps.map(raw);
      const out = new Float64Array(ND);
      for (let i = 0; i < ND; i++) {
        let ok = true;
        const v = [];
        for (let k = 0; k < arrs.length; k++) {
          const x = arrs[k][i];
          if (!(x === x)) { ok = false; break; }
          v.push(x);
        }
        out[i] = ok ? fn(v) : NaN;
      }
      return out;
    },
  }, extra || {});
  return true;
}

/* Tenor label -> years. Parsed rather than tabulated: derived series now reach
   past the benchmark set into 6M, 9M, 18M and the filled-in years, and a tenor
   this did not know scored 0 and sorted to the front of its group. */
const TEN_Y = (t) => {
  if (t === 'ON') return 1 / 365;
  if (t === 'TN') return 2 / 365;
  const m = /^(\d+)([DWMY])$/.exec(String(t || ''));
  if (!m) return 0;
  return +m[1] * { D: 1 / 365, W: 7 / 365, M: 1 / 12, Y: 1 }[m[2]];
};

function tenorsOf(group) {
  return META.series.filter((s) => s.group === group && s.tenorYears)
    .sort((a, b) => a.tenorYears - b.tenorYears)
    .map((s) => s.id.split('_')[1]);
}

function buildDerived() {
  const has = (id) => !!SMAP[id];
  const yrs = (id) => (SMAP[id] || {}).tenorYears;

  // --- Bond-swap = IRS - KTB  (sign per the desk convention the user gave)
  BENCH.forEach((t) => mkDeriv(`BSS_${t}`, `Bond-Swap ${t}`, 'D_BSS', 'BP', TEN_Y(t),
    [`IRS_${t}`, `KTB_${t}`], (v) => (v[0] - v[1]) * 100,
    'IRS minus KTB. Positive means IRS sits above the bond.'));

  // --- ASW = KTB − CCS
  BENCH.forEach((t) => mkDeriv(`ASW_${t}`, `ASW ${t}`, 'D_ASW', 'BP', TEN_Y(t),
    [`KTB_${t}`, `CCS_${t}`], (v) => (v[0] - v[1]) * 100,
    'KTB minus CCS.'));

  // --- Basis = CCS - IRS, every shared tenor
  tenorsOf('CCS').forEach((t) => {
    if (!has(`IRS_${t}`)) return;
    mkDeriv(`BASIS_${t}`, `Basis ${t}`, 'D_BASIS', 'BP', yrs(`CCS_${t}`),
      [`CCS_${t}`, `IRS_${t}`], (v) => (v[0] - v[1]) * 100,
      'CCS minus IRS. A wider negative reading means tighter dollar funding.');
  });

  /* --- The KRW rate the FX swap market implies, built from the swap point
     against the matching-tenor SOFR OIS. It runs wherever both legs are
     quoted, which is every tenor from a week out.

     ON and TN are left out on purpose. Annualising a one- or two-day point
     multiplies it by 365 or 182, so a single jeon of quoting noise is worth
     27bp at ON and 14bp at TN, against 0.3bp at 3M. Today's ON point of 8
     jeon implies 6.08% where the rest of the curve sits near 3.3% - that is
     the turn and the quote granularity, not a rate. */
  [['1W', '1W', 7 / 365], ['1M', '1M', 1 / 12], ['2M', '2M', 2 / 12],
   ['3M', '3M', 0.25], ['6M', '6M', 0.5], ['9M', '9M', 0.75], ['1Y', '1Y', 1]]
    .forEach(([sp, sf, t]) => {
      mkDeriv(`FXIMP_${sp}`, `Implied KRW Rate ${sp}`, 'D_FXIMP', 'PCT', t,
        [`SOFR_${sf}`, `FXSW_${sp}`, 'USDKRW'],
        (v) => v[0] + (v[1] / JEON_PER_WON) / v[2] / t * 100,
        `SOFR ${sf} plus the swap point, first-order approximation. Swap points are assumed to be in jeon.`);
    });

  /* --- FX swap basis: the money-market cousin of CCS-IRS, built from the
     swap point rather than quoted by the feed. Unlike the implied rate above
     this needs a KRW leg, and it must match the tenor or the "basis" is mostly
     a term-premium gap. IRS has no point under 6M, so 3M uses CD 91 (~91d) and
     1W/1M/2M get no basis at all - the only leg on offer would be CD 91 and
     the tenor mismatch would swamp the number. */
  [['3M', '3M', 0.25, 'CD91'], ['6M', '6M', 0.5, 'IRS_6M'],
   ['9M', '9M', 0.75, 'IRS_9M'], ['1Y', '1Y', 1, 'IRS_1Y']]
    .forEach(([sp, sf, t, krwLeg]) => {
      const legName = krwLeg === 'CD91' ? 'CD91' : `IRS ${sp}`;
      mkDeriv(`FXBASIS_${sp}`, `FX Swap Basis ${sp}`, 'D_BASIS', 'BP', t,
        [`SOFR_${sf}`, `FXSW_${sp}`, 'USDKRW', krwLeg],
        (v) => (v[0] + (v[1] / JEON_PER_WON) / v[2] / t * 100 - v[3]) * 100,
        `Implied KRW rate ${sp} minus ${legName}. The same dollar funding premium `
        + 'as CCS-IRS, seen from the FX swap market. Different instruments, so the '
        + 'levels do not match CCS-IRS exactly.');
    });

  // Intraday change = close - open, wherever the export carries an open.
  // Appears on its own the moment those columns exist; nothing to switch on.
  Object.keys(SMAP).forEach((oid) => {
    if (!/_OPEN$/.test(oid)) return;
    const base = oid.slice(0, -5);
    const m = SMAP[base];
    if (!m) return;
    const bp = m.unit === 'PCT';
    mkDeriv(`${base}_DAY`, `${m.label} Intraday`, 'D_DAY', bp ? 'BP' : m.unit,
      m.tenorYears, [base, oid], (v) => (v[0] - v[1]) * (bp ? 100 : 1),
      'Close minus open: how far it actually travelled during the session.');
  });

  // --- curves and flies for every rate group
  ['IRS', 'CCS', 'KTB', 'SOFR'].forEach((g) => {
    const av = (CURVE_SET[g] || BENCH).filter((t) => has(`${g}_${t}`));
    for (let i = 0; i < av.length; i++) {
      for (let j = i + 1; j < av.length; j++) {
        const a = av[i], b = av[j];
        mkDeriv(`CRV_${g}_${a}_${b}`, `${PROD[g]} ${a}/${b}`, `D_CURVE_${g}`, 'BP', TEN_Y(b),
          [`${g}_${b}`, `${g}_${a}`], (v) => (v[0] - v[1]) * 100,
          `${b} − ${a}. A wider positive number means a steeper curve.`,
          { sortKey: [TEN_Y(a), TEN_Y(b), 0] });
      }
    }
    for (let i = 0; i + 2 < av.length; i++) {
      const [a, b, c] = [av[i], av[i + 1], av[i + 2]];
      mkDeriv(`FLY_${g}_${a}_${b}_${c}`, `${PROD[g]} ${a}/${b}/${c} fly`, `D_FLY_${g}`, 'BP', TEN_Y(b),
        [`${g}_${b}`, `${g}_${a}`, `${g}_${c}`], (v) => (2 * v[0] - v[1] - v[2]) * 100,
        `2×${b} − ${a} − ${c}. Positive means the belly is cheap to the wings.`,
        { sortKey: [TEN_Y(a), TEN_Y(b), TEN_Y(c)] });
    }
    // the classic 2s5s10s / 3s5s10s even when not consecutive in BENCH, plus
    // the KRW desk's own list, which runs into the sub-year tenors the
    // benchmark loop above never reaches
    // 1Y/2Y/3Y is a standard fly that stops being consecutive once the front
    // tenors join the curve set, so it is named here rather than left to luck.
    const extra = [['1Y', '2Y', '3Y'], ['2Y', '5Y', '10Y'], ['3Y', '5Y', '10Y'],
                   ['5Y', '10Y', '30Y']];
    if (g === 'IRS') {
      extra.push(
        ['6M', '9M', '1Y'], ['9M', '1Y', '18M'], ['1Y', '18M', '2Y'],
        ['1Y', '2Y', '5Y'], ['2Y', '3Y', '4Y'], ['2Y', '5Y', '7Y'],
        ['3Y', '4Y', '5Y'], ['3Y', '5Y', '7Y'], ['5Y', '6Y', '7Y'],
        ['5Y', '7Y', '10Y'], ['5Y', '10Y', '15Y']);
    }
    extra.forEach(([a, b, c]) => {
      if (!(has(`${g}_${a}`) && has(`${g}_${b}`) && has(`${g}_${c}`))) return;
      mkDeriv(`FLY_${g}_${a}_${b}_${c}`, `${PROD[g]} ${a}/${b}/${c} fly`, `D_FLY_${g}`, 'BP', TEN_Y(b),
        [`${g}_${b}`, `${g}_${a}`, `${g}_${c}`], (v) => (2 * v[0] - v[1] - v[2]) * 100,
        `2×${b} − ${a} − ${c}. Positive means the belly is cheap to the wings.`,
        { sortKey: [TEN_Y(a), TEN_Y(b), TEN_Y(c)] });
    });
  });

  loadCustom();
}

// ============================================================ custom series
const CUSTOM_KEY = 'krwrates.custom.v1';
let customDefs = [];

function readStore() {
  try { return JSON.parse(localStorage.getItem(CUSTOM_KEY) || '[]'); } catch (e) { return []; }
}
function writeStore() {
  try { localStorage.setItem(CUSTOM_KEY, JSON.stringify(customDefs)); } catch (e) { /* private mode */ }
}
function registerCustom(d) {
  const unit = 'BP';
  const scale = (id) => (metaOf(id).unit === 'PCT' ? 100 : 1);
  if (d.kind === 'spread') {
    return mkDeriv(d.id, d.label, 'D_CUSTOM', unit, metaOf(d.legs[0]).tenorYears,
      d.legs, (v) => (v[0] - v[1]) * scale(d.legs[0]),
      `${metaOf(d.legs[0]).label} − ${metaOf(d.legs[1]).label}`, { custom: true });
  }
  return mkDeriv(d.id, d.label, 'D_CUSTOM', unit, metaOf(d.legs[1]).tenorYears,
    [d.legs[1], d.legs[0], d.legs[2]],
    (v) => (2 * v[0] - v[1] - v[2]) * scale(d.legs[1]),
    `2×${metaOf(d.legs[1]).label} − ${metaOf(d.legs[0]).label} − ${metaOf(d.legs[2]).label}`,
    { custom: true });
}
function loadCustom() {
  customDefs = readStore().filter((d) => d && d.legs && d.legs.every((l) => metaOf(l)));
  customDefs.forEach(registerCustom);
}
function addCustom(d) {
  if (!registerCustom(d)) return false;
  customDefs.push(d); writeStore(); return true;
}
function removeCustom(id) {
  customDefs = customDefs.filter((d) => d.id !== id);
  delete DERIV[id]; delete CACHE[id]; delete OBS[id];
  writeStore();
}

// ============================================================ stats engine
function lastIdxWith(arr) { for (let i = ND - 1; i >= 0; i--) if (arr[i] === arr[i]) return i; return -1; }

function describe(arr, i0, i1) {
  let n = 0, s = 0, mn = Infinity, mx = -Infinity;
  const vals = [];
  for (let i = i0; i <= i1; i++) {
    const v = arr[i];
    if (v !== v) continue;
    n++; s += v; vals.push(v);
    if (v < mn) mn = v;
    if (v > mx) mx = v;
  }
  if (!n) return { n: 0 };
  const mean = s / n;
  let q = 0;
  for (const v of vals) q += (v - mean) * (v - mean);
  const sd = n > 1 ? Math.sqrt(q / (n - 1)) : 0;
  vals.sort((a, b) => a - b);
  const med = n % 2 ? vals[(n - 1) / 2] : (vals[n / 2 - 1] + vals[n / 2]) / 2;
  return { n, mean, sd, min: mn, max: mx, median: med, sorted: vals };
}

function pctRank(sorted, v) {
  let lo = 0, hi = sorted.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] < v) lo = m + 1; else hi = m; }
  return sorted.length > 1 ? lo / (sorted.length - 1) : 0.5;
}

/* mode 'level': Pearson on levels.
   mode 'chg'  : restrict to dates where BOTH series quote, then take
                 consecutive differences on that common grid, so both legs
                 always span the identical interval. */
function correl(a, b, i0, i1, mode) {
  const xs = [], ys = [];
  if (mode === 'level') {
    for (let i = i0; i <= i1; i++) {
      const u = a[i], v = b[i];
      if (u === u && v === v) { xs.push(u); ys.push(v); }
    }
  } else {
    let pu = NaN, pv = NaN;
    for (let i = i0; i <= i1; i++) {
      const u = a[i], v = b[i];
      if (!(u === u && v === v)) continue;
      if (pu === pu) { xs.push(u - pu); ys.push(v - pv); }
      pu = u; pv = v;
    }
  }
  const n = xs.length;
  if (n < 3) return { r: NaN, n };
  let sx = 0, sy = 0;
  for (let i = 0; i < n; i++) { sx += xs[i]; sy += ys[i]; }
  const mx = sx / n, my = sy / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx, dy = ys[i] - my;
    sxy += dx * dy; sxx += dx * dx; syy += dy * dy;
  }
  const d = Math.sqrt(sxx * syy);
  return { r: d > 0 ? sxy / d : NaN, n, xs, ys };
}

function overlapRange(a, b, i0, i1) {
  let f = -1, l = -1;
  for (let i = i0; i <= i1; i++) if (a[i] === a[i] && b[i] === b[i]) { if (f < 0) f = i; l = i; }
  return [f, l];
}

/* Fits ys = alpha + beta*xs. The INDEPENDENT variable is the first argument. */
function ols(xs, ys) {
  const n = xs.length;
  if (n < 3) return null;
  let sx = 0, sy = 0;
  for (let i = 0; i < n; i++) { sx += xs[i]; sy += ys[i]; }
  const mx = sx / n, my = sy / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx, dy = ys[i] - my;
    sxy += dx * dy; sxx += dx * dx; syy += dy * dy;
  }
  if (sxx === 0) return null;
  const beta = sxy / sxx;
  return { alpha: my - beta * mx, beta, r2: (sxy / Math.sqrt(sxx * syy)) ** 2, n };
}

function rollingCorr(a, b, i0, i1, win, mode) {
  const idx = [], xs = [], ys = [];
  for (let i = i0; i <= i1; i++) {
    const u = a[i], v = b[i];
    if (u === u && v === v) { idx.push(i); xs.push(u); ys.push(v); }
  }
  let X = xs, Y = ys, I = idx;
  if (mode === 'chg') {
    const dx = [], dy = [], di = [];
    for (let k = 1; k < xs.length; k++) { dx.push(xs[k] - xs[k - 1]); dy.push(ys[k] - ys[k - 1]); di.push(idx[k]); }
    X = dx; Y = dy; I = di;
  }
  const out = new Float64Array(ND).fill(NaN);
  if (X.length < win) return out;
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
  for (let k = 0; k < X.length; k++) {
    sx += X[k]; sy += Y[k]; sxx += X[k] * X[k]; syy += Y[k] * Y[k]; sxy += X[k] * Y[k];
    if (k >= win) {
      const j = k - win;
      sx -= X[j]; sy -= Y[j]; sxx -= X[j] * X[j]; syy -= Y[j] * Y[j]; sxy -= X[j] * Y[j];
    }
    if (k >= win - 1) {
      const num = sxy - sx * sy / win;
      const den = Math.sqrt((sxx - sx * sx / win) * (syy - sy * sy / win));
      out[I[k]] = den > 0 ? num / den : NaN;
    }
  }
  return out;
}

// ============================================================ formatting
function fmt(v, unit, dp) {
  if (!(v === v)) return '–';
  const d = dp !== undefined ? dp : (unit === 'PCT' ? 3 : unit === 'BP' ? 1 : unit === 'KRW' ? 2 : 0);
  return v.toLocaleString('ko-KR', { minimumFractionDigits: d, maximumFractionDigits: d });
}
function fmtSigned(v, unit, dp) { return (v > 0 ? '+' : '') + fmt(v, unit, dp); }
/* A move in a rate is read in bp; a move in a price keeps its own unit. */
function moveOf(v, unit) {
  return unit === 'PCT' ? { v: v * 100, unit: 'BP' } : { v, unit };
}

function niceStep(raw) {
  if (!(raw > 0)) return 1;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / mag;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * mag;
}

/* Ticks on calendar boundaries. Evenly spaced indices land twice inside one
   year on long ranges and print "2022, 2022, 2023, 2023". */
function calendarTicks(i0, i1, want) {
  const firstAtOrAfter = (s) => {
    let lo = i0, hi = i1;
    if (DATES[i1] < s) return -1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (DATES[m] < s) lo = m + 1; else hi = m; }
    return lo;
  };
  const d0 = DATES[i0], d1 = DATES[i1];
  const y0 = +d0.slice(0, 4), y1 = +d1.slice(0, 4);
  const m0 = +d0.slice(5, 7), m1 = +d1.slice(5, 7);
  const months = (y1 - y0) * 12 + (m1 - m0);
  const ticks = [];
  if (months >= 30) {
    const step = Math.max(1, Math.ceil((y1 - y0 + 1) / want));
    for (let y = Math.ceil(y0 / step) * step; y <= y1; y += step) {
      const i = firstAtOrAfter(`${y}-01-01`);
      if (i >= 0) ticks.push(i);
    }
    return { ticks, fmtTick: (s) => s.slice(0, 4) };
  }
  if (months >= 5) {
    const step = Math.max(1, Math.ceil((months + 1) / want));
    let y = y0, m = m0;
    while (y * 12 + m <= y1 * 12 + m1) {
      const i = firstAtOrAfter(`${y}-${String(m).padStart(2, '0')}-01`);
      if (i >= 0) ticks.push(i);
      m += step;
      while (m > 12) { m -= 12; y++; }
    }
    return { ticks, fmtTick: (s) => s.slice(2, 7) };
  }
  const n = i1 - i0;
  for (let k = 0; k <= want; k++) ticks.push(i0 + Math.round(k * n / want));
  return { ticks, fmtTick: (s) => s.slice(5) };
}

// ============================================================ chart
/* A panel holds one or two y-axes. Two scales in one frame can make unrelated
   series look locked together -- the pairing is chosen by the person, so the
   stats table below every chart carries the numbers that settle it. */
class TSChart {
  constructor(host) {
    this.host = host;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'cv';
    host.appendChild(this.canvas);
    this.tip = document.createElement('div');
    this.tip.className = 'tip';
    this.tip.hidden = true;
    host.appendChild(this.tip);
    this.panels = [];
    this.i0 = 0; this.i1 = 0; this.hover = -1;
    this.ctx = this.canvas.getContext('2d');
    this._bind();
    this._ro = new ResizeObserver(() => this.draw());
    this._ro.observe(host);
  }
  setData(panels, i0, i1, opts) {
    this.panels = panels; this.i0 = i0; this.i1 = i1; this.opts = opts || {};
    this.draw();
  }
  _bind() {
    this.canvas.addEventListener('mousemove', (ev) => {
      const r = this.canvas.getBoundingClientRect();
      const g = this.geom;
      if (!g || this.i1 <= this.i0) return;
      const t = (ev.clientX - r.left - g.left) / g.w;
      if (t < -0.02 || t > 1.02) { this.hover = -1; this.tip.hidden = true; this.draw(); return; }
      this.hover = Math.max(this.i0, Math.min(this.i1, this.i0 + Math.round(t * (this.i1 - this.i0))));
      this.draw();
      this._tip(ev.clientX - r.left, ev.clientY - r.top);
    });
    this.canvas.addEventListener('mouseleave', () => {
      this.hover = -1; this.tip.hidden = true; this.draw();
    });
  }
  _tip(px, py) {
    const i = this.hover;
    if (i < 0) { this.tip.hidden = true; return; }
    let h = `<b>${this.opts && this.opts.xFmt ? this.opts.xFmt(i) : DATES[i]}</b>`;
    for (const p of this.panels) {
      for (const ax of p.axes) {
        for (const s of ax.series) {
          const v = s.values[i];
          h += `<div class="tr"><i style="background:${s.color}"></i>${s.label}`
             + `<span>${v === v ? fmt(v, ax.unit) : '–'}</span></div>`;
        }
      }
    }
    this.tip.innerHTML = h;
    this.tip.hidden = false;
    const W = this.host.clientWidth, H = this.host.clientHeight;
    const tw = this.tip.offsetWidth, th = this.tip.offsetHeight;
    this.tip.style.left = Math.min(Math.max(8, px + 14), W - tw - 8) + 'px';
    this.tip.style.top = Math.min(Math.max(8, py - th / 2), H - th - 8) + 'px';
  }
  draw() {
    const host = this.host, dpr = window.devicePixelRatio || 1;
    const W = host.clientWidth, H = host.clientHeight;
    if (!W || !H) return;
    const ctx = this.ctx, cv = this.canvas;
    cv.width = W * dpr; cv.height = H * dpr;
    cv.style.width = W + 'px'; cv.style.height = H + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const ink = cssv('--text-primary'), ink2 = cssv('--text-secondary');
    const grid = cssv('--grid'), axisC = cssv('--axis'), surf = cssv('--surface-1');

    const np = this.panels.length;
    if (!np || this.i1 <= this.i0) {
      ctx.fillStyle = ink2; ctx.font = '13px system-ui, sans-serif'; ctx.textAlign = 'center';
      ctx.fillText('No data to display', W / 2, H / 2);
      return;
    }
    const dual = this.panels.some((p) => p.axes.length > 1);
    const labels = this.opts.labels !== false && !dual;
    const left = 58, right = dual ? 58 : (labels ? 86 : 16), top = 12, botAxis = 24, gap = 26;
    const ph = (H - top - botAxis - gap * (np - 1)) / np;
    const w = W - left - right;
    this.geom = { left, w, top, ph, gap, np };

    const n = this.i1 - this.i0;
    const xOf = (i) => left + (n ? (i - this.i0) / n * w : 0);
    let ticks, labelOf;
    if (this.opts.xFmt) {
      ticks = this.opts.xTicks || [];
      labelOf = this.opts.xFmt;
    } else {
      const ct = calendarTicks(this.i0, this.i1, Math.max(2, Math.min(9, Math.floor(w / 92))));
      ticks = ct.ticks;
      labelOf = (i) => ct.fmtTick(DATES[i]);
    }

    this.panels.forEach((p, pi) => {
      const y0 = top + pi * (ph + gap), y1 = y0 + ph;

      p.axes.forEach((ax) => {
        let mn = Infinity, mx = -Infinity;
        for (const s of ax.series) {
          for (let i = this.i0; i <= this.i1; i++) {
            const v = s.values[i];
            if (v === v) { if (v < mn) mn = v; if (v > mx) mx = v; }
          }
        }
        if (p.bands && ax === p.axes[0]) for (const b of p.bands) { if (b.v < mn) mn = b.v; if (b.v > mx) mx = b.v; }
        if (!(mn < Infinity)) { mn = 0; mx = 1; }
        if (mn === mx) { mn -= 0.5; mx += 0.5; }
        const pad = (mx - mn) * 0.08;
        ax._mn = mn - pad; ax._mx = mx + pad;
        ax._y = (v) => y1 - (v - ax._mn) / (ax._mx - ax._mn) * ph;
      });

      const A0 = p.axes[0], A1 = p.axes[1];
      ctx.font = '11px system-ui, sans-serif'; ctx.textBaseline = 'middle';

      // left axis: ticks + gridlines
      const st0 = niceStep((A0._mx - A0._mn) / Math.max(2, Math.min(6, Math.floor(ph / 34))));
      for (let v = Math.ceil(A0._mn / st0) * st0; v <= A0._mx; v += st0) {
        const y = A0._y(v);
        ctx.strokeStyle = grid; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(left, Math.round(y) + 0.5); ctx.lineTo(left + w, Math.round(y) + 0.5); ctx.stroke();
        ctx.fillStyle = ink2; ctx.textAlign = 'right';
        ctx.fillText(fmt(v, A0.unit, st0 < 0.01 ? 3 : st0 < 1 ? 2 : 0), left - 8, y);
      }
      // right axis: ticks only, no second grid
      if (A1) {
        const st1 = niceStep((A1._mx - A1._mn) / Math.max(2, Math.min(6, Math.floor(ph / 34))));
        for (let v = Math.ceil(A1._mn / st1) * st1; v <= A1._mx; v += st1) {
          const y = A1._y(v);
          ctx.fillStyle = ink2; ctx.textAlign = 'left';
          ctx.fillText(fmt(v, A1.unit, st1 < 0.01 ? 3 : st1 < 1 ? 2 : 0), left + w + 8, y);
        }
      }

      if (p.bands) {
        const sh = p.bands.filter((b) => b.shade);
        if (sh.length === 2) {
          ctx.fillStyle = isDark() ? 'rgba(255,255,255,0.045)' : 'rgba(11,11,11,0.045)';
          const ya = A0._y(sh[0].v), yb = A0._y(sh[1].v);
          ctx.fillRect(left, Math.min(ya, yb), w, Math.abs(yb - ya));
        }
        for (const b of p.bands) {
          const y = A0._y(b.v);
          if (y < y0 - 2 || y > y1 + 2) continue;
          ctx.save();
          ctx.strokeStyle = ink2; ctx.lineWidth = 1; ctx.setLineDash(b.dash || [4, 4]);
          ctx.beginPath(); ctx.moveTo(left, Math.round(y) + 0.5); ctx.lineTo(left + w, Math.round(y) + 0.5); ctx.stroke();
          ctx.restore();
          ctx.fillStyle = ink2; ctx.textAlign = 'left'; ctx.font = '10px system-ui, sans-serif';
          ctx.fillText(b.label, left + 4, y - 7);
          ctx.font = '11px system-ui, sans-serif';
        }
      }

      if (A0._mn < 0 && A0._mx > 0) {
        const y = A0._y(0);
        ctx.strokeStyle = axisC; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(left, Math.round(y) + 0.5); ctx.lineTo(left + w, Math.round(y) + 0.5); ctx.stroke();
      }

      // event markers (MPC dates etc.)
      if (p.marks) {
        ctx.save();
        ctx.strokeStyle = ink2; ctx.globalAlpha = 0.33; ctx.lineWidth = 1;
        for (const m of p.marks) {
          if (m < this.i0 || m > this.i1) continue;
          const x = Math.round(xOf(m)) + 0.5;
          ctx.beginPath(); ctx.moveTo(x, y0); ctx.lineTo(x, y1); ctx.stroke();
        }
        ctx.restore();
      }

      ctx.lineWidth = 2; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      for (const ax of p.axes) {
        for (const s of ax.series) {
          if (s.dots) {
            // sparse observations: a polyline through them would invent a path
            ctx.fillStyle = s.color;
            for (let i = this.i0; i <= this.i1; i++) {
              const v = s.values[i];
              if (v !== v) continue;
              ctx.beginPath(); ctx.arc(xOf(i), ax._y(v), 3, 0, Math.PI * 2); ctx.fill();
            }
            continue;
          }
          ctx.strokeStyle = s.color;
          ctx.beginPath();
          let pen = false;
          for (let i = this.i0; i <= this.i1; i++) {
            const v = s.values[i];
            if (v !== v) { pen = false; continue; }
            const x = xOf(i), y = ax._y(v);
            if (!pen) { ctx.moveTo(x, y); pen = true; } else ctx.lineTo(x, y);
          }
          ctx.stroke();
        }
      }

      if (labels) {
        const ends = [];
        for (const ax of p.axes) {
          for (const s of ax.series) {
            for (let i = this.i1; i >= this.i0; i--) {
              const v = s.values[i];
              if (v === v) { ends.push({ s, y: ax._y(v) }); break; }
            }
          }
        }
        ends.sort((a, b) => a.y - b.y);
        for (let k = 1; k < ends.length; k++) {
          if (ends[k].y - ends[k - 1].y < 13) ends[k].y = ends[k - 1].y + 13;
        }
        ctx.textAlign = 'left'; ctx.font = '11px system-ui, sans-serif';
        for (const e of ends) {
          ctx.fillStyle = e.s.color;
          ctx.fillRect(left + w + 5, e.y - 1.5, 7, 3);
          ctx.fillStyle = ink;
          const t = e.s.short || e.s.label;
          ctx.fillText(t.length > 11 ? t.slice(0, 11) : t, left + w + 16, e.y);
        }
      }

      // axis unit tags
      ctx.fillStyle = ink2; ctx.font = '10px system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText(p.title || (UNIT_LABEL[A0.unit] || ''), left + 2, y0 + 7);
      if (A1) {
        ctx.textAlign = 'right';
        ctx.fillText('right: ' + (UNIT_LABEL[A1.unit] || A1.unit), left + w - 2, y0 + 7);
      }

      ctx.strokeStyle = axisC; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(left, Math.round(y1) + 0.5); ctx.lineTo(left + w, Math.round(y1) + 0.5); ctx.stroke();

      if (this.hover >= 0) {
        const x = xOf(this.hover);
        ctx.save();
        ctx.strokeStyle = ink2; ctx.setLineDash([3, 3]); ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, y0); ctx.lineTo(Math.round(x) + 0.5, y1); ctx.stroke();
        ctx.restore();
        for (const ax of p.axes) {
          for (const s of ax.series) {
            const v = s.values[this.hover];
            if (v !== v) continue;
            ctx.fillStyle = s.color; ctx.strokeStyle = surf; ctx.lineWidth = 2;
            ctx.beginPath(); ctx.arc(x, ax._y(v), 4.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
          }
        }
      }
    });

    ctx.fillStyle = ink2; ctx.textAlign = 'center'; ctx.font = '11px system-ui, sans-serif';
    ctx.textBaseline = 'top';
    const yb = top + np * ph + gap * (np - 1) + 7;
    let lastX = -1e9;
    for (const i of ticks) {
      if (i < this.i0 || i > this.i1) continue;
      const x = xOf(i);
      if (x - lastX < 46) continue;
      lastX = x;
      ctx.fillText(labelOf(i), x, yb);
    }
  }
}

// ============================================================ UI helpers
/* One ordering for every list in the app: group first, then front tenor,
   then back tenor, then the third leg of a fly. */
function sortKeyOf(m) {
  return m.sortKey || [m.tenorYears || 0, 0, 0];
}
function cmpSeries(a, b) {
  const A = sortKeyOf(a), B = sortKeyOf(b);
  return (A[0] - B[0]) || (A[1] - B[1]) || (A[2] - B[2])
    || a.label.localeCompare(b.label);
}
function cmpGrouped(a, b) {
  return (GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group)) || cmpSeries(a, b);
}

/* One diverging ramp for every heatmap: blue for negative, red for positive,
   neutral grey at zero. Never a hue at the midpoint. */
function heatPalette() {
  const dv = isDark();
  return {
    mid: dv ? [56, 56, 56] : [239, 239, 239],
    pos: dv ? [235, 98, 99] : [236, 70, 71],
    neg: dv ? [51, 140, 237] : [37, 125, 224],
    ink: dv ? '#efefef' : '#191919',
    mix(a, b, t) {
      return `rgb(${a.map((x, k) => Math.round(x + (b[k] - x) * t)).join(',')})`;
    },
    at(v, scale) {
      const t = scale > 0 ? Math.min(1, Math.abs(v) / scale) : 0;
      return { bg: this.mix(this.mid, v >= 0 ? this.pos : this.neg, t),
               fg: t > 0.55 ? '#ffffff' : this.ink };
    },
  };
}

function el(tag, cls, txt) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (txt !== undefined) e.textContent = txt;
  return e;
}
function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }

function idxOfDate(s, dflt) {
  if (dateIdx[s] !== undefined) return dateIdx[s];
  let lo = 0, hi = ND - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (DATES[m] < s) lo = m + 1; else hi = m; }
  return DATES[lo] >= s ? lo : (dflt !== undefined ? dflt : ND - 1);
}

const RANGES = [['3M', 63], ['6M', 126], ['1Y', 252], ['3Y', 756], ['5Y', 1260], ['10Y', 2520], ['All', -1]];

/* Presets and explicit dates drive the same window; both stay in sync. */
function makeDateRange(host, onChange, initDays) {
  const st = { i0: 0, i1: ND - 1 };
  const bar = el('div', 'rangebar');
  const from = document.createElement('input');
  const to = document.createElement('input');

  // `silent` is used once at construction: the view's chart and tables do not
  // exist yet, so firing onChange here would throw and abort the whole view.
  function setIdx(i0, i1, syncInputs, silent) {
    st.i0 = Math.max(0, Math.min(ND - 1, i0));
    st.i1 = Math.max(st.i0, Math.min(ND - 1, i1));
    if (syncInputs) { from.value = DATES[st.i0]; to.value = DATES[st.i1]; }
    if (!silent) onChange(st.i0, st.i1);
  }
  RANGES.forEach(([lab, d]) => {
    const b = el('button', 'rb', lab);
    b.dataset.d = d;
    b.onclick = () => {
      [...bar.querySelectorAll('.rb')].forEach((x) => x.classList.remove('on'));
      b.classList.add('on');
      setIdx(d < 0 ? 0 : ND - 1 - d, ND - 1, true);
    };
    bar.appendChild(b);
  });
  host.appendChild(bar);

  const wrap = el('div', 'daterange');
  [['From', from], ['To', to]].forEach(([lab, inp]) => {
    const l = el('label', 'dfield');
    l.appendChild(el('span', null, lab));
    inp.type = 'date'; inp.min = DATES[0]; inp.max = DATES[ND - 1];
    inp.onchange = () => {
      [...bar.querySelectorAll('.rb')].forEach((x) => x.classList.remove('on'));
      const a = idxOfDate(from.value, 0);
      let b = to.value ? idxOfDate(to.value, ND - 1) : ND - 1;
      if (DATES[b] > to.value) b = Math.max(a, b - 1);   // nearest on/before
      setIdx(a, b, false);
    };
    l.appendChild(inp);
    wrap.appendChild(l);
  });
  const rst = el('button', 'rb', 'All');
  rst.onclick = () => {
    [...bar.querySelectorAll('.rb')].forEach((x) => x.classList.remove('on'));
    setIdx(0, ND - 1, true);
  };
  wrap.appendChild(rst);
  host.appendChild(wrap);

  const d0 = initDays === undefined ? 1260 : initDays;
  const b0 = [...bar.querySelectorAll('.rb')].find((b) => +b.dataset.d === d0);
  if (b0) b0.classList.add('on');
  setIdx(d0 < 0 ? 0 : ND - 1 - d0, ND - 1, true, true);
  return st;
}

// ---------- series picker
function makePicker(host, { multi, max, onChange, initial, filter }) {
  const state = { sel: (initial || []).slice() };
  const box = el('div', 'picker');
  const search = el('input', 'search');
  search.type = 'search';
  search.placeholder = 'Search series…  (e.g. basis 5Y, fly, bond-swap)';
  const chips = el('div', 'chips');
  const list = el('div', 'plist');
  box.append(search, chips, list);
  host.appendChild(box);

  function ids() {
    return allIds().filter((id) => {
      const m = metaOf(id);
      if (HIDDEN_GROUPS.has(m.group)) return false;
      return filter ? filter(m) : true;
    });
  }

  function renderChips() {
    clear(chips);
    if (!multi) return;
    state.sel.forEach((id, k) => {
      const c = el('span', 'chip');
      const dot = el('i');
      dot.style.background = palette()[k % MAX_SERIES];
      c.append(dot, document.createTextNode(metaOf(id).label));
      const x = el('button', 'x', '×');
      x.onclick = () => { state.sel.splice(k, 1); renderChips(); renderList(); onChange(state.sel.slice()); };
      c.appendChild(x);
      chips.appendChild(c);
    });
    if (state.sel.length >= max) chips.appendChild(el('span', 'hint', `max ${max}`));
  }

  function renderList() {
    clear(list);
    const q = search.value.trim().toLowerCase();
    const byGroup = Object.create(null);
    for (const id of ids()) {
      const m = metaOf(id);
      if (q && !(m.label.toLowerCase().includes(q) || id.toLowerCase().includes(q))) continue;
      (byGroup[m.group] = byGroup[m.group] || []).push(m);
    }
    let shown = 0;
    for (const g of GROUP_ORDER) {
      const arr = byGroup[g];
      if (!arr) continue;
      arr.sort(cmpSeries);
      const sec = el('div', 'pgroup');
      const h = el('div', 'pgh');
      h.append(document.createTextNode(GROUP_LABEL[g] || g), el('span', 'cnt', String(arr.length)));
      sec.appendChild(h);
      const row = el('div', 'pgr');
      for (const m of arr) {
        const on = state.sel.includes(m.id);
        const b = el('button', 'pitem' + (on ? ' on' : ''), m.label);
        if (m.lowQuality) { b.classList.add('warn'); b.title = m.lowQuality; }
        else if (m.note) b.title = m.note;
        b.onclick = () => {
          if (!multi) state.sel = [m.id];
          else if (on) state.sel = state.sel.filter((x) => x !== m.id);
          else if (state.sel.length < max) state.sel.push(m.id);
          else return;
          renderChips(); renderList(); onChange(state.sel.slice());
        };
        row.appendChild(b);
        shown++;
      }
      sec.appendChild(row);
      list.appendChild(sec);
    }
    if (!shown) list.appendChild(el('div', 'hint', 'No matches'));
  }
  search.oninput = renderList;
  state.refresh = () => { renderChips(); renderList(); };
  renderChips(); renderList();
  return state;
}

function sigmaBands(arr, i0, i1) {
  const d = describe(arr, i0, i1);
  if (!d.n || !(d.sd > 0)) return null;
  return [
    { v: d.mean + 2 * d.sd, label: '+2σ', dash: [2, 4] },
    { v: d.mean + d.sd, label: '+1σ', dash: [5, 4], shade: true },
    { v: d.mean, label: 'mean', dash: [8, 3] },
    { v: d.mean - d.sd, label: '−1σ', dash: [5, 4], shade: true },
    { v: d.mean - 2 * d.sd, label: '−2σ', dash: [2, 4] },
  ];
}

function renderStats(host, items, i0, i1) {
  clear(host);
  if (!items.length) return;
  const t = el('table', 'stats');
  t.innerHTML = '<thead><tr><th>Series</th><th>First</th><th>Last</th><th>Latest</th><th>Mean</th>'
    + '<th>Std dev (1σ)</th><th>−1σ</th><th>+1σ</th><th>Min</th><th>Max</th>'
    + '<th>z</th><th>%ile</th></tr></thead>';
  const tb = el('tbody');
  for (const it of items) {
    const d = describe(it.arr, i0, i1);
    let f = -1, l = -1;
    for (let i = i0; i <= i1; i++) if (it.arr[i] === it.arr[i]) { if (f < 0) f = i; l = i; }
    const last = l >= 0 ? it.arr[l] : NaN;
    const z = d.sd > 0 ? (last - d.mean) / d.sd : NaN;
    const pr = d.n > 2 ? pctRank(d.sorted, last) : NaN;
    const u = it.m.unit;
    const tr = el('tr');
    tr.innerHTML =
      `<td class="nm"><i style="background:${it.color}"></i>${it.m.label}</td>` +
      `<td class="dt">${f >= 0 ? DATES[f] : '–'}</td><td class="dt">${l >= 0 ? DATES[l] : '–'}</td>` +
      `<td class="hi">${fmt(last, u)}</td><td>${fmt(d.mean, u)}</td>` +
      `<td>${fmt(d.sd, u)}</td><td>${fmt(d.mean - d.sd, u)}</td><td>${fmt(d.mean + d.sd, u)}</td>` +
      `<td>${fmt(d.min, u)}</td><td>${fmt(d.max, u)}</td>` +
      `<td>${z === z ? z.toFixed(2) : '–'}</td><td>${pr === pr ? (pr * 100).toFixed(0) : '–'}</td>`;
    tb.appendChild(tr);
  }
  t.appendChild(tb);
  host.appendChild(t);
  host.appendChild(el('div', 'note',
    'Recomputed over the selected window only. First and Last are the days that '
    + 'series was actually quoted inside the window, so they differ between series. '
    + 'z = (latest − mean) / std dev; %ile is the percentile within the window.'));
}

// ============================================================ views
const VIEWS = {};

// ---------------------------------------------------------- time series
VIEWS.series = function (root) {
  let sel = ['USDKRW', 'CD91', 'IRS_3Y'];
  let R = null;

  const ctrl = el('div', 'ctrl');
  root.appendChild(ctrl);
  const pickHost = el('div', 'c-pick'); ctrl.appendChild(pickHost);
  const right = el('div', 'c-right'); ctrl.appendChild(right);
  R = makeDateRange(right, () => redraw(), 1260);

  const chartHost = el('div', 'chart tall'); root.appendChild(chartHost);
  const chart = new TSChart(chartHost);
  const legend = el('div', 'legend'); root.appendChild(legend);
  const axisNote = el('div', 'note'); root.appendChild(axisNote);
  const statsHost = el('div', 'statswrap'); root.appendChild(statsHost);

  makePicker(pickHost, { multi: true, max: MAX_SERIES, initial: sel,
    onChange: (s) => { sel = s; redraw(); } });

  function redraw() {
    const { i0, i1 } = R;
    const cols = palette();
    const items = sel.map((id, k) => ({ id, m: metaOf(id), arr: raw(id), color: cols[k % MAX_SERIES] }))
                     .filter((x) => x.arr);

    clear(legend);
    if (items.length >= 2) {
      for (const it of items) {
        const l = el('span', 'lg');
        const i = el('i'); i.style.background = it.color;
        l.append(i, document.createTextNode(`${it.m.label} (${UNIT_LABEL[it.m.unit]})`));
        legend.appendChild(l);
      }
    }

    const byUnit = Object.create(null);
    for (const it of items) (byUnit[it.m.unit] = byUnit[it.m.unit] || []).push(it);
    const units = Object.keys(byUnit);
    const mkAxis = (u) => ({
      unit: u,
      series: byUnit[u].map((it) => ({ label: it.m.label, short: it.m.label, color: it.color, values: it.arr })),
    });

    let panels;
    clear(axisNote);
    if (units.length <= 1) {
      panels = [{ title: UNIT_LABEL[units[0]] || '', axes: units.length ? [mkAxis(units[0])] : [],
                  bands: items.length === 1 ? sigmaBands(items[0].arr, i0, i1) : null }];
    } else if (units.length === 2) {
      panels = [{ title: `left: ${UNIT_LABEL[units[0]]}`, axes: [mkAxis(units[0]), mkAxis(units[1])] }];
      axisNote.textContent =
        `Two axes — left ${UNIT_LABEL[units[0]]}, right ${UNIT_LABEL[units[1]]}. `
        + 'Each axis is scaled on its own, so how closely the lines track can be an '
        + 'artefact of the scaling. Check the Correlation tab for the actual number.';
    } else {
      panels = units.map((u) => ({ title: UNIT_LABEL[u] || u, axes: [mkAxis(u)] }));
      axisNote.textContent = `${units.length} different units, so these are split into panels rather than two axes.`;
    }
    chart.setData(panels, i0, i1, {});
    renderStats(statsHost, items, i0, i1);
  }
  redraw();
};

// ---------------------------------------------------------- spread / custom
VIEWS.spread = function (root) {
  let A = 'IRS_3Y', B = 'KTB_3Y', R = null;

  root.appendChild(el('p', 'lead',
    'Take the difference between two series, and build your own if you need one. '
    + 'The prebuilt bond-swaps, ASWs, bases, curves and flies are available in the '
    + 'Time Series and Correlation tabs too.'));

  const presets = [
    ['Bond-Swap 3Y', 'IRS_3Y', 'KTB_3Y'], ['Bond-Swap 10Y', 'IRS_10Y', 'KTB_10Y'],
    ['ASW 3Y', 'KTB_3Y', 'CCS_3Y'], ['Basis 3Y', 'CCS_3Y', 'IRS_3Y'],
    ['Basis 10Y', 'CCS_10Y', 'IRS_10Y'],
    ['IRS 2s10s', 'IRS_10Y', 'IRS_2Y'], ['KTB 3s10s', 'KTB_10Y', 'KTB_3Y'],
    ['IRS 3Y − SOFR 3Y', 'IRS_3Y', 'SOFR_3Y'],
  ];
  const pbar = el('div', 'presets');
  presets.forEach(([lab, a, b]) => {
    if (!metaOf(a) || !metaOf(b)) return;
    const btn = el('button', 'pz', lab);
    btn.onclick = () => { A = a; B = b; syncPickers(); redraw(); };
    pbar.appendChild(btn);
  });
  root.appendChild(pbar);

  const two = el('div', 'twocol'); root.appendChild(two);
  const ha = el('div'), hb = el('div');
  two.append(ha, hb);

  const rb = el('div', 'c-right'); root.appendChild(rb);
  R = makeDateRange(rb, () => redraw(), 1260);

  const chartHost = el('div', 'chart'); root.appendChild(chartHost);
  const chart = new TSChart(chartHost);
  const info = el('div', 'statswrap'); root.appendChild(info);

  function syncPickers() {
    clear(ha); clear(hb);
    ha.appendChild(el('div', 'sublab', 'A (base)'));
    hb.appendChild(el('div', 'sublab', 'B (subtracted)'));
    makePicker(ha, { multi: false, max: 1, initial: [A], onChange: (s) => { A = s[0]; redraw(); } });
    makePicker(hb, { multi: false, max: 1, initial: [B], onChange: (s) => { B = s[0]; redraw(); } });
  }
  syncPickers();

  function redraw() {
    const { i0, i1 } = R;
    const ma = metaOf(A), mb = metaOf(B), aa = raw(A), ab = raw(B);
    clear(info);
    if (!aa || !ab) return;
    const sameUnit = ma.unit === mb.unit;
    const toBp = sameUnit && ma.unit === 'PCT';
    const out = new Float64Array(ND).fill(NaN);
    for (let i = 0; i < ND; i++) {
      const u = aa[i], v = ab[i];
      if (u === u && v === v) out[i] = toBp ? (u - v) * 100 : (u - v);
    }
    const unit = toBp ? 'BP' : (sameUnit ? ma.unit : 'MIX');
    const label = `${ma.label} − ${mb.label}`;
    if (!sameUnit) {
      info.appendChild(el('div', 'alert',
        `Units differ (${UNIT_LABEL[ma.unit]} vs ${UNIT_LABEL[mb.unit]}). Read the difference with care.`));
    }
    chart.setData([{
      title: label + (toBp ? ' (bp)' : ''),
      axes: [{ unit, series: [{ label, short: 'Spread', color: palette()[0], values: out }] }],
      bands: sigmaBands(out, i0, i1),
    }], i0, i1, {});

    const d = describe(out, i0, i1);
    let f = -1, l = -1;
    for (let i = i0; i <= i1; i++) if (out[i] === out[i]) { if (f < 0) f = i; l = i; }
    const last = l >= 0 ? out[l] : NaN;
    const z = d.sd > 0 ? (last - d.mean) / d.sd : NaN;
    const pr = d.n > 2 ? pctRank(d.sorted, last) : NaN;
    const k = el('div', 'kpis');
    const add = (kk, vv, cls) => {
      const b = el('div', 'kpi');
      b.appendChild(el('div', 'kk', kk));
      b.appendChild(el('div', 'kv' + (cls ? ' ' + cls : ''), vv));
      k.appendChild(b);
    };
    add('Latest', fmt(last, unit) + (unit === 'BP' ? 'bp' : ''));
    add('Mean', fmt(d.mean, unit));
    add('1σ', fmt(d.sd, unit));
    add('±1σ range', `${fmt(d.mean - d.sd, unit)} ~ ${fmt(d.mean + d.sd, unit)}`);
    add('z-score', z === z ? z.toFixed(2) : '–', Math.abs(z) > 2 ? 'hot' : '');
    add('Percentile', pr === pr ? (pr * 100).toFixed(0) + '%' : '–');
    add('Min / Max', `${fmt(d.min, unit)} / ${fmt(d.max, unit)}`);
    add('Window', `${f >= 0 ? DATES[f] : '–'} ~ ${l >= 0 ? DATES[l] : '–'}`);
    info.appendChild(k);
    info.appendChild(el('div', 'note', 'Only days on which both series were quoted enter the calculation.'));
  }
  redraw();

  // ---- custom builder
  const build = el('div', 'card'); root.appendChild(build);
  build.appendChild(el('h3', null, 'Build a custom indicator'));
  build.appendChild(el('div', 'note',
    'A spread is A−B; a fly is 2×B−A−C. Percent series are converted to bp. '
    + 'What you build is stored in this browser and shows up in the other tabs.'));

  let kind = 'spread';
  const kb = el('div', 'segbar');
  [['spread', 'Spread (A−B)'], ['fly', 'Fly (2B−A−C)']].forEach(([kk, lab]) => {
    const b = el('button', 'sg' + (kk === kind ? ' on' : ''), lab);
    b.onclick = () => {
      kind = kk;
      [...kb.querySelectorAll('.sg')].forEach((x) => x.classList.remove('on'));
      b.classList.add('on'); legHost.className = 'legs ' + kind; renderLegs();
    };
    kb.appendChild(b);
  });
  build.appendChild(kb);

  const legHost = el('div', 'legs spread'); build.appendChild(legHost);
  const legs = ['IRS_2Y', 'IRS_5Y', 'IRS_10Y'];
  function renderLegs() {
    clear(legHost);
    const names = kind === 'spread' ? ['A', 'B'] : ['A (short)', 'B (belly)', 'C (long)'];
    names.forEach((nm, k) => {
      const col = el('div');
      col.appendChild(el('div', 'sublab', nm));
      makePicker(col, { multi: false, max: 1, initial: [legs[k]],
        onChange: (s) => { legs[k] = s[0]; nameInp.placeholder = suggest(); } });
      legHost.appendChild(col);
    });
  }
  function suggest() {
    const L = (i) => metaOf(legs[i]).label;
    return kind === 'spread' ? `${L(0)} − ${L(1)}` : `${L(0)}/${L(1)}/${L(2)} fly`;
  }
  renderLegs();

  const act = el('div', 'c-right');
  const nameInp = el('input', 'search w240');
  nameInp.type = 'text'; nameInp.placeholder = suggest();
  const addBtn = el('button', 'btn', 'Add');
  const msg = el('span', 'hint');
  act.append(nameInp, addBtn, msg);
  build.appendChild(act);

  const listHost = el('div', 'customlist'); build.appendChild(listHost);
  function renderCustomList() {
    clear(listHost);
    if (!customDefs.length) { listHost.appendChild(el('div', 'hint', 'Nothing built yet')); return; }
    customDefs.forEach((d) => {
      const row = el('span', 'chip');
      row.appendChild(document.createTextNode(d.label));
      const x = el('button', 'x', '×');
      x.onclick = () => { removeCustom(d.id); renderCustomList(); syncPickers(); };
      row.appendChild(x);
      listHost.appendChild(row);
    });
  }
  renderCustomList();

  addBtn.onclick = () => {
    const use = kind === 'spread' ? legs.slice(0, 2) : legs.slice(0, 3);
    if (new Set(use).size !== use.length) { msg.textContent = 'The same series cannot be used twice'; return; }
    const units = new Set(use.map((l) => metaOf(l).unit));
    if (units.size > 1) { msg.textContent = 'Legs must share the same unit'; return; }
    const label = (nameInp.value.trim() || suggest()).slice(0, 40);
    const id = 'CUST_' + Date.now().toString(36);
    if (!addCustom({ id, label, kind, legs: use })) { msg.textContent = 'Could not build that'; return; }
    nameInp.value = ''; msg.textContent = `Added "${label}"`;
    renderCustomList(); syncPickers();
  };
};

// ---------------------------------------------------------- correlation
VIEWS.correl = function (root) {
  let sel = ['USDKRW', 'CD91', 'IRS_3Y', 'CCS_3Y', 'KTB_3Y', 'SOFR_2Y'];
  let mode = 'chg', common = false, R = null;

  root.appendChild(el('p', 'lead',
    'Daily changes by default. A correlation on levels mostly records that both '
    + 'series shared a trend, which puts almost every pair near 1, so changes are '
    + 'the right basis for reading a relationship.'));

  const ctrl = el('div', 'ctrl');
  root.appendChild(ctrl);
  const pickHost = el('div', 'c-pick'); ctrl.appendChild(pickHost);
  const right = el('div', 'c-right'); ctrl.appendChild(right);
  R = makeDateRange(right, () => redraw(), 1260);

  const mb = el('div', 'segbar');
  [['chg', 'Daily change'], ['level', 'Level']].forEach(([k, lab]) => {
    const b = el('button', 'sg' + (k === mode ? ' on' : ''), lab);
    b.onclick = () => {
      mode = k;
      [...mb.querySelectorAll('.sg')].forEach((x) => x.classList.remove('on'));
      b.classList.add('on'); redraw();
    };
    mb.appendChild(b);
  });
  right.appendChild(mb);

  const cw = el('label', 'chk');
  const cb = document.createElement('input'); cb.type = 'checkbox';
  cb.onchange = () => { common = cb.checked; redraw(); };
  cw.append(cb, document.createTextNode(' Common window'));
  right.appendChild(cw);

  makePicker(pickHost, { multi: true, max: 14, initial: sel, onChange: (s) => { sel = s; redraw(); } });

  const grid = el('div', 'heat'); root.appendChild(grid);
  const detail = el('div'); root.appendChild(detail);

  function redraw() {
    clear(grid); clear(detail);
    const items = sel.map((id) => ({ id, m: metaOf(id), arr: raw(id) })).filter((x) => x.arr);
    if (items.length < 2) { grid.appendChild(el('div', 'hint', 'Select at least two series')); return; }

    let i0 = R.i0, i1 = R.i1;
    if (common) {
      let f = i0, l = i1;
      for (const it of items) {
        let a = -1, b = -1;
        for (let i = i0; i <= i1; i++) if (it.arr[i] === it.arr[i]) { if (a < 0) a = i; b = i; }
        if (a < 0) continue;
        f = Math.max(f, a); l = Math.min(l, b);
      }
      if (f < l) { i0 = f; i1 = l; }
    }

    const n = items.length;
    const tbl = el('table', 'hm');
    const thead = el('tr');
    thead.appendChild(el('th', 'corner'));
    for (const it of items) {
      const th = el('th', 'vh');
      th.appendChild(el('span', null, it.m.label));
      thead.appendChild(th);
    }
    tbl.appendChild(thead);

    const HP = heatPalette();
    const MID = HP.mid, POS = HP.pos, NEG = HP.neg;
    const mix = (a, b, t) => HP.mix(a, b, t);
    const dv = isDark();

    let minN = Infinity, maxN = 0;
    for (let i = 0; i < n; i++) {
      const tr = el('tr');
      tr.appendChild(el('th', 'rh', items[i].m.label));
      for (let j = 0; j < n; j++) {
        const td = el('td');
        if (i === j) { td.className = 'diag'; td.textContent = '1.00'; tr.appendChild(td); continue; }
        const c = correl(items[i].arr, items[j].arr, i0, i1, mode);
        if (!(c.r === c.r)) { td.className = 'na'; td.textContent = '–'; tr.appendChild(td); continue; }
        minN = Math.min(minN, c.n); maxN = Math.max(maxN, c.n);
        const t = Math.min(1, Math.abs(c.r));
        td.style.background = mix(MID, c.r >= 0 ? POS : NEG, t);
        td.style.color = t > 0.55 ? '#ffffff' : (dv ? '#efefef' : '#191919');
        td.textContent = c.r.toFixed(2);
        const [of_, ol] = overlapRange(items[i].arr, items[j].arr, i0, i1);
        td.title = `${items[i].m.label} vs ${items[j].m.label}\nr = ${c.r.toFixed(4)}\nn = ${c.n}\n`
          + `${of_ >= 0 ? DATES[of_] : '?'} ~ ${ol >= 0 ? DATES[ol] : '?'}`;
        td.onclick = () => showPair(items[i], items[j], i0, i1);
        td.classList.add('clk');
        tr.appendChild(td);
      }
      tbl.appendChild(tr);
    }
    grid.appendChild(tbl);

    const lg = el('div', 'hleg');
    lg.innerHTML = `<span class="sw" style="background:${mix(MID, NEG, 1)}"></span>−1`
      + `<span class="sw" style="background:${mix(MID, NEG, 0.5)}"></span>−0.5`
      + `<span class="sw" style="background:${mix(MID, MID, 0)}"></span>0`
      + `<span class="sw" style="background:${mix(MID, POS, 0.5)}"></span>+0.5`
      + `<span class="sw" style="background:${mix(MID, POS, 1)}"></span>+1`;
    grid.appendChild(lg);

    const nNote = minN < Infinity
      ? (minN === maxN ? `n = ${minN} for every pair` : `pairwise n ranges ${minN}–${maxN}`) : '';
    grid.appendChild(el('div', 'note',
      `${DATES[i0]} ~ ${DATES[i1]} · ${mode === 'chg' ? 'daily changes' : 'levels'} · ${nNote}. `
      + (common ? 'Pinned to a common window, so every cell covers the same period.'
               : 'Pairwise overlap, so cells cover different periods. Hover a cell for its '
                 + 'period and count; click it for the detail.')));

    if (!common && minN < maxN * 0.6) {
      grid.appendChild(el('div', 'alert',
        'The pairwise counts differ a lot, so this matrix mixes correlations measured '
        + 'over different periods. Pin a common window before feeding it to anything '
        + 'like a PCA.'));
    }
  }

  function showPair(a, b, i0, i1) {
    clear(detail);
    const card = el('div', 'card');
    card.appendChild(el('h3', null, `${a.m.label} vs ${b.m.label}`));
    const c = correl(a.arr, b.arr, i0, i1, mode);
    // c.xs is A, c.ys is B. The scatter puts B on x and A on y, so regress
    // A on B: independent argument first.
    const reg = c.xs ? ols(c.ys, c.xs) : null;
    const k = el('div', 'kpis');
    const add = (kk, vv) => {
      const d = el('div', 'kpi');
      d.appendChild(el('div', 'kk', kk)); d.appendChild(el('div', 'kv', vv));
      k.appendChild(d);
    };
    add('Correlation r', c.r === c.r ? c.r.toFixed(4) : '–');
    add('R²', reg ? reg.r2.toFixed(4) : '–');
    add(`Beta (${a.m.label} = α + β·${b.m.label})`, reg ? reg.beta.toFixed(4) : '–');
    add('Observations', `${c.n}`);
    const [of_, ol] = overlapRange(a.arr, b.arr, i0, i1);
    add('Window', `${of_ >= 0 ? DATES[of_] : '?'} ~ ${ol >= 0 ? DATES[ol] : '?'}`);
    card.appendChild(k);
    const sc = el('div', 'scatter'); card.appendChild(sc);
    detail.appendChild(card);
    requestAnimationFrame(() => drawScatter(sc, c, reg, a, b));

    const rc = el('div', 'card');
    rc.appendChild(el('h3', null, 'Rolling correlation'));
    const bar = el('div', 'segbar');
    const hostR = el('div', 'chart short');
    let win = 126;
    [[63, '3M'], [126, '6M'], [252, '1Y']].forEach(([w, lab]) => {
      const bb = el('button', 'sg' + (w === win ? ' on' : ''), lab);
      bb.onclick = () => {
        win = w;
        [...bar.querySelectorAll('.sg')].forEach((x) => x.classList.remove('on'));
        bb.classList.add('on'); paint();
      };
      bar.appendChild(bb);
    });
    rc.append(bar, hostR);
    detail.appendChild(rc);
    const chR = new TSChart(hostR);
    function paint() {
      chR.setData([{
        title: `rolling r, ${win} obs`,
        axes: [{ unit: 'R', series: [{ label: 'r', short: 'r', color: palette()[0],
                                       values: rollingCorr(a.arr, b.arr, i0, i1, win, mode) }] }],
        bands: [{ v: 0, label: '0', dash: [6, 4] }],
      }], i0, i1, {});
    }
    paint();
  }

  function drawScatter(host, c, reg, a, b) {
    if (!c.xs || c.xs.length < 3) { host.appendChild(el('div', 'hint', 'Not enough observations')); return; }
    const w = host.clientWidth || 600, h = 300, dpr = window.devicePixelRatio || 1;
    const cv = document.createElement('canvas');
    cv.width = w * dpr; cv.height = h * dpr;
    cv.style.width = w + 'px'; cv.style.height = h + 'px';
    host.appendChild(cv);
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const L = 56, R2 = 14, T = 12, B = 34;
    const xs = c.ys, ys = c.xs;
    let xmn = Infinity, xmx = -Infinity, ymn = Infinity, ymx = -Infinity;
    for (let i = 0; i < xs.length; i++) {
      xmn = Math.min(xmn, xs[i]); xmx = Math.max(xmx, xs[i]);
      ymn = Math.min(ymn, ys[i]); ymx = Math.max(ymx, ys[i]);
    }
    const px = (xmx - xmn) * 0.06 || 1, py = (ymx - ymn) * 0.06 || 1;
    xmn -= px; xmx += px; ymn -= py; ymx += py;
    const X = (v) => L + (v - xmn) / (xmx - xmn) * (w - L - R2);
    const Y = (v) => h - B - (v - ymn) / (ymx - ymn) * (h - T - B);
    const grid = cssv('--grid'), ink2 = cssv('--text-secondary'), axisC = cssv('--axis');
    ctx.font = '11px system-ui, sans-serif'; ctx.textBaseline = 'middle';
    for (let k = 0; k <= 4; k++) {
      const v = ymn + (ymx - ymn) * k / 4, y = Y(v);
      ctx.strokeStyle = grid; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(L, y + 0.5); ctx.lineTo(w - R2, y + 0.5); ctx.stroke();
      ctx.fillStyle = ink2; ctx.textAlign = 'right';
      ctx.fillText(v.toFixed(Math.abs(ymx - ymn) < 1 ? 3 : 2), L - 8, y);
    }
    ctx.textBaseline = 'top'; ctx.textAlign = 'center';
    for (let k = 0; k <= 4; k++) {
      const v = xmn + (xmx - xmn) * k / 4;
      ctx.fillStyle = ink2;
      ctx.fillText(v.toFixed(Math.abs(xmx - xmn) < 1 ? 3 : 2), X(v), h - B + 8);
    }
    if (xmn < 0 && xmx > 0) { ctx.strokeStyle = axisC; ctx.beginPath(); ctx.moveTo(X(0), T); ctx.lineTo(X(0), h - B); ctx.stroke(); }
    if (ymn < 0 && ymx > 0) { ctx.strokeStyle = axisC; ctx.beginPath(); ctx.moveTo(L, Y(0)); ctx.lineTo(w - R2, Y(0)); ctx.stroke(); }
    ctx.fillStyle = palette()[0] + (isDark() ? 'aa' : '99');
    for (let i = 0; i < xs.length; i++) { ctx.beginPath(); ctx.arc(X(xs[i]), Y(ys[i]), 2.4, 0, Math.PI * 2); ctx.fill(); }
    if (reg) {
      ctx.strokeStyle = palette()[7]; ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(X(xmn), Y(reg.alpha + reg.beta * xmn));
      ctx.lineTo(X(xmx), Y(reg.alpha + reg.beta * xmx));
      ctx.stroke();
    }
    ctx.fillStyle = ink2; ctx.textAlign = 'left'; ctx.textBaseline = 'bottom';
    ctx.fillText(`y: ${a.m.label}  ·  x: ${b.m.label}  ·  ${mode === 'chg' ? 'daily change' : 'level'}`, L + 2, h - B - 4);
  }
  redraw();
};

// ---------------------------------------------------------- MPC day move
VIEWS.mpc = function (root) {
  const MPC = (META.mpc || []).filter((m) => m.date >= DATES[0] && m.date <= DATES[ND - 1]);
  if (!MPC.length) {
    const c = el('div', 'card');
    c.appendChild(el('h3', null, 'No MPC dates loaded'));
    c.appendChild(el('div', 'note',
      'Put date,rate,change_bp rows in data/mpc.csv and run build.py pack again.'));
    root.appendChild(c);
    return;
  }

  let sel = ['IRS_3Y', 'KTB_3Y', 'CCS_3Y', 'USDKRW', 'BASIS_3Y'];
  let filter = 'all', R = null;
  const kindOf = (m) => (m.changeBp > 0 ? 'hike' : m.changeBp < 0 ? 'cut' : 'hold');
  const KIND = { hike: 'Hike', cut: 'Cut', hold: 'Hold' };

  root.appendChild(el('p', 'lead',
    'Decision-day close minus the previous close. The vendor day-change column is '
    + 'used as supplied; derived indicators that have none (bases, curves, flies) '
    + 'are differenced off their own level.'));

  {
    const expect = (y) => (+y >= 2017 ? 8 : 12);
    const byYear = Object.create(null);
    for (const m of MPC) {
      const y = m.date.slice(0, 4);
      const e = (byYear[y] = byYear[y] || { n: 0, holds: 0 });
      e.n++;
      if (!m.changeBp) e.holds++;
    }
    const years = Object.keys(byYear).sort();
    const full = years.filter((y) => byYear[y].holds && byYear[y].n >= expect(y));
    const partial = years.filter((y) => byYear[y].holds && byYear[y].n < expect(y));
    const chgOnly = years.filter((y) => !byYear[y].holds);
    const bits = [];
    if (full.length) bits.push(`Complete incl. holds: ${full[0]}–${full[full.length - 1]}`);
    if (partial.length) bits.push('Partial: ' + partial.map((y) => `${y} ${byYear[y].n}/${expect(y)}`).join(', '));
    if (chgOnly.length) bits.push(`Rate changes only: ${chgOnly[0]}–${chgOnly[chgOnly.length - 1]}`);
    const note = el('div', 'src-note', bits.join(' · ')
      + '. Where only rate changes are on file the sample is conditioned on the BOK '
      + 'having moved, so the averages run high. 2008-10-27 and 2020-03-16 were '
      + 'unscheduled meetings.');
    root.appendChild(note);
  }

  const ctrl = el('div', 'ctrl');
  root.appendChild(ctrl);
  const pickHost = el('div', 'c-pick'); ctrl.appendChild(pickHost);
  const right = el('div', 'c-right'); ctrl.appendChild(right);
  R = makeDateRange(right, () => redraw(), -1);
  const fb = el('div', 'segbar');
  [['all', 'All'], ['hike', 'Hikes'], ['cut', 'Cuts'], ['hold', 'Holds']].forEach(([k, lab]) => {
    const b = el('button', 'sg' + (k === filter ? ' on' : ''), lab);
    b.onclick = () => {
      filter = k;
      [...fb.querySelectorAll('.sg')].forEach((x) => x.classList.remove('on'));
      b.classList.add('on'); redraw();
    };
    fb.appendChild(b);
  });
  right.appendChild(fb);
  makePicker(pickHost, { multi: true, max: 6, initial: sel, onChange: (s2) => { sel = s2; redraw(); } });

  const sumHost = el('div', 'statswrap'); root.appendChild(sumHost);
  const chartHost = el('div', 'chart'); root.appendChild(chartHost);
  const chart = new TSChart(chartHost);
  const chartNote = el('div', 'note'); root.appendChild(chartNote);
  const tblHost = el('div', 'statswrap'); root.appendChild(tblHost);

  /* Day move on the decision date. The vendor's day-change column is authoritative where
     it exists; derived indicators have none, so they are differenced off their
     own level, and only when the level actually quotes on that date. */
  function dayMove(id, idx) {
    const ch = SMAP[`${id}_CHG`] ? raw(`${id}_CHG`) : null;
    if (ch) { const x = ch[idx]; return x === x ? x : NaN; }
    const a = raw(id), oi = obsIdx(id);
    const p = posAtOrBefore(oi, idx);
    if (p < 1 || oi[p] !== idx) return NaN;
    return a[oi[p]] - a[oi[p - 1]];
  }

  function events() {
    return MPC.filter((m) => filter === 'all' || kindOf(m) === filter)
      .map((m) => ({ m, idx: idxOfDate(m.date, -1) }))
      .filter((e) => e.idx >= R.i0 && e.idx <= R.i1);
  }

  function redraw() {
    clear(sumHost); clear(tblHost); clear(chartNote);
    const evs = events();
    const items = sel.map((id) => ({ id, m: metaOf(id) })).filter((x) => x.m);
    if (!items.length) { sumHost.appendChild(el('div', 'hint', 'Select an indicator')); return; }
    if (!evs.length) { sumHost.appendChild(el('div', 'hint', 'No meetings match this filter')); return; }

    // ---- summary by decision type
    const t = el('table', 'stats');
    t.innerHTML = '<thead><tr><th>Indicator</th><th>Unit</th><th>Type</th><th>n</th>'
      + '<th>Mean</th><th>Mean abs</th><th>Std dev</th><th>Min</th><th>Max</th>'
      + '<th>% up</th></tr></thead>';
    const tb = el('tbody');
    for (const it of items) {
      const u = moveOf(1, it.m.unit).unit;
      const groups = filter === 'all'
        ? [['All', () => true], ['Hike', (e) => kindOf(e.m) === 'hike'],
           ['Cut', (e) => kindOf(e.m) === 'cut'], ['Hold', (e) => kindOf(e.m) === 'hold']]
        : [[KIND[filter] || 'All', () => true]];
      groups.forEach(([lab, sel2], gi) => {
        const xs = evs.filter(sel2).map((e) => dayMove(it.id, e.idx))
          .filter((v) => v === v).map((v) => moveOf(v, it.m.unit).v);
        const tr = el('tr');
        if (gi === 0) tr.classList.add('grouptop');
        let h = gi === 0
          ? `<td class="nm" rowspan="${groups.length}">${it.m.label}</td>`
            + `<td rowspan="${groups.length}">${UNIT_LABEL[u]}</td>` : '';
        h += `<td class="dim">${lab}</td>`;
        if (!xs.length) {
          h += '<td>0</td><td>–</td><td>–</td><td>–</td><td>–</td><td>–</td><td>–</td>';
        } else {
          const n = xs.length;
          const mean = xs.reduce((a, b) => a + b, 0) / n;
          const absm = xs.reduce((a, b) => a + Math.abs(b), 0) / n;
          const sd = n > 1 ? Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
          const up = xs.filter((v) => v > 0).length;
          h += `<td>${n}</td>`
            + `<td class="${mean > 0 ? 'up' : mean < 0 ? 'dn' : ''}">${fmtSigned(mean, u, 1)}</td>`
            + `<td>${fmt(absm, u, 1)}</td><td>${fmt(sd, u, 1)}</td>`
            + `<td class="dn">${fmtSigned(Math.min(...xs), u, 1)}</td>`
            + `<td class="up">${fmtSigned(Math.max(...xs), u, 1)}</td>`
            + `<td>${(100 * up / n).toFixed(0)}%</td>`;
        }
        tr.innerHTML = h;
        tb.appendChild(tr);
      });
    }
    t.appendChild(tb);
    sumHost.appendChild(t);
    sumHost.appendChild(el('div', 'note',
      `${evs.length} meetings between ${DATES[R.i0]} and ${DATES[R.i1]}. `
      + 'Mean keeps the sign; mean abs is how far it moved regardless of direction. '
      + '% up is the share of meetings that finished higher.'));

    // ----每 meeting, plotted on the date axis as dots
    const cols = palette();
    const axes = Object.create(null);
    items.forEach((it, ix) => {
      const u = moveOf(1, it.m.unit).unit;
      const vals = new Float64Array(ND).fill(NaN);
      for (const e of evs) {
        const v = dayMove(it.id, e.idx);
        if (v === v) vals[e.idx] = moveOf(v, it.m.unit).v;
      }
      (axes[u] = axes[u] || []).push({
        label: it.m.label, short: it.m.label, color: cols[ix % MAX_SERIES],
        values: vals, dots: true,
      });
    });
    const us = Object.keys(axes);
    chart.setData([{
      title: 'D−1 → D+0 by meeting',
      axes: us.slice(0, 2).map((u) => ({ unit: u, series: axes[u] })),
      bands: [{ v: 0, label: '0', dash: [6, 4] }],
    }], R.i0, R.i1, { labels: false });
    chartNote.textContent = 'One dot per meeting; the x axis is the real date.'
      + (us.length > 2 ? ` ${us.length} units present, so only the first two are drawn.` : '');

    // ---- per-meeting table
    const t2 = el('table', 'stats');
    let h2 = '<thead><tr><th>Decision</th><th>Base rate</th><th>Move</th>';
    items.forEach((it) => {
      h2 += `<th>${it.m.label}<div class="u">${UNIT_LABEL[moveOf(1, it.m.unit).unit]}</div></th>`;
    });
    h2 += '</tr></thead>';
    t2.innerHTML = h2;
    const tb2 = el('tbody');
    for (const e of evs.slice().reverse()) {
      const tr = el('tr');
      let h = `<td class="dt">${e.m.date}</td>`
        + `<td>${e.m.rate === undefined ? '–' : fmt(e.m.rate, 'PCT', 2)}</td>`
        + `<td class="${e.m.changeBp > 0 ? 'up' : e.m.changeBp < 0 ? 'dn' : 'dim'}">`
        + `${e.m.changeBp ? fmtSigned(e.m.changeBp, 'BP', 0) + 'bp' : 'hold'}</td>`;
      for (const it of items) {
        const v = dayMove(it.id, e.idx);
        const s2 = v === v ? moveOf(v, it.m.unit) : null;
        h += `<td class="${s2 && s2.v > 0 ? 'up' : s2 && s2.v < 0 ? 'dn' : ''}">`
          + `${s2 ? fmtSigned(s2.v, s2.unit, 1) : '–'}</td>`;
      }
      tr.innerHTML = h;
      tb2.appendChild(tr);
    }
    t2.appendChild(tb2);
    tblHost.appendChild(t2);
    tblHost.appendChild(el('div', 'note',
      'A blank means the indicator was not quoted that day, or the series had not '
      + 'started yet.'));
  }
  redraw();
};

// ---------------------------------------------------------- seasonality
VIEWS.seasonality = function (root) {
  let sel = 'USDKRW', R = null;
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
               'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  root.appendChild(el('p', 'lead',
    'Month-on-month change, by calendar month and year. Each cell is the last '
    + 'quote of that month minus the last quote of the month before, in the '
    + "series' own move unit. The base month is taken from the full history, so "
    + 'the first month in the window is not blank.'));

  const ctrl = el('div', 'ctrl');
  root.appendChild(ctrl);
  const pickHost = el('div', 'c-pick'); ctrl.appendChild(pickHost);
  const right = el('div', 'c-right'); ctrl.appendChild(right);
  R = makeDateRange(right, () => redraw(), -1);
  makePicker(pickHost, { multi: false, max: 1, initial: [sel],
    onChange: (v) => { sel = v[0]; redraw(); } });

  const host = el('div', 'heat'); root.appendChild(host);
  const statHost = el('div', 'statswrap'); root.appendChild(statHost);

  /* Last quote of each calendar month, over the whole history. Built once per
     redraw so a month at the edge of the window still has a base to difference
     against. */
  function monthlyLast(id) {
    const a = raw(id), oi = obsIdx(id), m = new Map();
    for (let k = 0; k < oi.length; k++) {
      const i = oi[k];
      m.set(DATES[i].slice(0, 7), a[i]);
    }
    return m;
  }
  const prevKey = (key) => {
    let y = +key.slice(0, 4), mo = +key.slice(5, 7) - 1;
    if (mo === 0) { mo = 12; y -= 1; }
    return `${y}-${String(mo).padStart(2, '0')}`;
  };

  function redraw() {
    clear(host); clear(statHost);
    const m = metaOf(sel), arr = raw(sel);
    if (!arr) { host.appendChild(el('div', 'hint', 'Select a series')); return; }
    const unit = moveOf(1, m.unit).unit;
    const last = monthlyLast(sel);

    // (year, month) -> change, restricted to the visible window
    const lo = DATES[R.i0].slice(0, 7), hi = DATES[R.i1].slice(0, 7);
    const cells = new Map();
    for (const [key, v] of last) {
      if (key < lo || key > hi) continue;
      const p = last.get(prevKey(key));
      if (p === undefined) continue;
      cells.set(key, moveOf(v - p, m.unit).v);
    }
    if (!cells.size) { host.appendChild(el('div', 'hint', 'Not enough history in this window')); return; }

    /* A blank cell has three quite different meanings, and reading seasonality
       off the grid without telling them apart is how a young series looks like
       a quiet one. Label each: before this series was ever quoted, a month that
       has not happened yet, or a month inside the history with no quote. */
    /* Coverage is measured off the series itself rather than read from meta,
       because a derived indicator has no meta row of its own and is in any case
       limited by its shortest leg, not by either leg alone. */
    const oi = obsIdx(sel);
    const cv = { n: oi.length, first: null, last: null, missing: 0, gap: 0, gapAt: null };
    if (oi.length) {
      cv.first = DATES[oi[0]]; cv.last = DATES[oi[oi.length - 1]];
      cv.missing = oi[oi.length - 1] - oi[0] + 1 - oi.length;
      for (let k = 1; k < oi.length; k++) {
        const g = oi[k] - oi[k - 1] - 1;
        if (g > cv.gap) { cv.gap = g; cv.gapAt = DATES[oi[k - 1]]; }
      }
    }
    const firstKey = (cv.first || '9999-99').slice(0, 7);
    const lastKey = DATES[ND - 1].slice(0, 7);
    const blankWhy = (key) => key < firstKey
      ? { cls: 'pre', mark: '', tip: `${m.label} starts ${m.firstDate}` }
      : key > lastKey
        ? { cls: 'fut', mark: '', tip: 'has not happened yet' }
        : key === firstKey
          // the month the series opens in: quoted, but with nothing before it
          // to measure the move from
          ? { cls: 'pre', mark: '', tip: 'first month quoted - no earlier month to measure from' }
          : { cls: 'hole', mark: '\u00b7', tip: 'no quote in this month' };

    const years = [...new Set([...cells.keys()].map((k) => k.slice(0, 4)))].sort().reverse();
    const vals = [...cells.values()].filter((v) => v === v).map(Math.abs).sort((a, b) => a - b);
    // scale on the 90th percentile so one crisis month does not flatten the rest
    const scale = vals.length ? (vals[Math.floor(0.9 * (vals.length - 1))] || vals[vals.length - 1]) : 1;
    const HP = heatPalette();

    const tbl = el('table', 'hm season');
    const head = el('tr');
    head.appendChild(el('th', 'corner', ''));
    MON.forEach((mo) => head.appendChild(el('th', 'mh', mo)));
    head.appendChild(el('th', 'mh', 'Year'));
    tbl.appendChild(head);

    // ---- the headline row: average move per calendar month across all years.
    // Averaging cancels most of the month-to-month noise, so these numbers are
    // an order of magnitude smaller than a single month and need their own
    // colour scale -- on the cell scale they would all read as pale grey.
    const byMonth = [];
    for (let mo = 1; mo <= 12; mo++) {
      const xs = years.map((y) => cells.get(`${y}-${String(mo).padStart(2, '0')}`))
        .filter((v) => v !== undefined && v === v);
      byMonth.push(xs.length ? { mean: xs.reduce((a, b) => a + b, 0) / xs.length, n: xs.length }
                             : { mean: NaN, n: 0 });
    }
    const meanScale = Math.max(...byMonth.map((d) => (d.mean === d.mean ? Math.abs(d.mean) : 0))) || 1;

    const mrow = el('tr', 'meanrow');
    mrow.appendChild(el('th', 'rh', 'Mean'));
    let msum = 0;
    byMonth.forEach((d, k) => {
      const td = el('td');
      if (!(d.mean === d.mean)) { td.className = 'na'; }
      else {
        const c = HP.at(d.mean, meanScale);
        td.style.background = c.bg; td.style.color = c.fg;
        td.textContent = fmtSigned(d.mean, unit, 1);
        td.title = `${MON[k]} · mean ${fmtSigned(d.mean, unit, 2)} ${UNIT_LABEL[unit]} `
          + `over ${d.n} year${d.n === 1 ? '' : 's'}`;
        msum += d.mean;
      }
      mrow.appendChild(td);
    });
    const mtd = el('td', 'ysum', fmtSigned(msum, unit, 1));
    mtd.classList.add(msum > 0 ? 'up' : msum < 0 ? 'dn' : '');
    mtd.title = 'sum of the monthly means: the average year';
    mrow.appendChild(mtd);
    tbl.appendChild(mrow);

    // ---- one row per year, on the cell scale
    for (const y of years) {
      const tr = el('tr');
      tr.appendChild(el('th', 'rh', y));
      let ysum = 0, yn = 0;
      for (let mo = 1; mo <= 12; mo++) {
        const key = `${y}-${String(mo).padStart(2, '0')}`;
        const v = cells.get(key);
        const td = el('td');
        if (v === undefined || v !== v) {
          const w = blankWhy(key);
          td.className = 'na ' + w.cls; td.textContent = w.mark; td.title = `${key} · ${w.tip}`;
        }
        else {
          const c = HP.at(v, scale);
          td.style.background = c.bg; td.style.color = c.fg;
          td.textContent = fmt(v, unit, 1);
          const partial = key === lastKey;
          if (partial) td.classList.add('part');
          td.title = `${key} · ${fmtSigned(v, unit, 2)} ${UNIT_LABEL[unit]}`
            + (partial ? ` · month to date, through ${DATES[ND - 1]}` : '');
          ysum += v; yn++;
        }
        tr.appendChild(td);
      }
      const ytd = el('td', 'ysum', yn ? fmtSigned(ysum, unit, 1) : '');
      if (yn) ytd.classList.add(ysum > 0 ? 'up' : ysum < 0 ? 'dn' : '');
      ytd.title = yn === 12 ? 'full year' : `${yn} of 12 months`;
      tr.appendChild(ytd);
      tbl.appendChild(tr);
    }

    host.appendChild(tbl);

    const lg = el('div', 'hleg');
    lg.innerHTML = `<span class="lgl">Mean row</span>`
      + `<span class="sw" style="background:${HP.at(-meanScale, meanScale).bg}"></span>`
      + `−${fmt(meanScale, unit, 0)}`
      + `<span class="sw" style="background:${HP.at(meanScale, meanScale).bg}"></span>`
      + `+${fmt(meanScale, unit, 0)}`
      + `<span class="lgl gap">Year rows</span>`
      + `<span class="sw" style="background:${HP.at(-scale, scale).bg}"></span>`
      + `−${fmt(scale, unit, 0)}`
      + `<span class="sw" style="background:${HP.at(scale, scale).bg}"></span>`
      + `+${fmt(scale, unit, 0)} ${UNIT_LABEL[unit]}`
      + `<span class="lgl gap">Blank</span>`
      + `<span class="sw na pre"></span>outside this series' history`
      + `<span class="sw na hole">\u00b7</span>no quote that month`
      + `<span class="sw na fut"></span>not yet happened`
      + `<span class="sw part"></span>month to date`;
    host.appendChild(lg);

    const cov = el('div', 'note');
    const legs = ((DERIV[sel] && DERIV[sel].deps) || []).filter((x) => metaOf(x));
    const binding = legs.length
      ? legs.slice().sort((a, b) => (metaOf(b).firstDate || '').localeCompare(metaOf(a).firstDate || ''))[0]
      : null;
    cov.innerHTML = `<b>Coverage</b> · quoted ${cv.first} ~ ${cv.last}, `
      + `${cv.n.toLocaleString()} observations, ${cv.missing.toLocaleString()} missing inside that span. `
      + (cv.gap > 5 ? `Longest gap ${cv.gap} business days from ${cv.gapAt}. `
                    : 'No gap longer than a week. ')
      + (binding && metaOf(binding).firstDate > DATES[0]
          ? `It starts ${cv.first} because it needs ${metaOf(binding).label}, which the export `
            + `carries only from ${metaOf(binding).firstDate}. `
          : '')
      + (m.placeholderDropped
          ? `The export also carried ${m.placeholderDropped.toLocaleString()} earlier rows of exactly `
            + `0.00 for this tenor; those were never quotes and are dropped, which is why the grid `
            + `starts at ${cv.first} rather than ${DATES[0]}.`
          : '');
    host.appendChild(cov);

    host.appendChild(el('div', 'note',
      `${m.label} · ${DATES[R.i0]} ~ ${DATES[R.i1]} · ${cells.size} months. `
      + '⚠ The two blocks use different colour scales. Averaging cancels most of '
      + `the noise, so the means span ±${fmt(meanScale, unit, 0)} while single months `
      + `reach ±${fmt(scale, unit, 0)} ${UNIT_LABEL[unit]}; on one shared scale the Mean row `
      + 'would be uniformly grey. Compare shades within a block, not across them. '
      + 'Hover any cell for its exact value and the number of years behind it.'));

    statHost.appendChild(el('div', 'note',
      'Year rows saturate at the 90th percentile of absolute monthly moves so one '
      + 'crisis month does not flatten the rest; the Year column adds up only the '
      + 'months present in that row. Tenors that started late have fewer years '
      + 'behind their means — the hover text gives the count.'));
  }
  redraw();
};

// ============================================================ carry & roll
/* A position that gains when its rate falls - a swap receiver, a long bond -
   decomposes over a horizon h into

     carry = F(h->n) - S(n)       what the forward adds over spot
     roll  = S(n)    - S(n-h)     sliding down an unchanged curve
     total = F(h->n) - S(n-h)

   The two routes to `total` - this one, and accrual/annuity plus roll - agree
   to 0.05bp, which is the check that keeps the sign straight. Everything is in
   bp of rate on a 1:1 basis, matching how the spreads and flies here are
   defined; a DV01-neutral trade carries different weights. */
const CTAU = 0.25;                       // swaps here pay quarterly

function cAccruals(a, b) {
  /* Remaining periods of a swap maturing at b, seen from a. Holding a swap
     does not reschedule its coupons: they stay on the original grid and the
     first period left is a stub. */
  const out = [];
  for (let k = 1; k * CTAU <= b + 1e-9; k++) {
    const t = k * CTAU;
    if (t > a + 1e-9) out.push([t, out.length ? CTAU : t - a]);
  }
  return out;
}

function lerp(xs, ys, x) {
  const n = xs.length;
  if (x <= xs[0]) return ys[0];
  if (x >= xs[n - 1]) return ys[n - 1];
  let i = 1;
  while (i < n - 1 && xs[i] < x) i++;
  const w = (x - xs[i - 1]) / (xs[i] - xs[i - 1]);
  return ys[i - 1] + w * (ys[i] - ys[i - 1]);
}

function bisect(f, lo, hi, iter) {
  let a = lo, b = hi, fa = f(a);
  for (let k = 0; k < (iter || 80); k++) {
    const m = 0.5 * (a + b), fm = f(m);
    if ((fa < 0) === (fm < 0)) { a = m; fa = fm; } else b = m;
  }
  return 0.5 * (a + b);
}

/* A par-rate curve bootstrapped sequentially onto log discount factors.
   Interpolating log DF (flat forwards between knots) rather than par rates
   makes no measurable difference to carry - three very different schemes agree
   inside 0.1bp - but it keeps the forward curve well behaved. */
class ParCurve {
  constructor(knots, pars, anchor) {
    this.x = knots.slice(); this.y = pars.slice();
    this.t = [0, CTAU];
    this.ldf = [0, Math.log(1 / (1 + anchor * CTAU))];
    for (let i = 0; i < knots.length; i++) {
      if (knots[i] > CTAU + 1e-9) this._add(knots[i], pars[i]);
    }
  }

  _ldfAt(t, l, x) { return lerp(t, l, x); }

  _add(T, s) {
    // solve before appending: the trial curve must not already contain T
    const t = this.t, l = this.ldf;
    const err = (ld) => {
      const tt = t.concat([T]), ll = l.concat([ld]);
      let ann = 0;
      for (const [u, w] of cAccruals(0, T)) ann += w * Math.exp(this._ldfAt(tt, ll, u));
      return s * ann - (1 - Math.exp(ld));
    };
    const ld = bisect(err, l[l.length - 1] - 2, 0);
    this.t.push(T); this.ldf.push(ld);
  }

  df(T) { return T <= 0 ? 1 : Math.exp(this._ldfAt(this.t, this.ldf, T)); }
  annuity(a, b) { let s = 0; for (const [u, w] of cAccruals(a, b)) s += w * this.df(u); return s; }
  fwd(a, b) { const A = this.annuity(a, b); return A ? (this.df(a) - this.df(b)) / A : NaN; }
  spot(n) { return lerp(this.x, this.y, n); }
  get lo() { return this.x[0]; }

  cr(n, h) {
    if (n - h < this.lo - 1e-9) return null;
    const s = this.spot(n), f = this.fwd(h, n), sh = this.spot(n - h);
    return [(f - s) * 1e4, (s - sh) * 1e4, (f - sh) * 1e4];
  }

  repriceErr() {
    let e = 0;
    for (let i = 0; i < this.x.length; i++) e = Math.max(e, Math.abs(this.fwd(0, this.x[i]) - this.y[i]) * 1e4);
    return e;
  }
}

/* An FX swap pays nothing until maturity, so bootstrapping it on a quarterly
   coupon grid would invent cashflows. Here a rate is a discount factor. */
class MMCurve {
  constructor(knots, rates) { this.x = knots.slice(); this.y = rates.slice(); }
  spot(n) { return lerp(this.x, this.y, n); }
  df(T) { return T <= 0 ? 1 : 1 / (1 + this.spot(T) * T); }
  fwd(a, b) { return (this.df(a) / this.df(b) - 1) / (b - a); }
  get lo() { return this.x[0]; }
  cr(n, h) {
    if (n - h < this.lo - 1e-9) return null;
    const s = this.spot(n), f = this.fwd(h, n), sh = this.spot(n - h);
    return [(f - s) * 1e4, (s - sh) * 1e4, (f - sh) * 1e4];
  }
  repriceErr() { return 0; }
}

function bondPrice(y, c, n, freq) {
  freq = freq || 2;
  const k = Math.max(Math.round(n * freq), 1);
  let a = 0, last = 1;
  for (let i = 1; i <= k; i++) { last = Math.pow(1 + y / freq, -i); a += last; }
  return 100 * c / freq * a + 100 * last;
}

/* KTB benchmarks, taken at exactly their nominal term. Bought at par and
   financed in repo, the breakeven forward price is P(1+r*h) less the coupon
   accrued; its yield at the shortened maturity is the forward yield. */
class BondCurve {
  constructor(knots, yields, repo) { this.x = knots.slice(); this.y = yields.slice(); this.repo = repo; }
  spot(n) { return lerp(this.x, this.y, n); }
  get lo() { return this.x[0]; }
  cr(n, h) {
    if (n - h < this.lo - 1e-9) return null;
    const y = this.spot(n);
    const fp = 100 * (1 + (this.repo - y) * h);
    const fy = bisect((z) => bondPrice(z, y, n - h) - fp, -0.5, 1.0);
    const sh = this.spot(n - h);
    return [(fy - y) * 1e4, (y - sh) * 1e4, (fy - sh) * 1e4];
  }
  repriceErr() { return 0; }
}

/* A spread X = A - B is reported for the position that gains when X rises,
   which is short A and long B. Flies and curves follow from the same rule. */
function crMix(parts) {
  if (parts.some((p) => !p[1])) return null;
  const out = [0, 0, 0];
  for (const [w, v] of parts) for (let i = 0; i < 3; i++) out[i] += w * v[i];
  return out;
}

function latestOf(id) {
  const a = raw(id);
  if (!a) return NaN;
  const i = lastIdxWith(a);
  return i < 0 ? NaN : a[i];
}

/* Knots for a bootstrapped swap curve. Deliberately not every quoted tenor:
   the sub-6M points in the SOFR export are single-payment money-market swaps,
   and feeding them to a quarterly coupon grid would place their one cashflow
   on the wrong date. Those tenors are still used, as money-market rates, to
   turn FX swap points into a KRW rate. */
const CURVE_TENORS = ['6M', '9M', '1Y', '18M', '2Y', '3Y', '4Y', '5Y', '6Y',
  '7Y', '8Y', '9Y', '10Y', '11Y', '12Y', '15Y', '20Y', '25Y', '30Y'];
const MM_TENORS = ['1D', '1W', '2W', '1M', '2M', '3M', '4M', '5M', '6M', '7M',
  '8M', '9M', '10M', '11M', '1Y'];

function quoteAt(id, at) {
  const a = raw(id);
  if (!a) return NaN;
  const oi = obsIdx(id), p = posAtOrBefore(oi, at);
  return p < 0 ? NaN : a[oi[p]];
}

/* (years, rate) pairs for a product, restricted to a tenor list. */
function quotedCurve(group, at, tenors) {
  const want = new Set(tenors);
  const out = [];
  const seen = new Set();
  for (const s of META.series) {
    // never a day-change series: it shares the tenor of its level and would
    // enter the curve as a ~0 rate, which is how a 90bp roll appeared
    if (/_CHG$/.test(s.id)) continue;
    if (s.group !== group || !s.tenorYears) continue;
    const t = s.id.split('_')[1];
    if (!want.has(t) || seen.has(t)) continue;
    const v = quoteAt(s.id, at);
    if (v === v) { seen.add(t); out.push([TEN_Y(t), v / 100, t]); }
  }
  out.sort((p, q) => p[0] - q[0]);
  return out;
}

// ---------------------------------------------------------- carry & roll
VIEWS.carry = function (root) {
  let H = 0.25, repo = 0.03, at = ND - 1;

  root.appendChild(el('p', 'lead',
    'Carry and roll-down on today’s curves. For any position that gains when '
    + 'its rate falls — a swap receiver, a long bond — carry is F(h→n) − S(n), '
    + 'roll is S(n) − S(n−h), and the two sum to F(h→n) − S(n−h): what the '
    + 'position makes if the curve does not move. A spread is shown for the '
    + 'position that gains when the spread rises.'));

  const ctrl = el('div', 'ctrl wrap'); root.appendChild(ctrl);
  const hb = el('div', 'segbar');
  [['1M', 1 / 12], ['3M', 0.25], ['6M', 0.5]].forEach(([lab, v]) => {
    const b = el('button', 'sg' + (v === H ? ' on' : ''), lab);
    b.onclick = () => {
      H = v;
      [...hb.querySelectorAll('.sg')].forEach((x) => x.classList.remove('on'));
      b.classList.add('on'); redraw();
    };
    hb.appendChild(b);
  });
  ctrl.appendChild(el('span', 'clab', 'Horizon')); ctrl.appendChild(hb);

  ctrl.appendChild(el('span', 'clab gap', 'Repo'));
  const ri = el('input', 'numin');
  ri.type = 'number'; ri.step = '0.05'; ri.value = '3.00';
  ri.onchange = () => {
    const v = parseFloat(ri.value);
    if (v === v) { repo = v / 100; redraw(); }
  };
  ctrl.appendChild(ri);
  ctrl.appendChild(el('span', 'clab', '%'));

  const host = el('div'); root.appendChild(host);

  function fmtBp(v, d) {
    return v === null || v === undefined || v !== v ? '–'
      : (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(d === undefined ? 2 : d);
  }

  function section(title, rows, note) {
    const card = el('div', 'card');
    card.appendChild(el('h3', null, title));
    const t = el('table', 'stats carry');
    t.innerHTML = '<thead><tr><th>Instrument</th><th>Rate</th><th>Carry</th>'
      + '<th>Roll</th><th>Total</th></tr></thead>';
    const tb = el('tbody');
    for (const [lab, v, lvl, unit] of rows) {
      const tr = el('tr');
      if (!v) {
        tr.innerHTML = `<td class="nm">${lab}</td>`
          + `<td class="num">${lvl === null ? '' : fmt(lvl, unit || 'PCT', unit === 'BP' ? 1 : 3)}</td>`
          + '<td class="num na" colspan="3">curve does not reach the aged tenor</td>';
      } else {
        const cls = (x) => x > 0 ? 'num up' : x < 0 ? 'num dn' : 'num';
        tr.innerHTML = `<td class="nm">${lab}</td>`
          + `<td class="num">${lvl === null ? '' : fmt(lvl, unit || 'PCT', unit === 'BP' ? 1 : 3)}</td>`
          + `<td class="${cls(v[0])}">${fmtBp(v[0])}</td>`
          + `<td class="${cls(v[1])}">${fmtBp(v[1])}</td>`
          + `<td class="${cls(v[2])} tot">${fmtBp(v[2])}</td>`;
      }
      tb.appendChild(tr);
    }
    t.appendChild(tb); card.appendChild(t);
    if (note) card.appendChild(el('div', 'note', note));
    host.appendChild(card);
  }

  function redraw() {
    clear(host);
    const cd = quoteAt('CD91', at) / 100;
    const spotFx = quoteAt('USDKRW', at);

    // money-market SOFR, used only to turn FX swap points into a KRW rate
    const mm = quotedCurve('SOFR', at, MM_TENORS);
    const usdAt = (T) => lerp(mm.map((p) => p[0]), mm.map((p) => p[1]), T);
    const FXT = [['1W', 7 / 365], ['1M', 1 / 12], ['2M', 2 / 12], ['3M', 0.25],
                 ['6M', 0.5], ['9M', 0.75], ['1Y', 1]];
    const fxk = [], fxv = [];
    for (const [t, T] of FXT) {
      const p = quoteAt(`FXSW_${t}`, at);
      // points are quoted in jeon, a hundredth of a won
      if (p === p && mm.length) { fxk.push(T); fxv.push(usdAt(T) + (p / 100) / spotFx / T); }
    }
    if (!fxk.length || !mm.length) {
      host.appendChild(el('div', 'alert',
        'The SOFR or FX swap curve has no quote on this date, so the KRW rate '
        + 'implied by the FX swaps cannot be built.'));
      return;
    }
    const FX = new MMCurve(fxk, fxv);
    const anchorFx = FX.spot(0.25);

    const mk = (g, anchor) => {
      const c = quotedCurve(g, at, CURVE_TENORS);
      return c.length ? new ParCurve(c.map((p) => p[0]), c.map((p) => p[1]), anchor) : null;
    };
    const C = {
      IRS: mk('IRS', cd),
      CCS: mk('CCS', anchorFx),
      SOFR: mk('SOFR', quoteAt('SOFR_3M', at) / 100),
    };
    const kt = quotedCurve('KTB', at, CURVE_TENORS);
    C.KTB = kt.length ? new BondCurve(kt.map((p) => p[0]), kt.map((p) => p[1]), repo) : null;

    /* The panel's last row can carry a policy rate published after the market
       closed, so label the header with the day the curves themselves quote. */
    let curveAt = -1;
    for (const id of ['IRS_3Y', 'KTB_3Y', 'CCS_3Y', 'SOFR_3Y', 'CD91']) {
      const arr = raw(id);
      if (arr) curveAt = Math.max(curveAt, lastIdxWith(arr));
    }
    if (curveAt < 0 || curveAt > at) curveAt = at;

    const head = el('div', 'card');
    head.appendChild(el('h3', null, `Curves as of ${DATES[curveAt]} · ${H === 0.25
      ? '3M' : H === 0.5 ? '6M' : '1M'} horizon`));
    const ht = el('table', 'mini');
    ht.innerHTML =
      `<tr><td>IRS anchor</td><td>CD 91 ${(cd * 100).toFixed(3)}%</td></tr>`
      + `<tr><td>CCS / FX anchor</td><td>FX-swap implied 3M ${(anchorFx * 100).toFixed(3)}%`
      + ` (SOFR 3M ${(usdAt(0.25) * 100).toFixed(3)}% and ${fmt(quoteAt('FXSW_3M', at), 'JEON', 2)} jeon of 3M points)</td></tr>`
      + `<tr><td>KTB repo</td><td>${(repo * 100).toFixed(2)}%, benchmarks taken at exactly their nominal term</td></tr>`
      + '<tr><td>Bootstrap check</td><td>'
      + ['IRS', 'CCS', 'SOFR'].filter((k) => C[k])
        .map((k) => `${k} ${C[k].repriceErr().toFixed(4)} bp`).join(' · ')
      + ' · FX 0.0000 bp — each curve repricing the par rates it was built from</td></tr>';
    head.appendChild(ht);
    host.appendChild(head);

    const B = ['1Y', '2Y', '3Y', '5Y', '10Y', '20Y', '30Y'];
    const out = [];
    for (const [nm, key, pfx] of [['IRS', 'IRS', 'IRS'], ['CCS', 'CCS', 'CCS'],
                                  ['KTB', 'KTB', 'KTB'], ['SOFR OIS', 'SOFR', 'SOFR']]) {
      const cur = C[key];
      if (!cur) continue;
      for (const t of B) {
        const n = TEN_Y(t);
        if (n > cur.x[cur.x.length - 1] + 1e-9 || n < cur.x[0] - 1e-9) continue;
        out.push([`${nm} ${t}`, cur.cr(n, H), quoteAt(`${pfx}_${t}`, at)]);
      }
    }
    for (const [t, T] of [['3M', 0.25], ['6M', 0.5], ['9M', 0.75], ['1Y', 1]]) {
      if (!fxk.includes(T)) continue;
      out.push([`FX swap ${t}`, FX.cr(T, H), FX.spot(T) * 100]);
    }
    section('Outright — receiver / long', out,
      'The rate column is the quote the carry is measured from; for FX swaps it is '
      + 'the KRW rate the points imply, not the points themselves.');

    const sp = [];
    const combos = [['Bond-Swap', 'BSS', 'IRS', 'KTB'], ['ASW', 'ASW', 'KTB', 'CCS'],
                    ['Basis', 'BASIS', 'CCS', 'IRS']];
    for (const [lab, pre, A1, B1] of combos) {
      for (const t of B) {
        const n = TEN_Y(t);
        if (!C[A1] || !C[B1]) continue;
        const id = `${pre}_${t}`;
        // short the first leg, long the second: that is long the spread
        sp.push([`${lab} ${t}`, crMix([[-1, C[A1].cr(n, H)], [1, C[B1].cr(n, H)]]),
                 DERIV[id] ? latestOf(id) : null, 'BP']);
      }
    }
    section('Spreads — long the spread as defined', sp,
      'Bond-Swap is IRS − KTB, ASW is KTB − CCS, Basis is CCS − IRS. '
      + 'Weights are 1:1 in rate space, matching how these series are defined here; '
      + 'a DV01-neutral trade would weight the legs differently.');

    for (const g of ['IRS', 'CCS', 'KTB', 'SOFR']) {
      if (!C[g]) continue;
      const rows = [];
      for (const id of Object.keys(DERIV)) {
        const p = id.split('_');
        if (p[0] !== 'CRV' || p[1] !== g) continue;
        const a = TEN_Y(p[2]), b = TEN_Y(p[3]);
        // kept even when null: an unexplained absence reads as a missing
        // series, while an n/a row says the curve cannot reach the aged tenor
        const v = crMix([[-1, C[g].cr(b, H)], [1, C[g].cr(a, H)]]);
        rows.push([`${p[2]}/${p[3]}`, v, latestOf(id), 'BP', a, b]);
      }
      rows.sort((x, y) => (x[4] - y[4]) || (x[5] - y[5]));
      if (rows.length) {
        section(`${GROUP_LABEL['D_CURVE_' + g] || g + ' Curve'} — steepener`, rows,
          'A steepener is short the back leg and long the front.');
      }
    }

    for (const g of ['IRS', 'CCS', 'KTB', 'SOFR']) {
      if (!C[g]) continue;
      const rows = [];
      for (const id of Object.keys(DERIV)) {
        const p = id.split('_');
        if (p[0] !== 'FLY' || p[1] !== g) continue;
        const [a, b, c] = [TEN_Y(p[2]), TEN_Y(p[3]), TEN_Y(p[4])];
        const v = crMix([[-2, C[g].cr(b, H)], [1, C[g].cr(a, H)], [1, C[g].cr(c, H)]]);
        rows.push([`${p[2]}/${p[3]}/${p[4]}`, v, latestOf(id), 'BP', a, b, c]);
      }
      rows.sort((x, y) => (x[4] - y[4]) || (x[5] - y[5]) || (x[6] - y[6]));
      if (rows.length) {
        section(`${GROUP_LABEL['D_FLY_' + g] || g + ' Fly'} — long the fly`, rows,
          'Long the fly is short two of the belly against one of each wing, so it '
          + 'gains when the belly cheapens.');
      }
    }

    const foot = el('div', 'note');
    foot.innerHTML = '<b>What this does not include.</b> Everything here is rate '
      + 'carry on an unchanged curve. It carries no FX revaluation — a CCS exchanges '
      + 'notional, so spot moves show up in the mark, not in carry — no bid-offer, and '
      + 'no financing spread beyond the repo entered above. KTB carry moves about '
      + '1bp per 5bp of repo at 3Y, so the repo input is worth setting deliberately.';
    host.appendChild(foot);
  }

  redraw();
};

// ---------------------------------------------------------- curve
VIEWS.curve = function (root) {
  root.appendChild(el('p', 'lead',
    'The term structure on a given day, overlaid against another day, with the '
    + 'full-history min-max range shaded behind.'));
  const groups = ['IRS', 'CCS', 'KTB', 'SOFR'].filter((g) =>
    META.series.some((s) => s.group === g && s.tenorYears));
  let g = groups[0] || 'IRS';
  let dA = DATES[ND - 1], dB = DATES[Math.max(0, ND - 253)], showEnv = true;

  const ctrl = el('div', 'ctrl wrap'); root.appendChild(ctrl);
  const gb = el('div', 'segbar');
  groups.forEach((gg) => {
    const b = el('button', 'sg' + (gg === g ? ' on' : ''), GROUP_LABEL[gg] || gg);
    b.onclick = () => {
      g = gg;
      [...gb.querySelectorAll('.sg')].forEach((x) => x.classList.remove('on'));
      b.classList.add('on'); redraw();
    };
    gb.appendChild(b);
  });
  ctrl.appendChild(gb);
  const mkDate = (lab, val, set) => {
    const w = el('label', 'dfield');
    w.appendChild(el('span', null, lab));
    const inp = document.createElement('input');
    inp.type = 'date'; inp.value = val; inp.min = DATES[0]; inp.max = DATES[ND - 1];
    inp.onchange = () => { set(inp.value); redraw(); };
    w.appendChild(inp); ctrl.appendChild(w);
  };
  mkDate('Date', dA, (v) => { dA = v; });
  mkDate('Compare', dB, (v) => { dB = v; });
  const ec = el('label', 'chk');
  const ecb = document.createElement('input'); ecb.type = 'checkbox'; ecb.checked = showEnv;
  ecb.onchange = () => { showEnv = ecb.checked; redraw(); };
  ec.append(ecb, document.createTextNode(' Historical min/max'));
  ctrl.appendChild(ec);

  const host = el('div', 'chart'); root.appendChild(host);
  const tblHost = el('div', 'statswrap'); root.appendChild(tblHost);

  function redraw() {
    clear(host); clear(tblHost);
    const ser = META.series.filter((s) => s.group === g && s.tenorYears)
      .sort((x, y) => x.tenorYears - y.tenorYears);
    if (!ser.length) { host.appendChild(el('div', 'hint', 'No term structure here')); return; }
    const iA = idxOfDate(dA, ND - 1), iB = idxOfDate(dB, 0);
    const pick = (i, s) => {
      const arr = raw(s.id);
      for (let k = i; k >= Math.max(0, i - 7); k--) if (arr[k] === arr[k]) return arr[k];
      return NaN;
    };
    const w = host.clientWidth || 700, h = 360, dpr = window.devicePixelRatio || 1;
    const cv = document.createElement('canvas');
    cv.width = w * dpr; cv.height = h * dpr;
    cv.style.width = w + 'px'; cv.style.height = h + 'px';
    host.appendChild(cv);
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const L = 58, R = 18, T = 16, B = 42, n = ser.length;
    const X = (k) => L + (n > 1 ? k / (n - 1) * (w - L - R) : 0);
    const va = ser.map((s) => pick(iA, s)), vb = ser.map((s) => pick(iB, s));
    const env = ser.map((s) => { const d = describe(raw(s.id), 0, ND - 1); return d.n ? [d.min, d.max] : [NaN, NaN]; });
    let mn = Infinity, mx = -Infinity;
    const push = (v) => { if (v === v) { if (v < mn) mn = v; if (v > mx) mx = v; } };
    va.forEach(push); vb.forEach(push);
    if (showEnv) env.forEach(([a, b]) => { push(a); push(b); });
    if (!(mn < Infinity)) { mn = 0; mx = 1; }
    const pad = (mx - mn) * 0.08 || 0.2; mn -= pad; mx += pad;
    const Y = (v) => h - B - (v - mn) / (mx - mn) * (h - T - B);
    const grid = cssv('--grid'), ink2 = cssv('--text-secondary'), surf = cssv('--surface-1');
    ctx.font = '11px system-ui, sans-serif'; ctx.textBaseline = 'middle';
    const step = niceStep((mx - mn) / 5);
    for (let v = Math.ceil(mn / step) * step; v <= mx; v += step) {
      const y = Y(v);
      ctx.strokeStyle = grid; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(L, y + 0.5); ctx.lineTo(w - R, y + 0.5); ctx.stroke();
      ctx.fillStyle = ink2; ctx.textAlign = 'right';
      ctx.fillText(v.toFixed(step < 0.1 ? 2 : step < 1 ? 1 : 0), L - 8, y);
    }
    if (showEnv) {
      ctx.fillStyle = isDark() ? 'rgba(255,255,255,0.06)' : 'rgba(11,11,11,0.05)';
      ctx.beginPath();
      let started = false;
      for (let k = 0; k < n; k++) {
        if (!(env[k][1] === env[k][1])) continue;
        if (!started) { ctx.moveTo(X(k), Y(env[k][1])); started = true; } else ctx.lineTo(X(k), Y(env[k][1]));
      }
      for (let k = n - 1; k >= 0; k--) { if (env[k][0] === env[k][0]) ctx.lineTo(X(k), Y(env[k][0])); }
      ctx.closePath(); ctx.fill();
    }
    const cols = palette();
    const drawCurve = (vals, color, dash) => {
      ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.lineJoin = 'round';
      ctx.save(); if (dash) ctx.setLineDash(dash);
      ctx.beginPath();
      let pen = false;
      for (let k = 0; k < n; k++) {
        const v = vals[k];
        if (v !== v) { pen = false; continue; }
        if (!pen) { ctx.moveTo(X(k), Y(v)); pen = true; } else ctx.lineTo(X(k), Y(v));
      }
      ctx.stroke(); ctx.restore();
      for (let k = 0; k < n; k++) {
        const v = vals[k];
        if (v !== v) continue;
        ctx.fillStyle = color; ctx.strokeStyle = surf; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(X(k), Y(v), 4, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      }
    };
    drawCurve(vb, cols[1], [5, 4]);
    drawCurve(va, cols[0], null);
    ctx.textAlign = 'center'; ctx.textBaseline = 'top'; ctx.fillStyle = ink2;
    for (let k = 0; k < n; k++) ctx.fillText(ser[k].label.replace(/^.*\s/, ''), X(k), h - B + 10);

    const lg = el('div', 'legend');
    const mkl = (c, txt) => { const s = el('span', 'lg'); const i = el('i'); i.style.background = c; s.append(i, document.createTextNode(txt)); return s; };
    lg.append(mkl(cols[0], DATES[iA]), mkl(cols[1], DATES[iB]));
    if (showEnv) lg.appendChild(el('span', 'lg dim', 'shaded = full-history min–max'));
    host.appendChild(lg);

    const t = el('table', 'stats');
    t.innerHTML = '<thead><tr><th>Tenor</th><th>Date</th><th>Compare</th><th>Diff (bp)</th>'
      + '<th>All-time min</th><th>All-time max</th><th>Current %ile</th></tr></thead>';
    const tb = el('tbody');
    for (let k = 0; k < n; k++) {
      const d = describe(raw(ser[k].id), 0, ND - 1);
      const pr = d.n > 2 && va[k] === va[k] ? pctRank(d.sorted, va[k]) : NaN;
      const diff = (va[k] === va[k] && vb[k] === vb[k]) ? (va[k] - vb[k]) * 100 : NaN;
      const tr = el('tr');
      tr.innerHTML = `<td class="nm">${ser[k].label}</td><td class="hi">${fmt(va[k], 'PCT')}</td>`
        + `<td>${fmt(vb[k], 'PCT')}</td>`
        + `<td class="${diff > 0 ? 'up' : diff < 0 ? 'dn' : ''}">${diff === diff ? fmtSigned(diff, 'BP', 1) : '–'}</td>`
        + `<td>${fmt(d.min, 'PCT')}</td><td>${fmt(d.max, 'PCT')}</td>`
        + `<td>${pr === pr ? (pr * 100).toFixed(0) : '–'}</td>`;
      tb.appendChild(tr);
    }
    t.appendChild(tb);
    tblHost.appendChild(t);
    tblHost.appendChild(el('div', 'note',
      'If a tenor was not quoted on the chosen day the last quote within 7 days is '
      + 'used. The percentile is against the full history.'));
  }
  requestAnimationFrame(redraw);
};

// ---------------------------------------------------------- data table
VIEWS.data = function (root) {
  let sel = ['USDKRW', 'CD91', 'IRS_3Y', 'CCS_3Y', 'KTB_3Y'];
  let hideEmpty = true, R = null;

  root.appendChild(el('p', 'lead', 'The raw data as stored, with CSV download. Blanks are missing values.'));
  const ctrl = el('div', 'ctrl');
  root.appendChild(ctrl);
  const pickHost = el('div', 'c-pick'); ctrl.appendChild(pickHost);
  const right = el('div', 'c-right wrap'); ctrl.appendChild(right);
  R = makeDateRange(right, () => redraw(), 252);

  const he = el('label', 'chk');
  const hcb = document.createElement('input'); hcb.type = 'checkbox'; hcb.checked = hideEmpty;
  hcb.onchange = () => { hideEmpty = hcb.checked; redraw(); };
  he.append(hcb, document.createTextNode(' Hide fully empty days'));
  right.appendChild(he);
  const dl = el('button', 'btn', 'Download CSV');
  dl.onclick = exportCsv;
  right.appendChild(dl);

  makePicker(pickHost, { multi: true, max: 14, initial: sel, onChange: (s) => { sel = s; redraw(); } });
  const info = el('div', 'note'); root.appendChild(info);
  const host = el('div', 'tablewrap'); root.appendChild(host);

  function rows() {
    const arrs = sel.map(raw);
    const out = [];
    for (let i = R.i0; i <= R.i1; i++) {
      const vals = arrs.map((a) => (a && a[i] === a[i] ? a[i] : NaN));
      if (hideEmpty && vals.every((v) => v !== v)) continue;
      out.push([i, vals]);
    }
    out.reverse();
    return out;
  }
  function redraw() {
    clear(host);
    const r = rows();
    info.textContent = `${DATES[R.i0]} ~ ${DATES[R.i1]} · ${r.length.toLocaleString()} rows · ${sel.length} series`;
    const t = el('table', 'grid');
    const th = el('tr');
    th.appendChild(el('th', 'sticky', 'Date'));
    for (const id of sel) {
      const m = metaOf(id);
      const c = el('th');
      c.appendChild(el('div', null, m.label));
      c.appendChild(el('div', 'u', UNIT_LABEL[m.unit] || ''));
      th.appendChild(c);
    }
    t.appendChild(th);
    const tb = el('tbody');
    const LIMIT = 2000;
    for (const [i, vals] of r.slice(0, LIMIT)) {
      const tr = el('tr');
      tr.appendChild(el('td', 'sticky', DATES[i]));
      vals.forEach((v, k) => {
        const td = el('td', 'n', v === v ? fmt(v, metaOf(sel[k]).unit) : '');
        if (v !== v) td.classList.add('miss');
        tr.appendChild(td);
      });
      tb.appendChild(tr);
    }
    t.appendChild(tb);
    host.appendChild(t);
    if (r.length > LIMIT) {
      host.appendChild(el('div', 'note',
        `Showing the most recent ${LIMIT.toLocaleString()} rows. Download the CSV for all `
        + `${r.length.toLocaleString()}.`));
    }
  }
  function exportCsv() {
    const r = rows();
    const lines = [['date'].concat(sel.map((id) => metaOf(id).label)).join(',')];
    for (const [i, vals] of r) lines.push([DATES[i]].concat(vals.map((v) => (v === v ? v : ''))).join(','));
    const blob = new Blob(['﻿' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `krw_rates_${DATES[R.i0]}_${DATES[R.i1]}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  redraw();
};

// ---------------------------------------------------------- catalog
VIEWS.catalog = function (root) {
  const q = el('div', 'card');
  q.appendChild(el('h3', null, 'Dataset'));
  const warn = META.series.filter((s) => s.lowQuality);
  const tbl = el('table', 'mini');
  tbl.innerHTML =
    `<tr><td>Period</td><td>${DATES[0]} ~ ${DATES[ND - 1]}</td></tr>` +
    `<tr><td>Business days</td><td>${ND.toLocaleString()} (union of KRW and USD calendars)</td></tr>` +
    `<tr><td>Raw series</td><td>${META.nSeries}</td></tr>` +
    `<tr><td>Derived</td><td>${Object.keys(DERIV).length} (incl. ${customDefs.length} custom)</td></tr>` +
    `<tr><td>MPC dates</td><td>${(META.mpc || []).length}</td></tr>` +
    `<tr><td>Built</td><td>${META.generated}</td></tr>`;
  q.appendChild(tbl);
  if (warn.length) {
    q.appendChild(el('div', 'note',
      'Series to treat with care: ' + warn.map((s) => `${s.label} (${s.lowQuality})`).join(' / ')));
  }
  q.appendChild(el('div', 'note',
    'In rate and price series an exact zero is treated as "not quoted" and dropped. '
    + 'Swap points genuinely cross zero, so theirs are kept, as are zeros in the '
    + 'day-change series, where no move is a real observation.'));
  root.appendChild(q);

  root.appendChild(el('p', 'lead', 'What each series actually covers, and its quality. Worth reading before interpreting any correlation.'));
  const t = el('table', 'stats');
  t.innerHTML = '<thead><tr><th>ID</th><th>Name</th><th>Group</th><th>Unit</th>'
    + '<th>Obs</th><th>First</th><th>Last</th><th>Missing</th><th>Longest gap</th>'
    + '<th>Min</th><th>Max</th><th>Source</th></tr></thead>';
  const tb = el('tbody');
  for (const s of META.series.slice().sort(cmpGrouped)) {
    const tr = el('tr');
    if (s.lowQuality) tr.className = 'rowwarn';
    tr.innerHTML = `<td class="mono">${s.id}</td><td class="nm">${s.label}</td>`
      + `<td>${GROUP_LABEL[s.group] || s.group}</td><td>${UNIT_LABEL[s.unit] || s.unit}</td>`
      + `<td>${s.n.toLocaleString()}</td><td class="dt">${s.firstDate || '–'}</td><td class="dt">${s.lastDate || '–'}</td>`
      + `<td>${s.missingInRange}</td><td>${s.longestGap}${s.longestGapFrom ? ' (' + s.longestGapFrom + '~)' : ''}</td>`
      + `<td>${fmt(s.min, s.unit)}</td><td>${fmt(s.max, s.unit)}</td><td class="src">${s.source}</td>`;
    tb.appendChild(tr);
  }
  t.appendChild(tb);
  root.appendChild(t);

  const d = el('div', 'card');
  d.appendChild(el('h3', null, `Derived indicators (${Object.keys(DERIV).length})`));
  const t2 = el('table', 'stats');
  t2.innerHTML = '<thead><tr><th>ID</th><th>Name</th><th>Group</th><th>Unit</th><th>Definition</th></tr></thead>';
  const tb2 = el('tbody');
  Object.keys(DERIV).sort((a, b) => cmpGrouped(DERIV[a], DERIV[b])).forEach((id) => {
    const m = DERIV[id];
    const tr = el('tr');
    tr.innerHTML = `<td class="mono">${id}</td><td class="nm">${m.label}</td>`
      + `<td>${GROUP_LABEL[m.group]}</td><td>${UNIT_LABEL[m.unit]}</td><td class="src">${m.note || ''}</td>`;
    tb2.appendChild(tr);
  });
  t2.appendChild(tb2);
  d.appendChild(t2);
  root.appendChild(d);
};

// ============================================================ shell
const TABS = [
  ['series', 'Time Series'], ['spread', 'Spread'], ['correl', 'Correlation'],
  ['curve', 'Curve'], ['carry', 'Carry & Roll'],
  ['seasonality', 'Seasonality'], ['mpc', 'BOK MPC'],
  ['data', 'Data'], ['catalog', 'Series'],
];

function mount() {
  const nav = document.getElementById('nav');
  const main = document.getElementById('main');
  let cur = null;
  function go(k) {
    cur = k;
    [...nav.querySelectorAll('.tb')].forEach((b) => {
      const on = b.dataset.k === k;
      b.classList.toggle('on', on);
      // on a phone the selected tab can be off-screen; bring it into view
      if (on && nav.scrollWidth > nav.clientWidth) {
        b.scrollIntoView({ inline: 'center', block: 'nearest' });
      }
    });
    clear(main);
    const v = el('div', 'view');
    main.appendChild(v);
    // A throw partway through a view leaves a blank page with no clue why.
    try {
      VIEWS[k](v);
    } catch (err) {
      console.error(err);
      const a = el('div', 'alert');
      a.textContent = `Something went wrong drawing this tab: ${err && err.message}`;
      v.appendChild(a);
    }
    history.replaceState(null, '', '#' + k);
  }
  TABS.forEach(([k, lab]) => {
    const b = el('button', 'tb', lab);
    b.dataset.k = k;
    b.onclick = () => { if (cur !== k) go(k); };
    nav.appendChild(b);
  });
  /* The tab strip scrolls on a narrow screen; mark which way, so the tabs past
     the edge are discoverable instead of invisible. */
  const markScroll = () => {
    const over = nav.scrollWidth - nav.clientWidth;
    nav.classList.toggle('more-l', nav.scrollLeft > 4);
    nav.classList.toggle('more-r', over > 4 && nav.scrollLeft < over - 4);
  };
  nav.addEventListener('scroll', markScroll, { passive: true });
  window.addEventListener('resize', markScroll);
  markScroll();

  const tgl = document.getElementById('theme');
  tgl.onclick = () => {
    const d = isDark();
    document.documentElement.setAttribute('data-theme', d ? 'light' : 'dark');
    tgl.textContent = d ? 'Dark' : 'Light';
    go(cur);
  };
  tgl.textContent = isDark() ? 'Light' : 'Dark';
  const start = (location.hash || '#series').slice(1);
  go(VIEWS[start] ? start : 'series');
}

// ============================================================ boot
async function boot() {
  const status = document.getElementById('status');
  try {
    status.textContent = 'Loading metadata…';
    const mr = await fetch('meta.json');
    if (!mr.ok) throw new Error('meta.json ' + mr.status);
    META = await mr.json();
    DATES = META.dates; ND = META.nDates;
    dateIdx = Object.create(null);
    DATES.forEach((d, i) => { dateIdx[d] = i; });
    for (const s of META.series) {
      if (/_CHG$/.test(s.id)) s.group = 'CHG';
      else if (/_(OPEN|HIGH|LOW)$/.test(s.id)) s.group = 'OHLC';
      SMAP[s.id] = s;
    }

    status.textContent = 'Loading series…';
    const pf = META.panelFile || 'panel.bin';
    const pr = await fetch(pf);
    if (!pr.ok) throw new Error(pf + ' ' + pr.status);
    if (/\.txt$/.test(pf)) {
      const bin = atob((await pr.text()).trim());
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      PANEL = new Float32Array(u8.buffer);
    } else {
      PANEL = new Float32Array(await pr.arrayBuffer());
    }
    if (PANEL.length !== ND * META.nSeries) {
      throw new Error(`Panel length mismatch: ${PANEL.length} vs ${ND * META.nSeries}`);
    }

    buildDerived();
    document.getElementById('vintage').textContent =
      `${DATES[0]} ~ ${DATES[ND - 1]} · ${ND.toLocaleString()} business days · `
      + `${META.nSeries} raw + ${Object.keys(DERIV).length} derived`;
    document.getElementById('load').hidden = true;
    document.getElementById('app').hidden = false;
    mount();
  } catch (e) {
    status.textContent = 'Could not load the data: ' + e.message;
    status.className = 'alert';
  }
}
boot();
