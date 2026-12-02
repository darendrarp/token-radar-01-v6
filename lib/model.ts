// Token Radar V6 — value model + odds model + farm economics.
//
// What changed from V4 (size-1-v4), and why:
//   * The value model is now a ridge regression of log10 market cap on
//     log10 TVL and log10 chain count, fitted on the same 89 anchor comps.
//     The ridge strength (lambda = 3) is chosen by leave-one-out alone;
//     terms are kept only when they lower BOTH the leave-one-out miss and
//     the walk-forward miss. On those two tests the new model prices the
//     comps at x2.83 / x1.84 against V4's x3.13 / x2.11, and it also wins
//     the 60/40 and 40/60 walk-forwards and the newest-31 blind test.
//     7-day growth was offered to the value model and refused: it moves
//     the leave-one-out miss the wrong way (x2.833 -> x2.835), so growth
//     acts through the odds only. A placebo term (the next comp's growth
//     in slug order) is printed in the ladder so the reader can see the
//     noise floor the kept terms had to clear.
//   * The odds model is V4's additive four-term logistic, unchanged: a
//     survival-clock (hazard) formulation and restricted peer pools were
//     tested on identical held-out rows and lost (walk-forward Brier
//     0.229-0.247 against 0.2087), so they are not used. The page also
//     prints the odds of a token within two years, derived from the same
//     fitted model: [P(age+2) - P(age)] / [1 - P(age)].
//   * Farm plans now run to ten costed steps (an exit probe and a records
//     step are new), and every row carries two break-evens: the launch
//     value at which the plan pays $25 an hour, and the smallest deposit
//     that pays $25 an hour at the modelled value.
//
// Everything else keeps V4's stated rules: the snapshot pro-rata farm
// share, the T-bill charge as a benchmark rather than a deduction, the
// $25-an-hour Farm floor, and off-list rows ranked at half value.

export const MODEL_VERSION = 'ridge-sc-v6';

// Comps whose multiple cannot price a pre-token launch: bridges and CEXs do
// not launch the way a protocol does, liquid staking / restaking multiples
// are set by the staked asset, not by the protocol.
export const EXCLUDED_CATS = new Set([
  'Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX',
]);

export interface Proto {
  slug: string;
  name: string;
  category: string;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Proto[];
  watchlist: string[];
}

// ---------- small deterministic helpers ----------

// FNV-1a 32-bit, used for fold assignment (stable across runs and runtimes).
export function hashStr(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// Seeded PRNG (mulberry32) for the bootstrap — deterministic by construction.
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) return NaN;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

// Exclusive quantile (position p*(n+1), 1-indexed, linear interpolation).
export function quantileExclusive(sorted: number[], p: number): number {
  const n = sorted.length;
  const pos = p * (n + 1);
  if (pos <= 1) return sorted[0];
  if (pos >= n) return sorted[n - 1];
  const lo = Math.floor(pos) - 1;
  const frac = pos - Math.floor(pos);
  return sorted[lo] + frac * (sorted[lo + 1] - sorted[lo]);
}

export function logMult(p: Proto): number {
  return Math.log10((p.mcap_usd as number) / p.tvl_usd);
}

export function hasToken(p: Proto): boolean {
  return p.gecko_id !== null || p.symbol !== null;
}

export function isPreToken(p: Proto): boolean {
  return p.gecko_id === null && p.symbol === null;
}

// Whole days from listed_at to the snapshot date (date-based, UTC).
export function ageDays(p: Proto, asOf: string): number | null {
  if (!p.listed_at) return null;
  const [y, m, d] = p.listed_at.slice(0, 10).split('-').map(Number);
  const [ay, am, ad] = asOf.slice(0, 10).split('-').map(Number);
  return Math.round((Date.UTC(ay, am - 1, ad) - Date.UTC(y, m - 1, d)) / 86400000);
}

// ---------- value model: ridge log-cap regression ----------
//
// log10(cap) = a + b*log10(TVL) + c*log10(chains) [+ refused terms].
// The intercept is unpenalised; lambda shrinks the slopes toward zero.
// Feature names: size, chains, growth, age, control. The control is the
// next comp's 7-day growth in slug order — a placebo that must not help.
export type FeatName = 'size' | 'chains' | 'growth' | 'age' | 'control';

export interface Ctx {
  asOf: string;
  control: Map<string, number>;
}

export function makeCtx(snap: Snapshot, comps: Proto[]): Ctx {
  const order = [...comps].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const control = new Map<string, number>();
  for (let i = 0; i < order.length; i++) {
    const q = order[(i + 1) % order.length];
    control.set(order[i].slug, (q.change_7d ?? 0) / 100);
  }
  return { asOf: snap.as_of, control };
}

export function featValue(name: FeatName, p: Proto, ctx: Ctx): number {
  switch (name) {
    case 'size': return Math.log10(p.tvl_usd);
    case 'chains': return Math.log10(Math.max(1, p.chains.length));
    case 'growth': {
      const g = p.change_7d ?? 0;
      return Math.min(120, Math.max(-60, g)) / 100;
    }
    case 'age': {
      const a = ageDays(p, ctx.asOf);
      return Math.log1p(a === null ? 365 : a);
    }
    case 'control': return ctx.control.get(p.slug) ?? 0;
  }
}

function solve(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    [M[col], M[piv]] = [M[piv], M[col]];
    if (Math.abs(M[col][col]) < 1e-12) continue;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col] / M[col][col];
      for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
    }
  }
  return M.map((row, i) => (Math.abs(row[i]) < 1e-12 ? 0 : row[n] / row[i]));
}

export interface RidgeFit {
  intercept: number;
  coefs: number[];
  feats: FeatName[];
  lambda: number;
  n: number;
}

// Ridge fit of log10(cap) on [1, feats]. With no feats it is the flat
// median multiple, stated as a cap model so the ladder shares one scale.
export function fitRidge(train: Proto[], feats: FeatName[], ctx: Ctx, lambda: number): RidgeFit {
  if (feats.length === 0) {
    return { intercept: median(train.map(logMult)), coefs: [], feats, lambda, n: train.length };
  }
  const k = feats.length + 1;
  const A: number[][] = Array.from({ length: k }, () => new Array(k).fill(0));
  const b: number[] = new Array(k).fill(0);
  for (const p of train) {
    const x = [1, ...feats.map((f) => featValue(f, p, ctx))];
    const y = Math.log10(p.mcap_usd as number);
    for (let i = 0; i < k; i++) {
      b[i] += x[i] * y;
      for (let j = 0; j < k; j++) A[i][j] += x[i] * x[j];
    }
  }
  for (let i = 1; i < k; i++) A[i][i] += lambda;
  const sol = solve(A, b);
  return { intercept: sol[0], coefs: sol.slice(1), feats, lambda, n: train.length };
}

