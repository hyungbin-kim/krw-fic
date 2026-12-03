"""Today's carry and roll-down for every instrument and derived indicator.

For any position that gains when its rate falls (a swap receiver, a long bond):

    carry = F(h->n) - S(n)        what the forward adds over spot
    roll  = S(n)    - S(n-h)      sliding down an unchanged curve
    total = F(h->n) - S(n-h)

A spread X = A - B is reported for the position that gains when X rises, which
is short A and long B, so CR(X) = CR(B) - CR(A). Flies and curves follow from
the same rule. Everything is 1:1 in rate space, not DV01-weighted, matching how
these series are defined in the dataset.
"""
import numpy as np
from scipy.optimize import brentq
from curve import Curve, build, last, TEN, S, dates

H = 0.25
REPO = 0.03

cd = last("CD91") / 100
spot = last("USDKRW")
NA = None


# The SOFR export quotes a full money-market short end that TEN (built for the
# swap curves) does not list, and the FX swap points must be matched tenor for
# tenor against it or the implied KRW rate picks up a slope that is not there.
SHORT = {"1D": 1 / 365, "1W": 7 / 365, "2W": 14 / 365, "1M": 1 / 12, "2M": 2 / 12,
         "3M": .25, "4M": 4 / 12, "5M": 5 / 12, "6M": .5, "7M": 7 / 12, "8M": 8 / 12,
         "9M": .75, "10M": 10 / 12, "11M": 11 / 12, "1Y": 1.0}


def usd(T):
    pts = sorted((y, last(f"SOFR_{t}") / 100) for t, y in SHORT.items()
                 if f"SOFR_{t}" in S and last(f"SOFR_{t}") == last(f"SOFR_{t}"))
    return float(np.interp(T, [p[0] for p in pts], [p[1] for p in pts]))


FXT = {"1W": 7 / 365, "1M": 1 / 12, "2M": 2 / 12, "3M": .25, "6M": .5,
       "9M": .75, "1Y": 1.0}
fximp = {}
for t, T in FXT.items():
    p = last(f"FXSW_{t}")
    if p == p:
        fximp[T] = usd(T) + (p / 100.0) / spot / T
fximp3m = fximp[0.25]


class RateCurve:
    def __init__(self, name, prefix, anchor):
        self.name = name
        self.ks, self.ps = build(prefix, anchor)
        self.c = Curve(self.ks, self.ps, anchor, "logdf")
        self.x, self.y = np.array(self.ks), np.array(self.ps)
        self.lo = self.x[0]

    def spot(self, n):
        return float(np.interp(n, self.x, self.y))

    def cr(self, n):
        if n - H < self.lo - 1e-9:        # aged point is off the quoted curve
            return NA
        s, f, sh = self.spot(n), self.c.fwd(H, n), self.spot(n - H)
        return (f - s) * 1e4, (s - sh) * 1e4, (f - sh) * 1e4


def bond_price(y, c, n, freq=2):
    k = max(int(round(n * freq)), 1)
    df = (1 + y / freq) ** (-np.arange(1, k + 1))
    return float(100 * c / freq * df.sum() + 100 * df[-1])


class BondCurve:
    def __init__(self, repo):
        self.repo, self.name = repo, "KTB"
        ks, ps = build("KTB", 0.0)
        self.x, self.y = np.array(ks), np.array(ps)
        self.lo = self.x[0]

    def spot(self, n):
        return float(np.interp(n, self.x, self.y))

    def cr(self, n):
        if n - H < self.lo - 1e-9:
            return NA
        y = self.spot(n)
        fp = 100 * (1 + (self.repo - y) * H)       # breakeven forward price
        fy = brentq(lambda z: bond_price(z, y, n - H) - fp, -.5, 1., xtol=1e-12)
        sh = self.spot(n - H)
        return (fy - y) * 1e4, (y - sh) * 1e4, (fy - sh) * 1e4


class MMCurve:
    """A money-market curve: zero-coupon, simple interest, no par-swap machinery.

    An FX swap pays nothing until maturity, so bootstrapping it on a quarterly
    coupon grid - as the swap curves need - would be inventing cashflows. Here a
    rate IS a discount factor: DF(T) = 1/(1 + r(T)T).
    """

    def __init__(self, name, rates):
        self.name = name
        self.ks = sorted(rates); self.ps = [rates[k] for k in self.ks]
        self.x, self.y = np.array(self.ks), np.array(self.ps)
        self.lo = self.x[0]

    def spot(self, n):
        return float(np.interp(n, self.x, self.y))

    def df(self, T):
        return 1.0 if T <= 0 else 1 / (1 + self.spot(T) * T)

    def fwd(self, a, b):
        return (self.df(a) / self.df(b) - 1) / (b - a)

    def reprice_err(self):
        return max(abs(self.fwd(0, T) - s) * 1e4 for T, s in zip(self.ks, self.ps))

    def cr(self, n):
        if n - H < self.lo - 1e-9:
            return NA
        s, f, sh = self.spot(n), self.fwd(H, n), self.spot(n - H)
        return (f - s) * 1e4, (s - sh) * 1e4, (f - sh) * 1e4


