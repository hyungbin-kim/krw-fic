"""Bootstrap a KRW swap curve three ways and compare the carry+roll each gives.

Carry and roll live in forward space, so they are maximally sensitive to the
interpolation that fills the gaps between quoted tenors. Quoting one number
without showing that spread would overstate what the data supports.
"""
import json
import numpy as np
from scipy.optimize import brentq
from scipy.interpolate import PchipInterpolator

D = "/home/claude/work/repo/site"
meta = json.load(open(f"{D}/meta.json", encoding="utf-8"))
nd, dates = meta["nDates"], meta["dates"]
S = {s["id"]: s for s in meta["series"]}
flat = np.frombuffer(open(f"{D}/panel.bin", "rb").read(), dtype="<f4").astype(float)


def last(k):
    a = flat[S[k]["offset"]:S[k]["offset"] + nd]
    i = np.nonzero(~np.isnan(a))[0]
    return float(a[i[-1]]) if len(i) else float("nan")


TEN = {'6M': .5, '9M': .75, '1Y': 1, '18M': 1.5, '2Y': 2, '3Y': 3, '4Y': 4, '5Y': 5,
       '6Y': 6, '7Y': 7, '8Y': 8, '9Y': 9, '10Y': 10, '11Y': 11, '12Y': 12,
       '15Y': 15, '20Y': 20, '25Y': 25, '30Y': 30}
TAU = 0.25


def sched(a, b):
    """Remaining payment dates of a swap maturing at b, seen from time a.

    A swap does not reschedule itself because you have held it for a while: the
    coupons stay on the original quarterly grid and the first period left is a
    stub. Generating dates from `a` instead was worth 20bp of nonsense on a
    one-month horizon, and nothing at all on three months, where the stub
    happens to be a full quarter.
    """
    g = np.round(np.arange(TAU, b + 1e-9, TAU), 4)
    return g[g > a + 1e-9]


def accruals(a, b):
    """(date, year fraction) per remaining period, the first one a stub."""
    g = sched(a, b)
    if not len(g):
        return []
    return [(g[0], g[0] - a)] + [(t, TAU) for t in g[1:]]


class Curve:
    """Discount curve bootstrapped sequentially from par swap rates.

    mode fixes what is interpolated between the quoted knots:
      'par'     linear on par rates          - the naive choice
      'logdf'   linear on log DF             - piecewise-flat forwards
      'zero'    monotone cubic on zero rates - smooth forwards
    """

    def __init__(self, knots, pars, front_rate, mode):
        self.mode, self.t, self.ldf = mode, [0.0], [0.0]
        # anchor: the floating index fixes the first quarter
        self.t.append(TAU); self.ldf.append(np.log(1 / (1 + front_rate * TAU)))
        if mode == "par":
            grid = np.round(np.arange(TAU, 30 + 1e-9, TAU), 4)
            pr = np.interp(grid, knots, pars)
            ann = TAU * np.exp(self.ldf[-1])
            for k, T in enumerate(grid):
                if k == 0:
                    continue
                s = pr[k]
                d = (1 - s * ann) / (1 + s * TAU)
                self.t.append(float(T)); self.ldf.append(float(np.log(d)))
                ann += TAU * d
            return
        for T, s in zip(knots, pars):
            if T <= TAU + 1e-9:
                continue
            self._add(float(T), float(s))

    def _add(self, T, s):
        def err(ld):
            tt, ll = self.t + [T], self.ldf + [ld]
            f = self._interp(tt, ll)
            ann = sum(w * np.exp(f(t)) for t, w in accruals(0, T))
            return s * ann - (1 - np.exp(ld))
        # solve first: err() rebuilds the knot list, so T must not be in it yet
        lo = self.ldf[-1] - 2.0
        ld = brentq(err, lo, 0.0, xtol=1e-14)
        self.t.append(T); self.ldf.append(ld)

    def _interp(self, t, l):
        t, l = np.asarray(t, float), np.asarray(l, float)
        if self.mode == "zero":
            z = np.zeros_like(l)
            z[1:] = -l[1:] / t[1:]
            z[0] = z[1]
            p = PchipInterpolator(t, z, extrapolate=True)
            return lambda x: -p(min(max(x, t[0]), t[-1])) * min(max(x, t[0]), t[-1])
        return lambda x: float(np.interp(min(max(x, t[0]), t[-1]), t, l))

    def df(self, T):
        if T <= 0:
            return 1.0
        return float(np.exp(self._interp(self.t, self.ldf)(T)))

    def annuity(self, a, b):
        return sum(w * self.df(t) for t, w in accruals(a, b))

    def fwd(self, a, b):
        return (self.df(a) - self.df(b)) / self.annuity(a, b)


def build(prefix, front):
    ks, ps = [], []
    for t, y in sorted(TEN.items(), key=lambda kv: kv[1]):
        k = f"{prefix}_{t}"
        if k in S:
            v = last(k)
            if v == v:
                ks.append(y); ps.append(v / 100)
    return ks, ps


if __name__ == "__main__":
    cd = last("CD91") / 100
    ks, ps = build("IRS", cd)
    curves = {m: Curve(ks, ps, cd, m) for m in ("par", "logdf", "zero")}

    print(f"as of {dates[-2]} · KRW IRS · bootstrap check (max repricing error)")
    for m, c in curves.items():
        e = max(abs(c.fwd(0, T) - s) * 1e4 for T, s in zip(ks, ps))
        print(f"  {m:<6} {e:.4f} bp")

    for H, lab in ((0.25, "3M"), (1 / 12, "1M")):
        print(f"\n=== carry + roll, {lab} horizon, receiver, bp "
              f"(= S(n) - F(h->n)) ===")
        print(f"{'tenor':<7}" + "".join(f"{m:>10}" for m in curves) + f"{'spread':>9}")
        print("-" * 46)
        for t in ["1Y", "2Y", "3Y", "5Y", "10Y", "20Y"]:
            n = TEN[t]; s = last(f"IRS_{t}") / 100
            vs = [(s - c.fwd(H, n)) * 1e4 for c in curves.values()]
            print(f"{t:<7}" + "".join(f"{v:>10.2f}" for v in vs)
                  + f"{max(vs) - min(vs):>9.2f}")