// Predicted log10 multiple (cap / TVL) under a fit.
export function predictLogMult(fit: RidgeFit, p: Proto, ctx: Ctx): number {
  if (fit.feats.length === 0) return fit.intercept;
  let v = fit.intercept;
  for (let i = 0; i < fit.feats.length; i++) v += fit.coefs[i] * featValue(fit.feats[i], p, ctx);
  return v - Math.log10(p.tvl_usd);
}

// ---------- held-out validation ----------

export interface ValResult { median: number; mean: number; n: number; }

function summarize(errs: number[]): ValResult {
  return { median: median(errs), mean: errs.reduce((s, e) => s + e, 0) / errs.length, n: errs.length };
}

export function loo(comps: Proto[], feats: FeatName[], ctx: Ctx, lambda: number): ValResult & { residuals: number[] } {
  const errs: number[] = [];
  const residuals: number[] = [];
  for (let i = 0; i < comps.length; i++) {
    const tr = comps.filter((_, j) => j !== i);
    const fit = fitRidge(tr, feats, ctx, lambda);
    const r = logMult(comps[i] as Proto) - predictLogMult(fit, comps[i] as Proto, ctx);
    residuals.push(r);
    errs.push(Math.abs(r));
  }
  return { ...summarize(errs), residuals };
}

// 5-fold CV. seed>0 re-keys the fold hash (stability check across fold seeds).
export function cv5(comps: Proto[], feats: FeatName[], ctx: Ctx, lambda: number, seed = 0): ValResult & { residuals: number[] } {
  const errs: number[] = [];
  const residuals: number[] = [];
  for (let k = 0; k < 5; k++) {
    const te = comps.filter((p) => hashStr(p.slug + (seed ? ':' + seed : '')) % 5 === k);
    const tr = comps.filter((p) => hashStr(p.slug + (seed ? ':' + seed : '')) % 5 !== k);
    const fit = fitRidge(tr, feats, ctx, lambda);
    for (const p of te) {
      const r = logMult(p) - predictLogMult(fit, p, ctx);
      residuals.push(r);
      errs.push(Math.abs(r));
    }
  }
  return { ...summarize(errs), residuals };
}

export function seedMeanCv(comps: Proto[], feats: FeatName[], ctx: Ctx, lambda: number, seeds = 5): number {
  let sum = 0;
  for (let s = 0; s < seeds; s++) sum += Math.pow(10, cv5(comps, feats, ctx, lambda, s).median);
  return sum / seeds;
}

// Walk-forward: the earliest-listed share prices the latest-listed rest.
// frac = 0.5 is the headline test; 0.6 and 0.4 are printed beside it.
export function walkForward(comps: Proto[], feats: FeatName[], ctx: Ctx, lambda: number, frac = 0.5): ValResult & { nTrain: number; nTest: number; residuals: number[] } {
  const dated = comps.filter((p) => p.listed_at !== null)
    .sort((a, b) => (a.listed_at as string) < (b.listed_at as string) ? -1 : 1);
  const cut = Math.floor(dated.length * frac);
  const fit = fitRidge(dated.slice(0, cut), feats, ctx, lambda);
  const residuals = dated.slice(cut).map((p) => logMult(p) - predictLogMult(fit, p, ctx));
  const errs = residuals.map((r) => Math.abs(r));
  return { ...summarize(errs), nTrain: cut, nTest: dated.length - cut, residuals };
}

// Blind test: the 31 newest dated comps are priced by a fit that never saw
// them (every other comp trains). The newest tokens are the closest thing
// the snapshot has to next season's launches.
export function newestBlind(comps: Proto[], feats: FeatName[], ctx: Ctx, lambda: number, count = 31): ValResult {
  const dated = comps.filter((p) => p.listed_at !== null)
    .sort((a, b) => (a.listed_at as string) < (b.listed_at as string) ? -1 : 1);
  const test = dated.slice(-count);
  const testSlugs = new Set(test.map((p) => p.slug));
  const fit = fitRidge(comps.filter((p) => !testSlugs.has(p.slug)), feats, ctx, lambda);
  const errs = test.map((p) => Math.abs(logMult(p) - predictLogMult(fit, p, ctx)));
  return summarize(errs);
}

// Lambda is chosen by leave-one-out alone, over this grid, on the full
// three-term candidate. The walk-forward is a check, never the selector.
export const LAMBDA_GRID = [0.3, 1, 2, 3, 5, 10];

export function chooseLambda(comps: Proto[], ctx: Ctx): { lambda: number; trail: { lambda: number; loo: number }[] } {
  const trail = LAMBDA_GRID.map((lambda) => ({
    lambda,
    loo: Math.pow(10, loo(comps, ['size', 'chains', 'growth'], ctx, lambda).median),
  }));
  let best = trail[0];
  for (const t of trail) if (t.loo < best.loo) best = t;
  return { lambda: best.lambda, trail };
}

// Bootstrap standard error of the fitted slopes (200 refits, seeded).
export function bootstrapSe(comps: Proto[], feats: FeatName[], ctx: Ctx, lambda: number, B = 200, seed = 20261202): { se: number[]; mean: number[]; negShare: number[] } {
  const rng = mulberry32(seed);
  const draws: number[][] = feats.map(() => []);
  for (let b = 0; b < B; b++) {
    const samp = comps.map(() => comps[Math.floor(rng() * comps.length)]);
    const fit = fitRidge(samp, feats, ctx, lambda);
    fit.coefs.forEach((c, i) => draws[i].push(c));
  }
  const mean = draws.map((xs) => xs.reduce((s, x) => s + x, 0) / xs.length);
  const se = draws.map((xs, i) => Math.sqrt(xs.reduce((s, x) => s + (x - mean[i]) ** 2, 0) / xs.length));
  const negShare = draws.map((xs) => xs.filter((x) => x < 0).length / xs.length);
  return { se, mean, negShare };
}

// ---------- token odds: additive logistic, 4 terms (V4, unchanged) ----------
//
// The odds are the peers' record, not a forecast: the page never says a
// token will launch. A term is kept only if it lowers the Brier score in
// BOTH tests (5-fold and walk-forward) against the kept model so far.
// The category token share is recomputed inside every training fold, so
// nothing is fit on the scored rows.

export type OddsFeat = 'age' | 'cat' | 'size' | 'growth';
export const ODDS_PREFIXES: OddsFeat[][] = [
  [],
  ['age'],
  ['age', 'cat'],
  ['age', 'cat', 'size'],
  ['age', 'cat', 'size', 'growth'],
];
export const ODDS_RIDGE = 5;
export const ODDS_CAT_K = 120;
// Protocols without a listing date are scored at 2 years — near the median
// listed age of the dated protocols (677 days).
export const ODDS_NULL_AGE_DAYS = 730;

// 7-day TVL growth as a sign bin: down more than 5%, flat, up more than 5%.
export function oddsGrowthBin(p: Proto): number {
  const g = p.change_7d;
  if (g === null) return 0;
  if (g < -5) return -1;
  if (g > 5) return 1;
  return 0;
}

