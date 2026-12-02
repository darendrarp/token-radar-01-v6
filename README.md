# Token Radar V6 — token-radar-01 entry

A radar for protocols whose token does not exist yet. It reads the sealed
DefiLlama snapshot (758 protocols), ranks the 198 that record no token and
stand alone by implied launch value, and gives every row a ten-step costed
farm plan with break-evens.

**Implied value = launch value × token odds.**

- **Launch value** (`fitCurve()`): a ridge regression of log10 market cap on
  log10 TVL and log10 chain count, fitted on the 89 traded anchor comps
  (launched protocols whose cap/TVL multiple sits inside [0.005, 20] and
  outside the bridge/staking/exchange categories). The ridge strength
  (λ=3) is chosen by leave-one-out alone. Terms are kept only if they lower
  both the leave-one-out miss and the walk-forward miss: size (×3.20/×1.98)
  and chains (×2.83/×1.84) are kept; 7-day growth is refused (it moves
  leave-one-out the wrong way), age is refused, and a placebo term (the next
  comp's growth) is printed in the ladder so the noise floor is visible.
  Walk-forward miss ×1.84 against ×3.83 for a flat multiple; the 31 newest
  comps, priced blind, miss by ×2.62.
- **Token odds** (`oddsFit()`): an additive four-term logistic (years listed,
  category token share shrunk at K=120, size, 7-day growth bin) over all 758
  peers, kept term by term under the same two-test rule. Brier 0.198
  five-fold, 0.209 walk-forward, against a 0.248/0.321 base rate. The odds
  are the peers' record, not a forecast. The page also prints the odds of a
  token within two years, derived from the same fitted model.
- **Farm plans** (`farmVerdict()` / `farmPlan()`): expected drop = implied
  value × 8% drop share × (deposit / TVL at snapshot). Age moves the odds,
  never the share. Farm pays at least $25 an hour after gas; the T-bill
  charge (2%/yr) is a benchmark shown beside the net, never deducted. Each
  plan runs ten steps (fund, exit probe, terms check, deposit, weekly
  checks, points, exit trigger, redeem, claim, budget) and carries two
  break-evens: the launch value that pays $25/h, and the smallest deposit
  that pays $25/h at the modelled value.
- **Coverage**: the 40-protocol watchlist is the floor. 138 early protocols
  below the $50M floor and 20 off-list protocols above it (ranked at a
  stated ×0.5 haircut, full value shown) complete the 198-row board. The
  other 560 protocols are accounted for in the ledger: 416 record a token,
  144 are set aside by the watchlist's own exclusion rule, each named with
  its reason.

The dashboard refits both models in the browser and recomputes every row;
`checkBoard()` proves the recompute matches `board.json` byte for byte.

## Run

```
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json
```

Node 22+, standard library only. The program runs twice and writes the same
bytes both times. Screenshots are taken with `scripts/shoot.py`
(headless Chromium; it also checks the recompute parity and the farm-plan
text against `board.json`).

## What changed from V4

V4 priced launches with a size-only curve (walk-forward ×2.11). V6's ridge
size-and-chains curve prices the same comps at ×1.84 walk-forward and ×2.83
leave-one-out, wins the 60/40 and 40/60 walk-forwards and the newest-31
blind test, and keeps the odds model that beat a survival-clock challenger
on identical held-out rows. Farm plans grew from seven steps to ten, every
row gained break-evens, and the dashboard source now fits inside the
dossier's 64 KB text cap whole (V4's was cut).
