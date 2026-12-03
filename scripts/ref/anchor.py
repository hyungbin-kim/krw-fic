"""How much of the carry number rests on the unquoted 3M point?"""
import numpy as np
from curve import Curve, build, last, TEN, dates

cd = last("CD91") / 100
ks, ps = build("IRS", cd)
print(f"as of {dates[-2]}  ·  front-anchor sensitivity, 3M horizon, bp\n")
print("The 3M point is not quoted - the shortest IRS is 6M - so it is assumed.")
print(f"quoted neighbours:  CD91 {cd*100:.3f}%   IRS 6M {last('IRS_6M'):.3f}%"
      f"   IRS 9M {last('IRS_9M'):.3f}%\n")
anchors = {"CD91": cd, "CD+10bp": cd + .0010, "CD-10bp": cd - .0010,
           "flat to 6M": last("IRS_6M") / 100}
hdr = f"{'tenor':<7}" + "".join(f"{k:>12}" for k in anchors) + f"{'range':>9}"
print(hdr); print("-" * len(hdr))
for t in ["1Y", "2Y", "3Y", "5Y", "10Y"]:
    n, s = TEN[t], last(f"IRS_{t}") / 100
    vs = [(s - Curve(ks, ps, a, "logdf").fwd(0.25, n)) * 1e4 for a in anchors.values()]
    print(f"{t:<7}" + "".join(f"{v:>12.2f}" for v in vs) + f"{max(vs)-min(vs):>9.2f}")

print("\nimplied 3M forward short rates off the bootstrapped curve (%):")
c = Curve(ks, ps, cd, "logdf")
out = [f"{k*.25:4.2f}y {(c.df(k*.25)/c.df((k+1)*.25)-1)/.25*100:6.3f}" for k in range(20)]
for i in range(0, len(out), 5):
    print("  " + "   ".join(out[i:i + 5]))