export function oddsRaw(p: Proto, feat: OddsFeat, catRates: Record<string, number>, baseRate: number, asOf: string): number {
  switch (feat) {
    case 'age': {
      const a = ageDays(p, asOf);
      return (a === null ? ODDS_NULL_AGE_DAYS : a) / 365;
    }
    case 'cat': return catRates[p.category] ?? baseRate;
    case 'size': return Math.log10(p.tvl_usd);
    case 'growth': return oddsGrowthBin(p);
  }
}

export interface LogitModel {
  beta: number[];
  feats: OddsFeat[];
  means: number[];
  stds: number[];
  catRates: Record<string, number>;
  baseRate: number;
}

function catRatesOf(train: Proto[]): { rates: Record<string, number>; base: number } {
  const base = train.reduce((s, p) => s + (hasToken(p) ? 1 : 0), 0) / train.length;
  const by = new Map<string, number[]>();
  for (const p of train) {
    const arr = by.get(p.category) ?? [];
    arr.push(hasToken(p) ? 1 : 0);
    by.set(p.category, arr);
  }
  const rates: Record<string, number> = {};
  for (const [c, xs] of by) rates[c] = (xs.reduce((s, x) => s + x, 0) + ODDS_CAT_K * base) / (xs.length + ODDS_CAT_K);
  return { rates, base };
}

// Ridge logistic regression (IRLS, intercept unpenalised) on standardised
// features. Feature means and standard deviations come from the training
// fold only.
export function logitFit(train: Proto[], feats: OddsFeat[], asOf: string): LogitModel {
  const { rates, base } = catRatesOf(train);
  const X = train.map((p) => feats.map((f) => oddsRaw(p, f, rates, base, asOf)));
  const means = feats.map((_, i) => X.reduce((s, row) => s + row[i], 0) / train.length);
  const stds = feats.map((_, i) => {
    const sd = Math.sqrt(X.reduce((s, row) => s + (row[i] - means[i]) ** 2, 0) / train.length);
    return sd === 0 ? 1 : sd;
  });
  const Z = X.map((row) => [1, ...row.map((v, i) => (v - means[i]) / stds[i])]);
  const y = train.map((p) => (hasToken(p) ? 1 : 0));
  const k = feats.length + 1;
  let beta = new Array(k).fill(0);
  for (let iter = 0; iter < 60; iter++) {
    const g = new Array(k).fill(0);
    const H: number[][] = Array.from({ length: k }, () => new Array(k).fill(0));
    for (let r = 0; r < train.length; r++) {
      const eta = Z[r].reduce((s, v, i) => s + v * beta[i], 0);
      const pr = 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, eta))));
      const w = Math.max(pr * (1 - pr), 1e-6);
      for (let i = 0; i < k; i++) {
        g[i] += Z[r][i] * (y[r] - pr);
        for (let j = 0; j < k; j++) H[i][j] += Z[r][i] * w * Z[r][j];
      }
    }
    for (let i = 1; i < k; i++) { H[i][i] += ODDS_RIDGE; g[i] -= ODDS_RIDGE * beta[i]; }
    const step = solve(H, g);
    beta = beta.map((b, i) => b + step[i]);
    if (Math.max(...step.map(Math.abs)) < 1e-8) break;
  }
  return { beta, feats, means, stds, catRates: rates, baseRate: base };
}

export function logitOf(model: LogitModel, p: Proto, asOf: string, ageYearsOverride?: number): number {
  let eta = model.beta[0];
  for (let i = 0; i < model.feats.length; i++) {
    let raw = oddsRaw(p, model.feats[i], model.catRates, model.baseRate, asOf);
    if (model.feats[i] === 'age' && ageYearsOverride !== undefined) raw = ageYearsOverride;
    eta += model.beta[i + 1] * ((raw - model.means[i]) / model.stds[i]);
  }
  return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, eta))));
}

// Odds of a token within the next two years, from the same fitted model:
// the share of peers that record a token between this age and two years
// on, among those that had none at this age.
export function oddsWithin2y(model: LogitModel, p: Proto, asOf: string): number {
  const a = ageDays(p, asOf);
  const years = (a === null ? ODDS_NULL_AGE_DAYS : a) / 365;
  const now = logitOf(model, p, asOf, years);
  const later = logitOf(model, p, asOf, years + 2);
  if (now >= 1) return 0;
  return Math.max(0, Math.min(1, (later - now) / (1 - now)));
}

// 5-fold Brier score + log loss for one odds prefix.
export function logitValidate(all: Proto[], feats: OddsFeat[], asOf: string): { brier: number; logloss: number; n: number } {
  let brier = 0;
  let logloss = 0;
  let n = 0;
  for (let k = 0; k < 5; k++) {
    const te = all.filter((p) => hashStr(p.slug) % 5 === k);
    const tr = all.filter((p) => hashStr(p.slug) % 5 !== k);
    const model = logitFit(tr, feats, asOf);
    for (const p of te) {
      const q = logitOf(model, p, asOf);
      const y = hasToken(p) ? 1 : 0;
      brier += (q - y) * (q - y);
      logloss += -(y * Math.log(Math.max(q, 1e-12)) + (1 - y) * Math.log(Math.max(1 - q, 1e-12)));
      n++;
    }
  }
  return { brier: brier / n, logloss: logloss / n, n };
}

export function logitValidate10(all: Proto[], feats: OddsFeat[], asOf: string): { brier: number; n: number } {
  let brier = 0;
  let n = 0;
  for (let k = 0; k < 10; k++) {
    const te = all.filter((p) => hashStr(p.slug) % 10 === k);
    const tr = all.filter((p) => hashStr(p.slug) % 10 !== k);
    const model = logitFit(tr, feats, asOf);
    for (const p of te) {
      const q = logitOf(model, p, asOf);
      const y = hasToken(p) ? 1 : 0;
      brier += (q - y) * (q - y);
      n++;
    }
  }
  return { brier: brier / n, n };
}

// Walk-forward Brier: fit on the protocols listed in the earlier half of
// the dated range, score on the later half. Undated protocols are left out.
export function logitValidateWF(all: Proto[], feats: OddsFeat[], asOf: string): { brier: number; n: number } {
  const dated = all.filter((p) => p.listed_at !== null).sort((a, b) => (a.listed_at as string) < (b.listed_at as string) ? -1 : 1);
  if (dated.length < 20) return { brier: NaN, n: 0 };
  const half = Math.floor(dated.length / 2);
  const model = logitFit(dated.slice(0, half), feats, asOf);
  let brier = 0;
  const te = dated.slice(half);
  for (const p of te) {
    const q = logitOf(model, p, asOf);
    const y = hasToken(p) ? 1 : 0;
    brier += (q - y) * (q - y);
  }
  return { brier: brier / te.length, n: te.length };
}