def neg(v):
    return NA if v is NA else tuple(-x for x in v)


def comb(*parts):
    """parts: (weight, cr) - weight is the position in each leg."""
    if any(c is NA for _, c in parts):
        return NA
    return tuple(sum(w * c[i] for w, c in parts) for i in range(3))


def row(lab, v):
    if v is NA:
        return f"{lab:<24}{'n/a':>9}{'n/a':>9}{'n/a':>9}"
    return f"{lab:<24}" + "".join(f"{x:+9.2f}" for x in v)


def table(title, rows, note=None):
    print(f"\n{title}")
    print(f"{'':<24}{'carry':>9}{'roll':>9}{'total':>9}")
    for lab, v in rows:
        print(row(lab, v))
    if note:
        print(f"  {note}")


if __name__ == "__main__":
    IRS = RateCurve("IRS", "IRS", cd)
    CCS = RateCurve("CCS", "CCS", fximp3m)
    SOF = RateCurve("SOFR OIS", "SOFR", last("SOFR_3M") / 100)
    KTB = BondCurve(REPO)
    FXC = MMCurve("FX swap implied KRW", fximp)

    print(f"CARRY & ROLL-DOWN as of {dates[-2]} · 3M horizon · bp, 1:1 rate space")
    print(f"anchors  IRS <- CD 91 {cd*100:.3f}%    "
          f"CCS/FX <- FX-implied 3M {fximp3m*100:.3f}%    repo {REPO*100:.2f}%")
    for c in (IRS, CCS, SOF):
        e = max(abs(c.c.fwd(0, T) - s) * 1e4 for T, s in zip(c.ks, c.ps))
        print(f"  {c.name:<22} reprices its own inputs to {e:.4f} bp")
    print(f"  {FXC.name:<22} reprices its own inputs to {FXC.reprice_err():.4f} bp")

    B = ["1Y", "2Y", "3Y", "5Y", "10Y", "20Y", "30Y"]
    table("OUTRIGHT - receiver / long (gains when the rate falls)", [])
    for nm, cur in (("IRS", IRS), ("CCS", CCS), ("SOFR OIS", SOF), ("KTB", KTB)):
        print(f"\n  {nm}")
        for t in B:
            n = TEN[t]
            if n <= cur.x[-1] + 1e-9:
                print("  " + row(t, cur.cr(n)))
    print("\n  FX swap, implied KRW rate")
    for t in ["3M", "6M", "9M", "1Y"]:
        print("  " + row(t, FXC.cr(FXT[t])))

    table("SPREADS - position that gains when the spread rises",
          [(f"Bond-Swap {t} (IRS-KTB)", comb((-1, IRS.cr(TEN[t])), (1, KTB.cr(TEN[t]))))
           for t in B]
          + [(f"ASW {t} (KTB-CCS)", comb((-1, KTB.cr(TEN[t])), (1, CCS.cr(TEN[t]))))
             for t in B]
          + [(f"Basis {t} (CCS-IRS)", comb((-1, CCS.cr(TEN[t])), (1, IRS.cr(TEN[t]))))
             for t in B])

    for nm, cur in (("IRS", IRS), ("CCS", CCS), ("KTB", KTB), ("SOFR OIS", SOF)):
        rows = []
        for a, b in [("2Y", "10Y"), ("3Y", "10Y"), ("5Y", "10Y"), ("10Y", "30Y")]:
            if TEN[b] > cur.x[-1] + 1e-9:
                continue
            rows.append((f"{a}/{b}", comb((-1, cur.cr(TEN[b])), (1, cur.cr(TEN[a])))))
        table(f"{nm} CURVES - steepener (gains when the curve steepens)", rows)

    FLY = [("6M", "9M", "1Y"), ("9M", "1Y", "18M"), ("1Y", "18M", "2Y"),
           ("1Y", "2Y", "5Y"), ("2Y", "3Y", "4Y"), ("2Y", "5Y", "7Y"),
           ("3Y", "4Y", "5Y"), ("3Y", "5Y", "7Y"), ("5Y", "6Y", "7Y"),
           ("5Y", "7Y", "10Y"), ("5Y", "10Y", "15Y"), ("2Y", "5Y", "10Y"),
           ("3Y", "5Y", "10Y"), ("5Y", "10Y", "30Y")]
    table("IRS FLIES - long the fly (gains when the belly cheapens)",
          [(f"{a}/{b}/{c}", comb((-2, IRS.cr(TEN[b])), (1, IRS.cr(TEN[a])),
                                 (1, IRS.cr(TEN[c])))) for a, b, c in FLY])

    print("\n\nKTB sensitivity to the repo assumption (total, bp)")
    print(f"{'tenor':<10}" + "".join(f"{r:>12}" for r in
                                     ["2.75%", "3.00%", "3.25%", "3.50%"]))
    for t in B:
        n = TEN[t]
        vs = []
        for r in (.0275, .03, .0325, .035):
            v = BondCurve(r).cr(n)
            vs.append("n/a" if v is NA else f"{v[2]:+.2f}")
        print(f"{t:<10}" + "".join(f"{v:>12}" for v in vs))