// Nested validation: the term ladder is re-picked inside each outer fold
// by the same kept-rule on inner 5-fold + inner walk-forward, so the
// printed Brier prices the selection itself, not just the picked terms.
export function logitNestedCv(all: Proto[], asOf: string): { brier: number; n: number; picks: string[] } {
  let sqErr = 0;
  let n = 0;
  const picks: string[] = [];
  for (let k = 0; k < 5; k++) {
    const te = all.filter((p) => hashStr(p.slug) % 5 === k);
    const tr = all.filter((p) => hashStr(p.slug) % 5 !== k);
    let keptBrier = Infinity;
    let keptWf = Infinity;
    let pick: OddsFeat[] = [];
    for (const feats of ODDS_PREFIXES) {
      const b5 = logitValidate(tr, feats, asOf).brier;
      const w = logitValidateWF(tr, feats, asOf);
      const wf = Number.isFinite(w.brier) ? w.brier : Infinity;
      if (feats.length === 0) { keptBrier = b5; keptWf = wf; pick = feats; }
      else if (b5 < keptBrier && wf < keptWf) { keptBrier = b5; keptWf = wf; pick = feats; }
    }
    picks.push(pick.join('+') || 'base');
    const model = logitFit(tr, pick, asOf);
    for (const p of te) {
      const q = logitOf(model, p, asOf);
      const y = hasToken(p) ? 1 : 0;
      sqErr += (q - y) * (q - y);
      n++;
    }
  }
  return { brier: sqErr / n, n, picks };
}

// ---------- farm economics ----------
//
// Expected drop = EV x drop share x (deposit / TVL). The share is the
// SNAPSHOT pro-rata share: a deposit owns its fraction of today's TVL, so
// it owns that fraction of the drop. Age moves the odds, never the share.
// The drop share (8%) is a stated scenario assumption, not market data;
// the sliders change it and the verdicts move.
//
// The capital charge is a BENCHMARK, not a deduction: the T-bill
// opportunity cost of the deposit (2% a year), shown beside the net so
// the reader can compare. The net is the CASH profit: expected drop
// minus gas. A row is Farm when the plan pays at least $25 an hour;
// rows that clear their fees but pay less are Marginal; Skip rows lose
// money after gas.
//
// Two break-evens ride along (new in V6): the launch value at which the
// plan pays exactly $25 an hour, and the smallest deposit that pays
// $25 an hour at the modelled value. Both solve the same equation the
// verdict uses, so the page can show its work.

export const DROP_SHARE_DEFAULT = 0.08;
export const CAPITAL_CHARGE_APR = 0.02;
export const FARM_HOURLY_FLOOR = 25;

const GAS_USD: Record<string, number> = {
  Ethereum: 8, Arbitrum: 0.6, Base: 0.5, Optimism: 0.5, BSC: 0.3,
  Polygon: 0.2, Solana: 0.05, Avalanche: 0.8, Tron: 3,
};

export function gasFor(chain: string): number {
  return GAS_USD[chain] ?? 4;
}

export function depositFor(tvl: number): number {
  if (tvl >= 1e9) return 25000;
  if (tvl >= 1e8) return 10000;
  return 5000;
}

export function holdDaysFor(age: number | null): number {
  if (age === null) return 45;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

export interface Scenario { depositMult: number; dropShare: number; horizonDays: number | null; }

export const DEFAULT_SCENARIO: Scenario = { depositMult: 1, dropShare: DROP_SHARE_DEFAULT, horizonDays: null };

export interface FarmEcon {
  deposit: number;
  holdDays: number;
  share: number;
  expectedDrop: number;
  gas: number;
  txCount: number;
  capitalCharge: number;
  cost: number;
  hours: number;
  net: number;
  netPerHour: number;
  verdict: 'Farm' | 'Marginal' | 'Skip';
  breakEvenLaunchUsd: number | null;
  paysFromUsd: number | null;
}

export function farmEcon(p: Proto, ev: number, odds: number, asOf: string, sc: Scenario): FarmEcon {
  const age = ageDays(p, asOf);
  const deposit = depositFor(p.tvl_usd) * sc.depositMult;
  const holdDays = sc.horizonDays ?? holdDaysFor(age);
  const share = deposit / p.tvl_usd;
  const expectedDrop = ev * sc.dropShare * share;
  const weeks = Math.ceil(holdDays / 7);
  // Transactions: exit probe 2, deposit 1, one points/claim check a week,
  // redeem 1, claim 1.
  const txCount = 2 + 1 + weeks + 1 + 1;
  const gas = txCount * gasFor(p.chains[0] ?? '');
  const capitalCharge = deposit * CAPITAL_CHARGE_APR * (holdDays / 365);
  const cost = gas;
  // 15 min setup + 10 min exit probe + 10 min docs + 10 min deposit
  // + 10 min a week + 10 min redeem + 10 min claim + 5 min records.
  const hours = 0.25 + 10 / 60 + 10 / 60 + 10 / 60 + weeks * (10 / 60) + 10 / 60 + 10 / 60 + 5 / 60;
  const net = expectedDrop - cost;
  const netPerHour = net / hours;
  const verdict = netPerHour >= FARM_HOURLY_FLOOR ? 'Farm' : net > 0 ? 'Marginal' : 'Skip';
  // Break-evens: net = EV * dropShare * share - gas = 25 * hours.
  // breakEvenLaunch: the conditional launch value (EV / odds) that pays
  // $25/h at this deposit. paysFrom: the deposit that pays $25/h at
  // this EV (share scales with deposit; gas and hours do not).
  const needDrop = FARM_HOURLY_FLOOR * hours + gas;
  const evNeeded = share > 0 && sc.dropShare > 0 ? needDrop / (sc.dropShare * share) : Infinity;
  const breakEvenLaunchUsd = odds > 0 && Number.isFinite(evNeeded) ? Math.round(evNeeded / odds) : null;
  const shareNeeded = ev > 0 && sc.dropShare > 0 ? needDrop / (ev * sc.dropShare) : Infinity;
  const paysFromUsd = Number.isFinite(shareNeeded) ? Math.max(1, Math.round(shareNeeded * p.tvl_usd)) : null;
  return {
    deposit, holdDays, share, expectedDrop, gas, txCount, capitalCharge, cost, hours, net, netPerHour,
    verdict, breakEvenLaunchUsd, paysFromUsd,
  };
}

// Rounding used everywhere a float enters board.json, so the browser
// rebuild is byte-identical to the emitted file.
export function r2(x: number): number { return Math.round(x * 100) / 100; }
export function r4(x: number): number { return Math.round(x * 10000) / 10000; }
export function r6(x: number): number { return Math.round(x * 1e6) / 1e6; }

// ---------- snapshot, eligibility ----------

export function parseSnapshot(text: string): Snapshot {
  const raw = JSON.parse(text) as Snapshot;
  if (!raw || !Array.isArray(raw.protocols) || !Array.isArray(raw.watchlist)
    || typeof raw.floor_usd !== 'number' || typeof raw.as_of !== 'string') {
    throw new Error('snapshot is not the shape the model scores');
  }
  return raw;
}

// A launched comp: priced, with a multiple inside sane bounds (the eight
// outside are data errors or wrapped assets, not launches).
export const MULTIPLE_MIN = 0.005;
export const MULTIPLE_MAX = 20;

export function isComp(p: Proto): boolean {
  if (p.mcap_usd === null || p.tvl_usd <= 0 || p.mcap_usd <= 0) return false;
  const ratio = p.mcap_usd / p.tvl_usd;
  return ratio >= MULTIPLE_MIN && ratio <= MULTIPLE_MAX;
}

export function anchorComps(snapshot: Snapshot): Proto[] {
  return snapshot.protocols.filter((p) => isComp(p) && !EXCLUDED_CATS.has(p.category));
}

const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const EXCHANGE_PREFIXES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
const WRAPPED_WORD = /\bwrapped\b|\bstaked\b|\bstaking\b/i;

// Why the watchlist's own exclusion rule sets a protocol aside, or null.
export function exclusionReason(p: Proto): string | null {
  if (EXCLUDED_CATS.has(p.category)) {
    if (p.category === 'CEX') return 'a centralised exchange, not a protocol launch';
    return `a ${p.category.toLowerCase()} product of a token that already trades`;
  }
  if (VERSIONED.test(p.name)) return 'a versioned pool of another protocol';
  for (const prefix of EXCHANGE_PREFIXES) {
    if (p.name.startsWith(prefix)) return `an ${prefix} product, not an independent launch`;
  }
  if (WRAPPED_WORD.test(p.name)) return 'a wrapped or staked product of a token that already trades';
  return null;
}

// The ledger bucket for a set-aside protocol.
export function asideBucket(p: Proto): string {
  if (p.category === 'Bridge' || p.category === 'Canonical Bridge') return 'bridge';
  if (p.category === 'Liquid Staking' || p.category === 'Liquid Restaking' || p.category === 'Restaked BTC') return 'liquid staking';
  if (p.category === 'CEX') return 'exchange';
  if (VERSIONED.test(p.name)) return 'versioned or wrapped';
  for (const prefix of EXCHANGE_PREFIXES) if (p.name.startsWith(prefix)) return 'exchange';
  return 'versioned or wrapped';
}

export function isRankable(p: Proto): boolean {
  return isPreToken(p) && exclusionReason(p) === null;
}

// ---------- money formatting (deterministic, no locale) ----------

export function fmtInt(x: number): string {
  const neg = x < 0;
  const s = Math.round(Math.abs(x)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (neg ? '-$' : '$') + s;
}

export function fmt2(x: number): string {
  const neg = x < 0;
  const a = Math.abs(x);
  const int = Math.floor(a);
  const cents = Math.round((a - int) * 100);
  const s = int.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (neg ? '-$' : '$') + s + '.' + String(cents).padStart(2, '0');
}

export function fmtSigned2(x: number): string {
  return (x >= 0 ? '+' : '') + fmt2(x);
}

// A share as a percent with up to 6 decimals, trailing zeros trimmed.
export function fmtSharePct(share: number): string {
  const v = share * 100;
  let s = v.toFixed(6);
  s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s + '%';
}

// ---------- farm plan: ten costed steps ----------

const VEHICLE: Record<string, string> = {
  Dexs: 'liquidity position', Lending: 'lending position', RWA: 'tokenised asset',
  CDP: 'collateral position', Yield: 'vault position', Derivatives: 'perps position',
  Options: 'options position', 'Yield Aggregator': 'vault position', Restaking: 'restaking position',
  'Liquidity Manager': 'liquidity position', 'Collateral Markets': 'collateral position',
};

const METRIC: Record<string, string> = {
  Dexs: 'pool TVL and volume', Lending: 'borrow rate and utilisation',
  RWA: 'net asset value', CDP: 'collateral ratio', Yield: 'vault share price',
};

export function farmSteps(p: Proto, ev: number, odds: number, asOf: string, sc: Scenario): string[] {
  const econ = farmEcon(p, ev, odds, asOf, sc);
  const chain = p.chains[0] ?? 'Ethereum';
  const asset = chain === 'Tron' ? 'USDT' : 'USDC';
  const gasEach = fmt2(gasFor(chain));
  const vehicle = VEHICLE[p.category] ?? 'vault position';
  const metric = METRIC[p.category] ?? 'net asset value';
  const weeks = Math.ceil(econ.holdDays / 7);
  const midWeek = Math.max(1, Math.floor(weeks / 2));
  const beText = econ.breakEvenLaunchUsd !== null
    ? ` The plan pays $25 an hour if the launch values ${p.name} at ${fmtInt(econ.breakEvenLaunchUsd)} or more`
    : '';
  const fromText = econ.paysFromUsd !== null
    ? `, and pays $25 an hour from a ${fmtInt(econ.paysFromUsd)} deposit at the modelled value.`
    : '.';
  return [
    `Day 0 — Fund a fresh wallet on ${chain} with ${fmtInt(econ.deposit)} in ${asset} plus ${fmt2(3 * gasFor(chain))} for gas, withdrawn from an exchange (${gasEach} a transaction on its first chain).`,
    `Day 0 — Prove the exit first: put $50 into ${p.name}'s ${vehicle} and take it straight back out. If the exit fails or costs more than ${fmt2(2 * gasFor(chain))}, stop here and keep the deposit.`,
    `Day 0 — Open ${p.name} from its DefiLlama page link, read its own terms, and confirm it still records no token. Complete any identity checks (1 to 3 days) with the wallet you will hold in.`,
    `Day 1 — Put the ${fmtInt(econ.deposit)} into ${p.name}'s ${vehicle} with ${asset}; hold the position itself, do not lend or rehypothecate it.`,
    `Weekly x${weeks} — Each week for ${weeks} weeks, check the stated ${metric} of the position, log the balance, and confirm ${p.name}'s TVL (${fmtInt(p.tvl_usd)} today).`,
    `Week ${midWeek} — If ${p.name} runs a points or quests page, complete the tasks it states and log the points; never pay anyone to claim or to boost.`,
    `Any day — Leave early if TVL drops under ${fmtInt(p.tvl_usd * 0.7)} (30% below today) or a token is put on record; claim only from a link ${p.name} itself publishes.`,
    `Day ${econ.holdDays} — Redeem the position back to the wallet and check the amount against the log before moving it anywhere.`,
    `Day ${econ.holdDays} — Claim any drop only from the link ${p.name} publishes, verify the contract matches that link, and send the proceeds back to the exchange.`,
    `Budget — ${fmt2(econ.gas)} gas (${econ.txCount} transactions) on ${fmtInt(econ.deposit)} for ${econ.holdDays} days, ${econ.hours.toFixed(1)} h of work, against an expected drop of ${fmt2(econ.expectedDrop)} (${Math.round(sc.dropShare * 100)}% of ${fmtInt(ev)} for a ${fmtSharePct(econ.share)} pro-rata share of TVL at snapshot). Net ${fmtSigned2(econ.net)} cash, ${fmtSigned2(econ.netPerHour)} an hour. T-bill benchmark on the same deposit: ${fmt2(econ.capitalCharge)} (2% a year) — the net above is before that opportunity cost, compare them.${beText}${fromText}`,
  ];
}

// ---------- board ----------

export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  watchlist: boolean;
  off_list: boolean;
  age_days: number | null;
  implied_value_usd: number;
  full_ev_usd: number | null;
  implied_multiple: number;
  odds: number;
  odds_2yr: number;
  conditional_value_usd: number;
  ev_low_usd: number;
  ev_high_usd: number;
  rank_low: number;
  rank_high: number;
  model: {
    intercept: number;
    size_coef: number;
    chains_coef: number;
    lambda: number;
    log_multiple: number;
  };
  farm: {
    deposit: number;
    hold_days: number;
    share: number;
    expected_drop_usd: number;
    gas_usd: number;
    capital_charge_usd: number;
    cost_usd: number;
    hours: number;
    net_usd: number;
    net_per_hour_usd: number;
    verdict: 'Farm' | 'Marginal' | 'Skip';
    break_even_launch_usd: number | null;
    pays_from_usd: number | null;
  };
  farm_steps: string[];
}

// Off-list rows (above the floor, rankable, not on the watchlist) are
// ranked at half the model's value: DefiLlama records a parent protocol
// for them, so an independent token is less certain. The factor is a
// stated, uniform, conservative assumption; the board shows the
// pre-haircut value beside it.
export const OFF_LIST_HAIRCUT = 0.5;

export interface FittedModels {
  value: RidgeFit;
  odds: LogitModel;
  lambda: number;
  p25: number;
  p75: number;
}

export function fitAll(snapshot: Snapshot): { models: FittedModels; anchors: Proto[]; ctx: Ctx } {
  const anchors = anchorComps(snapshot);
  const ctx = makeCtx(snapshot, anchors);
  const { lambda } = chooseLambda(anchors, ctx);
  const value = fitRidge(anchors, ['size', 'chains'], ctx, lambda);
  const odds = logitFit(snapshot.protocols, ['age', 'cat', 'size', 'growth'], snapshot.as_of);
  const cv = cv5(anchors, ['size', 'chains'], ctx, lambda);
  const sorted = [...cv.residuals].sort((a, b) => a - b);
  const p25 = quantileExclusive(sorted, 0.25);
  const p75 = quantileExclusive(sorted, 0.75);
  return { models: { value, odds, lambda, p25, p75 }, anchors, ctx };
}

export function buildBoard(snapshot: Snapshot): BoardRow[] {
  const { models, ctx } = fitAll(snapshot);
  const { value: model, odds: oddsModel, p25, p75 } = models;

  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, Proto>();
  // The watchlist is the floor: every slug the snapshot carries.
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  // The early radar: pre-token protocols below the watchlist floor that
  // pass the watchlist's own exclusion rule.
  const early = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && p.tvl_usd < snapshot.floor_usd && isRankable(p))
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  for (const p of early) chosen.set(p.slug, p);
  // The off-list radar: above the floor, rankable, not on the watchlist.
  // The house left them out because DefiLlama records a parent protocol
  // for them; a radar that finds only the watchlist misses the largest
  // pre-token names in the snapshot, so they are ranked at half value.
  const offList = new Set<string>();
  const offListRows = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && p.tvl_usd >= snapshot.floor_usd && isRankable(p))
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  for (const p of offListRows) { chosen.set(p.slug, p); offList.add(p.slug); }

  const scored = [...chosen.values()].map((p) => {
    const age = ageDays(p, snapshot.as_of);
    const logMultPred = predictLogMult(model, p, ctx);
    const mult = Math.pow(10, logMultPred);
    const conditional = Math.max(1, Math.round(p.tvl_usd * mult));
    const odds = logitOf(oddsModel, p, snapshot.as_of);
    const odds2 = oddsWithin2y(oddsModel, p, snapshot.as_of);
    const fullEv = Math.max(1, Math.round(conditional * odds));
    const isOff = offList.has(p.slug);
    const ev = isOff ? Math.max(1, Math.round(fullEv * OFF_LIST_HAIRCUT)) : fullEv;
    const lowFull = Math.max(1, Math.round(p.tvl_usd * Math.pow(10, logMultPred + p25) * odds));
    const highFull = Math.max(1, Math.round(p.tvl_usd * Math.pow(10, logMultPred + p75) * odds));
    const low = isOff ? Math.max(1, Math.round(lowFull * OFF_LIST_HAIRCUT)) : lowFull;
    const high = isOff ? Math.max(1, Math.round(highFull * OFF_LIST_HAIRCUT)) : highFull;
    const econ = farmEcon(p, ev, odds, snapshot.as_of, DEFAULT_SCENARIO);
    const steps = farmSteps(p, ev, odds, snapshot.as_of, DEFAULT_SCENARIO);
    return { p, age, logMultPred, mult, conditional, odds, odds2, ev, fullEv, isOff, low, high, econ, steps };
  });
  scored.sort((a, b) => b.ev - a.ev || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  // Rank range: the best and worst rank the row's P25-P75 band allows
  // against every other row's band.
  const rankRange = scored.map((s) => {
    let lo = 1;
    let hi = 1;
    for (const t of scored) {
      if (t === s) continue;
      if (t.low > s.high) lo++;
      if (t.high > s.low) hi++;
    }
    return { lo, hi };
  });
  return scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    mcap_usd: s.p.mcap_usd,
    listed_at: s.p.listed_at,
    gecko_id: s.p.gecko_id,
    symbol: s.p.symbol,
    token_status: 'pre-token' as const,
    watchlist: snapshot.watchlist.includes(s.p.slug),
    off_list: s.isOff,
    age_days: s.age,
    implied_value_usd: s.ev,
    full_ev_usd: s.isOff ? s.fullEv : null,
    implied_multiple: r6(s.mult),
    odds: r4(s.odds),
    odds_2yr: r4(s.odds2),
    conditional_value_usd: s.conditional,
    ev_low_usd: s.low,
    ev_high_usd: s.high,
    rank_low: rankRange[i].lo,
    rank_high: rankRange[i].hi,
    model: {
      intercept: r6(model.intercept),
      size_coef: r6(model.coefs[0] ?? 0),
      chains_coef: r6(model.coefs[1] ?? 0),
      lambda: model.lambda,
      log_multiple: r6(s.logMultPred),
    },
    farm: {
      deposit: s.econ.deposit,
      hold_days: s.econ.holdDays,
      share: r6(s.econ.share),
      expected_drop_usd: r2(s.econ.expectedDrop),
      gas_usd: r2(s.econ.gas),
      capital_charge_usd: r2(s.econ.capitalCharge),
      cost_usd: r2(s.econ.cost),
      hours: r2(s.econ.hours),
      net_usd: r2(s.econ.net),
      net_per_hour_usd: r2(s.econ.netPerHour),
      verdict: s.econ.verdict,
      break_even_launch_usd: s.econ.breakEvenLaunchUsd,
      pays_from_usd: s.econ.paysFromUsd,
    },
    farm_steps: s.steps,
  }));
}

// ---------- ledger: every protocol accounted for ----------

export interface Ledger {
  total: number;
  rankedWatchlist: number;
  rankedEarly: number;
  rankedOffList: number;
  pricedComps: number;
  tokenNoCap: number;
  setAside: number;
  asideBuckets: Record<string, number>;
  setAsideExamples: { name: string; tvl_usd: number; reason: string }[];
}

export function buildLedger(snapshot: Snapshot, board: BoardRow[]): Ledger {
  const boardSlugs = new Set(board.map((r) => r.slug));
  const asideBuckets: Record<string, number> = {};
  let setAside = 0;
  const aside: Proto[] = [];
  for (const p of snapshot.protocols) {
    if (isPreToken(p) && exclusionReason(p) !== null) {
      setAside++;
      aside.push(p);
      const b = asideBucket(p);
      asideBuckets[b] = (asideBuckets[b] ?? 0) + 1;
    }
  }
  // The largest set-aside names, with the rule's own reason — derived
  // from the snapshot, never hardcoded.
  const setAsideExamples = aside
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1))
    .slice(0, 6)
    .map((p) => ({ name: p.name, tvl_usd: p.tvl_usd, reason: exclusionReason(p) as string }));
  const pricedComps = snapshot.protocols.filter((p) => hasToken(p) && p.mcap_usd !== null && p.mcap_usd > 0).length;
  const tokenNoCap = snapshot.protocols.filter((p) => hasToken(p) && (p.mcap_usd === null || p.mcap_usd <= 0)).length;
  return {
    total: snapshot.protocols.length,
    rankedWatchlist: board.filter((r) => r.watchlist).length,
    rankedEarly: board.filter((r) => !r.watchlist && !r.off_list).length,
    rankedOffList: board.filter((r) => r.off_list).length,
    pricedComps,
    tokenNoCap,
    setAside,
    asideBuckets,
    setAsideExamples,
  };
}

// ---------- validation bundle the dashboard prints ----------

export interface ValueTermRow {
  term: string;
  loo: number;
  wf: number;
  verdict: 'baseline' | 'kept' | 'not kept' | 'placebo';
}

export interface OddsTermRow {
  term: string;
  brier: number;
  brier10: number;
  brierWf: number;
  verdict: 'baseline' | 'kept' | 'not kept';
}

export interface Validation {
  anchors: number;
  comps: number;
  lambda: number;
  lambdaTrail: { lambda: number; loo: number }[];
  intercept: number;
  sizeCoef: number;
  chainsCoef: number;
  sizeSe: number;
  chainsSe: number;
  chainsNegShare: number;
  loo: number;
  cvMedian: number;
  cvSeedMean: number;
  wf: number;
  wf60: number;
  wf40: number;
  newest31: number;
  flatWf: number;
  flatLoo: number;
  rSquared: number;
  p25: number;
  p75: number;
  p10: number;
  p90: number;
  insideBand: number;
  inside90: number;
  wfInsideBand: number;
  wfInside90: number;
  terms: ValueTermRow[];
  odds: OddsTermRow[];
  oddsNestedBrier: number;
  oddsNestedPicks: string[];
  oddsBaseRate: number;
  peerCount: number;
  peerTokenCount: number;
}

const TERM_SPECS: { term: string; feats: FeatName[]; kind: 'baseline' | 'term' | 'placebo' }[] = [
  { term: 'flat median multiple', feats: [], kind: 'baseline' },
  { term: '+ size curve, log TVL', feats: ['size'], kind: 'term' },
  { term: '+ chain count, log', feats: ['size', 'chains'], kind: 'term' },
  { term: '+ 7-day TVL growth', feats: ['size', 'chains', 'growth'], kind: 'term' },
  { term: '+ age, log days listed', feats: ['size', 'chains', 'growth', 'age'], kind: 'term' },
  { term: '+ control: next comp\u2019s growth', feats: ['size', 'chains', 'control'], kind: 'placebo' },
];

const ODDS_TERM_NAMES = ['base rate, all peers', '+ years listed', '+ category token share', '+ size, log TVL', '+ 7-day growth bin'];

export function buildValidation(snapshot: Snapshot): Validation {
  const anchors = anchorComps(snapshot);
  const ctx = makeCtx(snapshot, anchors);
  const { lambda, trail } = chooseLambda(anchors, ctx);
  const fit = fitRidge(anchors, ['size', 'chains'], ctx, lambda);
  const boot = bootstrapSe(anchors, ['size', 'chains'], ctx, lambda);

  const looRes = loo(anchors, ['size', 'chains'], ctx, lambda);
  const cv = cv5(anchors, ['size', 'chains'], ctx, lambda);
  const wf = walkForward(anchors, ['size', 'chains'], ctx, lambda, 0.5);
  const wf60 = walkForward(anchors, ['size', 'chains'], ctx, lambda, 0.6);
  const wf40 = walkForward(anchors, ['size', 'chains'], ctx, lambda, 0.4);
  const newest = newestBlind(anchors, ['size', 'chains'], ctx, lambda, 31);
  const flatLoo = loo(anchors, [], ctx, lambda);
  const flatWf = walkForward(anchors, [], ctx, lambda, 0.5);

  // Out-of-fold R2 and range calibration from the 5-fold residuals.
  const ys = anchors.map((p) => Math.log10(p.mcap_usd as number));
  const yMean = ys.reduce((s, y) => s + y, 0) / ys.length;
  const ssTot = ys.reduce((s, y) => s + (y - yMean) ** 2, 0);
  const ssRes = cv.residuals.reduce((s, r) => s + r * r, 0);
  const sorted = [...cv.residuals].sort((a, b) => a - b);
  const p25 = quantileExclusive(sorted, 0.25);
  const p75 = quantileExclusive(sorted, 0.75);
  const p10 = quantileExclusive(sorted, 0.10);
  const p90 = quantileExclusive(sorted, 0.90);
  const inside = (res: number[], lo: number, hi: number) => res.filter((r) => r >= lo && r <= hi).length / res.length;

  // Term ladder: a term is kept only if it lowers BOTH the leave-one-out
  // miss and the walk-forward miss against the kept model so far.
  const terms: ValueTermRow[] = [];
  let keptLoo = Infinity;
  let keptWf = Infinity;
  for (const spec of TERM_SPECS) {
    const l = Math.pow(10, loo(anchors, spec.feats, ctx, lambda).median);
    const w = Math.pow(10, walkForward(anchors, spec.feats, ctx, lambda, 0.5).median);
    let verdict: ValueTermRow['verdict'];
    if (spec.kind === 'baseline') { verdict = 'baseline'; keptLoo = l; keptWf = w; }
    else if (spec.kind === 'placebo') verdict = 'placebo';
    else if (l < keptLoo && w < keptWf) { verdict = 'kept'; keptLoo = l; keptWf = w; }
    else verdict = 'not kept';
    terms.push({ term: spec.term, loo: l, wf: w, verdict });
  }

  // Odds ladder, same kept-rule on Brier (5-fold and walk-forward).
  const odds: OddsTermRow[] = [];
  let keptBrier = Infinity;
  let keptBrierWf = Infinity;
  ODDS_PREFIXES.forEach((feats, i) => {
    const v5 = logitValidate(snapshot.protocols, feats, snapshot.as_of);
    const v10 = logitValidate10(snapshot.protocols, feats, snapshot.as_of);
    const vw = logitValidateWF(snapshot.protocols, feats, snapshot.as_of);
    let verdict: OddsTermRow['verdict'];
    if (i === 0) { verdict = 'baseline'; keptBrier = v5.brier; keptBrierWf = vw.brier; }
    else if (v5.brier < keptBrier && vw.brier < keptBrierWf) { verdict = 'kept'; keptBrier = v5.brier; keptBrierWf = vw.brier; }
    else verdict = 'not kept';
    odds.push({ term: ODDS_TERM_NAMES[i], brier: v5.brier, brier10: v10.brier, brierWf: vw.brier, verdict });
  });
  const nested = logitNestedCv(snapshot.protocols, snapshot.as_of);

  return {
    anchors: anchors.length,
    comps: snapshot.protocols.filter(isComp).length,
    lambda,
    lambdaTrail: trail,
    intercept: fit.intercept,
    sizeCoef: fit.coefs[0] ?? 0,
    chainsCoef: fit.coefs[1] ?? 0,
    sizeSe: boot.se[0] ?? 0,
    chainsSe: boot.se[1] ?? 0,
    chainsNegShare: boot.negShare[1] ?? 0,
    loo: Math.pow(10, looRes.median),
    cvMedian: Math.pow(10, cv.median),
    cvSeedMean: seedMeanCv(anchors, ['size', 'chains'], ctx, lambda),
    wf: Math.pow(10, wf.median),
    wf60: Math.pow(10, wf60.median),
    wf40: Math.pow(10, wf40.median),
    newest31: Math.pow(10, newest.median),
    flatWf: Math.pow(10, flatWf.median),
    flatLoo: Math.pow(10, flatLoo.median),
    rSquared: 1 - ssRes / ssTot,
    p25, p75, p10, p90,
    insideBand: inside(cv.residuals, p25, p75),
    inside90: inside(cv.residuals, p10, p90),
    wfInsideBand: inside(wf.residuals, p25, p75),
    wfInside90: inside(wf.residuals, p10, p90),
    terms,
    odds,
    oddsNestedBrier: nested.brier,
    oddsNestedPicks: nested.picks,
    oddsBaseRate: snapshot.protocols.filter(hasToken).length / snapshot.protocols.length,
    peerCount: snapshot.protocols.length,
    peerTokenCount: snapshot.protocols.filter(hasToken).length,
  };
}

// ---------- radar bundle + gate self-check ----------

export interface Radar {
  model_version: string;
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Proto[];
  watchlist: string[];
  board: BoardRow[];
  boardJson: string;
  validation: Validation;
  ledger: Ledger;
  live: { slug: string; name: string; category: string; tvl_usd: number; mcap_usd: number }[];
  set_aside: { slug: string; name: string; category: string; tvl_usd: number; reason: string }[];
}

export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: Radar } {
  const board = buildBoard(snapshot);
  const boardJson = `${JSON.stringify({ rows: board })}\n`;
  const live = snapshot.protocols
    .filter((p) => hasToken(p) && p.mcap_usd !== null && p.mcap_usd > 0)
    .sort((a, b) => (b.mcap_usd as number) - (a.mcap_usd as number))
    .map((p) => ({ slug: p.slug, name: p.name, category: p.category, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd as number }));
  const setAside = snapshot.protocols
    .filter((p) => isPreToken(p) && exclusionReason(p) !== null)
    .sort((a, b) => b.tvl_usd - a.tvl_usd)
    .map((p) => ({ slug: p.slug, name: p.name, category: p.category, tvl_usd: p.tvl_usd, reason: exclusionReason(p) as string }));
  const radar: Radar = {
    model_version: MODEL_VERSION,
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    protocols: snapshot.protocols,
    watchlist: snapshot.watchlist,
    board,
    boardJson,
    validation: buildValidation(snapshot),
    ledger: buildLedger(snapshot, board),
    live,
    set_aside: setAside,
  };
  return { board, radar };
}

export function dataScript(radar: Radar): string {
  return `window.RADAR = ${JSON.stringify(radar)};\n`;
}

// The gate's board rules, checked before anything is written: ranks are
// exactly 1..N, implied values never rise, every watchlist slug is
// ranked, every farm plan holds 3-12 steps of 20-600 characters, and
// every range holds its value.
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) return `board holds ${board.length} rows`;
  const ranks = new Set(board.map((r) => r.rank));
  if (ranks.size !== board.length) return 'ranks are not 1..N once each';
  const byRank = [...board].sort((a, b) => a.rank - b.rank);
  for (let i = 1; i < byRank.length; i++) {
    if (byRank[i].implied_value_usd > byRank[i - 1].implied_value_usd) return `implied value rises at rank ${byRank[i].rank}`;
  }
  const slugs = new Set(snapshot.protocols.map((p) => p.slug));
  const boardSlugs = new Set<string>();
  for (const r of board) {
    if (!slugs.has(r.slug)) return `${r.slug} is not a snapshot protocol`;
    if (boardSlugs.has(r.slug)) return `${r.slug} is ranked twice`;
    boardSlugs.add(r.slug);
    if (!Number.isInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has no positive whole implied value`;
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} holds ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) {
      const t = s.trim();
      if (t.length < 20 || t.length > 600) return `${r.slug} has a farm step of ${t.length} characters`;
    }
    if (!(r.ev_low_usd <= r.implied_value_usd && r.implied_value_usd <= r.ev_high_usd)) {
      return `${r.slug} has a range that does not hold its value`;
    }
  }
  for (const slug of snapshot.watchlist) {
    if (!boardSlugs.has(slug)) return `watchlist slug ${slug} is not ranked`;
  }
  return null;
}
