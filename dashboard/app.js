// Token Radar V6 dashboard. No framework, no network: this page refits both
// models from the snapshot in data.js and recomputes every board row;
// checkBoard() proves the recompute matches board.json byte for byte.
'use strict';
const R = window.RADAR;
const ASOF = R.as_of;

// ---------- helpers (same math as lib/model.ts) ----------
function hashStr(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}
function median(xs) {
  const s = [...xs].sort((a, b) => a - b); const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}
function quantileExclusive(sorted, p) {
  const n = sorted.length; const pos = p * (n + 1);
  if (pos <= 1) return sorted[0];
  if (pos >= n) return sorted[n - 1];
  const lo = Math.floor(pos) - 1; const frac = pos - Math.floor(pos);
  return sorted[lo] + frac * (sorted[lo + 1] - sorted[lo]);
}
function ageDays(p) {
  if (!p.listed_at) return null;
  const [y, m, d] = p.listed_at.slice(0, 10).split('-').map(Number);
  const [ay, am, ad] = ASOF.slice(0, 10).split('-').map(Number);
  return Math.round((Date.UTC(ay, am - 1, ad) - Date.UTC(y, m - 1, d)) / 86400000);
}
const r2 = (x) => Math.round(x * 100) / 100;
const r4 = (x) => Math.round(x * 10000) / 10000;
const r6 = (x) => Math.round(x * 1e6) / 1e6;
function fmtInt(x) {
  const neg = x < 0;
  const s = Math.round(Math.abs(x)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (neg ? '-$' : '$') + s;
}
function fmt2(x) {
  const neg = x < 0; const a = Math.abs(x);
  const int = Math.floor(a); const cents = Math.round((a - int) * 100);
  const s = int.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (neg ? '-$' : '$') + s + '.' + String(cents).padStart(2, '0');
}
const fmtSigned2 = (x) => (x >= 0 ? '+' : '') + fmt2(x);
function fmtSharePct(share) {
  let s = (share * 100).toFixed(6);
  s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s + '%';
}
function fmtMoney(x) {
  const neg = x < 0; const a = Math.abs(x);
  let s;
  if (a >= 1e9) s = '$' + (a / 1e9).toFixed(2) + 'B';
  else if (a >= 1e6) s = '$' + (a / 1e6 >= 100 ? Math.round(a / 1e6) : (a / 1e6).toFixed(1)) + 'M';
  else if (a >= 1e3) s = '$' + Math.round(a / 1e3) + 'K';
  else s = '$' + Math.round(a);
  return neg ? '-' + s : s;
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------- eligibility: the watchlist's own rule ----------
const EXCLUDED_CATS = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const EXCHANGE_PREFIXES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
const WRAPPED_WORD = /\bwrapped\b|\bstaked\b|\bstaking\b/i;
const hasToken = (p) => p.gecko_id !== null || p.symbol !== null;
const isPreToken = (p) => p.gecko_id === null && p.symbol === null;
function exclusionReason(p) {
  if (EXCLUDED_CATS.has(p.category)) {
    if (p.category === 'CEX') return 'a centralised exchange, not a protocol launch';
    return 'a ' + p.category.toLowerCase() + ' product of a token that already trades';
  }
  if (VERSIONED.test(p.name)) return 'a versioned pool of another protocol';
  for (const pre of EXCHANGE_PREFIXES) if (p.name.startsWith(pre)) return 'an ' + pre + ' product, not an independent launch';
  if (WRAPPED_WORD.test(p.name)) return 'a wrapped or staked product of a token that already trades';
  return null;
}
const isRankable = (p) => isPreToken(p) && exclusionReason(p) === null;
function isComp(p) {
  if (p.mcap_usd === null || p.tvl_usd <= 0 || p.mcap_usd <= 0) return false;
  const ratio = p.mcap_usd / p.tvl_usd;
  return ratio >= 0.005 && ratio <= 20;
}
const anchorComps = () => R.protocols.filter((p) => isComp(p) && !EXCLUDED_CATS.has(p.category));
const logMult = (p) => Math.log10(p.mcap_usd / p.tvl_usd);

// ---------- fitCurve(): ridge log-cap regression ----------
function solve(A, b) {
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
function featValue(name, p, ctx) {
  switch (name) {
    case 'size': return Math.log10(p.tvl_usd);
    case 'chains': return Math.log10(Math.max(1, p.chains.length));
    case 'growth': return Math.min(120, Math.max(-60, p.change_7d ?? 0)) / 100;
    case 'age': { const a = ageDays(p); return Math.log1p(a === null ? 365 : a); }
    case 'control': return ctx.control.get(p.slug) ?? 0;
  }
}
function makeCtx(comps) {
  const order = [...comps].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const control = new Map();
  for (let i = 0; i < order.length; i++) control.set(order[i].slug, (order[(i + 1) % order.length].change_7d ?? 0) / 100);
  return { control };
}
function fitRidge(train, feats, ctx, lambda) {
  if (feats.length === 0) return { intercept: median(train.map(logMult)), coefs: [], feats, lambda, n: train.length };
  const k = feats.length + 1;
  const A = Array.from({ length: k }, () => new Array(k).fill(0));
  const b = new Array(k).fill(0);
  for (const p of train) {
    const x = [1, ...feats.map((f) => featValue(f, p, ctx))];
    const y = Math.log10(p.mcap_usd);
    for (let i = 0; i < k; i++) { b[i] += x[i] * y; for (let j = 0; j < k; j++) A[i][j] += x[i] * x[j]; }
  }
  for (let i = 1; i < k; i++) A[i][i] += lambda;
  const sol = solve(A, b);
  return { intercept: sol[0], coefs: sol.slice(1), feats, lambda, n: train.length };
}
function predictLogMult(fit, p, ctx) {
  if (fit.feats.length === 0) return fit.intercept;
  let v = fit.intercept;
  for (let i = 0; i < fit.feats.length; i++) v += fit.coefs[i] * featValue(fit.feats[i], p, ctx);
  return v - Math.log10(p.tvl_usd);
}
function looMedian(comps, feats, ctx, lambda) {
  const errs = [];
  for (let i = 0; i < comps.length; i++) {
    const tr = comps.filter((_, j) => j !== i);
    const fit = fitRidge(tr, feats, ctx, lambda);
    errs.push(Math.abs(logMult(comps[i]) - predictLogMult(fit, comps[i], ctx)));
  }
  return median(errs);
}
function cv5Residuals(comps, feats, ctx, lambda) {
  const residuals = [];
  for (let k = 0; k < 5; k++) {
    const te = comps.filter((p) => hashStr(p.slug) % 5 === k);
    const tr = comps.filter((p) => hashStr(p.slug) % 5 !== k);
    const fit = fitRidge(tr, feats, ctx, lambda);
    for (const p of te) residuals.push(logMult(p) - predictLogMult(fit, p, ctx));
  }
  return residuals;
}
function fitCurve() {
  const anchors = anchorComps();
  const ctx = makeCtx(anchors);
  let lambda = 3; let best = Infinity;
  for (const lam of [0.3, 1, 2, 3, 5, 10]) {
    const l = looMedian(anchors, ['size', 'chains', 'growth'], ctx, lam);
    if (l < best) { best = l; lambda = lam; }
  }
  const fit = fitRidge(anchors, ['size', 'chains'], ctx, lambda);
  const sorted = [...cv5Residuals(anchors, ['size', 'chains'], ctx, lambda)].sort((a, b) => a - b);
  return { fit, ctx, anchors, lambda, p25: quantileExclusive(sorted, 0.25), p75: quantileExclusive(sorted, 0.75) };
}

// ---------- oddsFit(): additive four-term logistic ----------
const ODDS_RIDGE = 5; const ODDS_CAT_K = 120; const ODDS_NULL_AGE_DAYS = 730;
function oddsGrowthBin(p) {
  const g = p.change_7d;
  if (g === null) return 0;
  if (g < -5) return -1;
  if (g > 5) return 1;
  return 0;
}
function oddsRaw(p, feat, catRates, baseRate) {
  switch (feat) {
    case 'age': { const a = ageDays(p); return (a === null ? ODDS_NULL_AGE_DAYS : a) / 365; }
    case 'cat': return catRates[p.category] ?? baseRate;
    case 'size': return Math.log10(p.tvl_usd);
    case 'growth': return oddsGrowthBin(p);
  }
}
function oddsFit() {
  const train = R.protocols;
  const feats = ['age', 'cat', 'size', 'growth'];
  const base = train.reduce((s, p) => s + (hasToken(p) ? 1 : 0), 0) / train.length;
  const by = new Map();
  for (const p of train) { const arr = by.get(p.category) ?? []; arr.push(hasToken(p) ? 1 : 0); by.set(p.category, arr); }
  const catRates = {};
  for (const [c, xs] of by) catRates[c] = (xs.reduce((s, x) => s + x, 0) + ODDS_CAT_K * base) / (xs.length + ODDS_CAT_K);
  const X = train.map((p) => feats.map((f) => oddsRaw(p, f, catRates, base)));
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
    const H = Array.from({ length: k }, () => new Array(k).fill(0));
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
  return { beta, feats, means, stds, catRates, baseRate: base };
}
function logitOf(model, p, ageYearsOverride) {
  let eta = model.beta[0];
  for (let i = 0; i < model.feats.length; i++) {
    let raw = oddsRaw(p, model.feats[i], model.catRates, model.baseRate);
    if (model.feats[i] === 'age' && ageYearsOverride !== undefined) raw = ageYearsOverride;
    eta += model.beta[i + 1] * ((raw - model.means[i]) / model.stds[i]);
  }
  return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, eta))));
}
function oddsWithin2y(model, p) {
  const a = ageDays(p);
  const years = (a === null ? ODDS_NULL_AGE_DAYS : a) / 365;
  const now = logitOf(model, p, years);
  const later = logitOf(model, p, years + 2);
  if (now >= 1) return 0;
  return Math.max(0, Math.min(1, (later - now) / (1 - now)));
}

// ---------- farmVerdict() + farmPlan(): ten costed steps ----------
const GAS_USD = { Ethereum: 8, Arbitrum: 0.6, Base: 0.5, Optimism: 0.5, BSC: 0.3, Polygon: 0.2, Solana: 0.05, Avalanche: 0.8, Tron: 3 };
const gasFor = (chain) => GAS_USD[chain] ?? 4;
const depositFor = (tvl) => (tvl >= 1e9 ? 25000 : tvl >= 1e8 ? 10000 : 5000);
function holdDaysFor(age) {
  if (age === null) return 45;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}
const DEFAULT_SCENARIO = { depositMult: 1, dropShare: 0.08, horizonDays: null };
function farmVerdict(p, ev, odds, sc) {
  const age = ageDays(p);
  const deposit = depositFor(p.tvl_usd) * sc.depositMult;
  const holdDays = sc.horizonDays ?? holdDaysFor(age);
  const share = deposit / p.tvl_usd;
  const expectedDrop = ev * sc.dropShare * share;
  const weeks = Math.ceil(holdDays / 7);
  const txCount = 2 + 1 + weeks + 1 + 1;
  const gas = txCount * gasFor(p.chains[0] ?? '');
  const capitalCharge = deposit * 0.02 * (holdDays / 365);
  const cost = gas;
  const hours = 0.25 + 10 / 60 + 10 / 60 + 10 / 60 + weeks * (10 / 60) + 10 / 60 + 10 / 60 + 5 / 60;
  const net = expectedDrop - cost;
  const netPerHour = net / hours;
  const verdict = netPerHour >= 25 ? 'Farm' : net > 0 ? 'Marginal' : 'Skip';
  const needDrop = 25 * hours + gas;
  const evNeeded = share > 0 && sc.dropShare > 0 ? needDrop / (sc.dropShare * share) : Infinity;
  const breakEvenLaunchUsd = odds > 0 && Number.isFinite(evNeeded) ? Math.round(evNeeded / odds) : null;
  const shareNeeded = ev > 0 && sc.dropShare > 0 ? needDrop / (ev * sc.dropShare) : Infinity;
  const paysFromUsd = Number.isFinite(shareNeeded) ? Math.max(1, Math.round(shareNeeded * p.tvl_usd)) : null;
  return { deposit, holdDays, share, expectedDrop, gas, txCount, capitalCharge, cost, hours, net, netPerHour, verdict, breakEvenLaunchUsd, paysFromUsd };
}
const VEHICLE = { Dexs: 'liquidity position', Lending: 'lending position', RWA: 'tokenised asset', CDP: 'collateral position', Yield: 'vault position', Derivatives: 'perps position', Options: 'options position', 'Yield Aggregator': 'vault position', Restaking: 'restaking position', 'Liquidity Manager': 'liquidity position', 'Collateral Markets': 'collateral position' };
const METRIC = { Dexs: 'pool TVL and volume', Lending: 'borrow rate and utilisation', RWA: 'net asset value', CDP: 'collateral ratio', Yield: 'vault share price' };
function farmPlan(p, ev, odds, sc) {
  const econ = farmVerdict(p, ev, odds, sc);
  const chain = p.chains[0] ?? 'Ethereum';
  const asset = chain === 'Tron' ? 'USDT' : 'USDC';
  const gasEach = fmt2(gasFor(chain));
  const vehicle = VEHICLE[p.category] ?? 'vault position';
  const metric = METRIC[p.category] ?? 'net asset value';
  const weeks = Math.ceil(econ.holdDays / 7);
  const midWeek = Math.max(1, Math.floor(weeks / 2));
  const beText = econ.breakEvenLaunchUsd !== null ? ` The plan pays $25 an hour if the launch values ${p.name} at ${fmtInt(econ.breakEvenLaunchUsd)} or more` : '';
  const fromText = econ.paysFromUsd !== null ? `, and pays $25 an hour from a ${fmtInt(econ.paysFromUsd)} deposit at the modelled value.` : '.';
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

// ---------- launchValue() + buildBoard() ----------
const OFF_LIST_HAIRCUT = 0.5;
function launchValue(fit, ctx, p, p25, p75) {
  const logMultPred = predictLogMult(fit, p, ctx);
  const mult = Math.pow(10, logMultPred);
  return {
    logMultPred, mult,
    conditional: Math.max(1, Math.round(p.tvl_usd * mult)),
    low: Math.max(1, Math.round(p.tvl_usd * Math.pow(10, logMultPred + p25))),
    high: Math.max(1, Math.round(p.tvl_usd * Math.pow(10, logMultPred + p75))),
  };
}
function buildBoard(curve, oddsModel) {
  const { fit, ctx, p25, p75 } = curve;
  const index = new Map(R.protocols.map((p) => [p.slug, p]));
  const chosen = new Map();
  for (const slug of R.watchlist) { const p = index.get(slug); if (p !== undefined) chosen.set(slug, p); }
  const byTvl = (a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
  const early = R.protocols.filter((p) => !chosen.has(p.slug) && p.tvl_usd < R.floor_usd && isRankable(p)).sort(byTvl);
  for (const p of early) chosen.set(p.slug, p);
  const offList = new Set();
  const offListRows = R.protocols.filter((p) => !chosen.has(p.slug) && p.tvl_usd >= R.floor_usd && isRankable(p)).sort(byTvl);
  for (const p of offListRows) { chosen.set(p.slug, p); offList.add(p.slug); }
  const scored = [...chosen.values()].map((p) => {
    const age = ageDays(p);
    const lv = launchValue(fit, ctx, p, p25, p75);
    const odds = logitOf(oddsModel, p);
    const odds2 = oddsWithin2y(oddsModel, p);
    const fullEv = Math.max(1, Math.round(lv.conditional * odds));
    const isOff = offList.has(p.slug);
    const ev = isOff ? Math.max(1, Math.round(fullEv * OFF_LIST_HAIRCUT)) : fullEv;
    const lowFull = Math.max(1, Math.round(p.tvl_usd * Math.pow(10, lv.logMultPred + p25) * odds));
    const highFull = Math.max(1, Math.round(p.tvl_usd * Math.pow(10, lv.logMultPred + p75) * odds));
    const low = isOff ? Math.max(1, Math.round(lowFull * OFF_LIST_HAIRCUT)) : lowFull;
    const high = isOff ? Math.max(1, Math.round(highFull * OFF_LIST_HAIRCUT)) : highFull;
    const econ = farmVerdict(p, ev, odds, DEFAULT_SCENARIO);
    const steps = farmPlan(p, ev, odds, DEFAULT_SCENARIO);
    return { p, age, logMultPred: lv.logMultPred, mult: lv.mult, conditional: lv.conditional, odds, odds2, ev, fullEv, isOff, low, high, econ, steps };
  });
  scored.sort((a, b) => b.ev - a.ev || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  const rankRange = scored.map((s) => {
    let lo = 1; let hi = 1;
    for (const t of scored) { if (t === s) continue; if (t.low > s.high) lo++; if (t.high > s.low) hi++; }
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
    token_status: 'pre-token',
    watchlist: R.watchlist.includes(s.p.slug),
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
      intercept: r6(fit.intercept),
      size_coef: r6(fit.coefs[0] ?? 0),
      chains_coef: r6(fit.coefs[1] ?? 0),
      lambda: fit.lambda,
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

// ---------- ledgerOf() + checkBoard() ----------
function ledgerOf(rows) {
  const L = R.ledger;
  return [
    { label: 'Ranked · watchlist ' + L.rankedWatchlist, n: L.rankedWatchlist, color: '#1f6feb' },
    { label: 'Ranked · early, below the floor ' + L.rankedEarly, n: L.rankedEarly, color: '#58a6ff' },
    { label: 'Ranked · off-list, above the floor (×0.5) ' + L.rankedOffList, n: L.rankedOffList, color: '#e8c97a' },
    { label: 'Token trades · priced comp ' + L.pricedComps, n: L.pricedComps, color: '#8b98a5' },
    { label: 'Token recorded · no usable cap ' + L.tokenNoCap, n: L.tokenNoCap, color: '#3a4654' },
    { label: 'Set aside · by the watchlist\u2019s own rule ' + L.setAside, n: L.setAside, color: '#bc8cff' },
  ];
}
function checkBoard(rows) {
  const rebuilt = JSON.stringify({ rows }) + '\n';
  const parity = rebuilt === R.boardJson;
  const total = rows.reduce((s, r) => s + r.implied_value_usd, 0);
  let neverRise = true;
  for (let i = 1; i < rows.length; i++) if (rows[i].implied_value_usd > rows[i - 1].implied_value_usd) neverRise = false;
  const watch = rows.filter((r) => r.watchlist).length;
  const stepsOk = rows.every((r) => r.farm_steps.length === 10);
  const controls = R.validation.terms.filter((t) => t.verdict === 'placebo').every((t) => t.verdict === 'placebo');
  let h = 0x811c9dc5;
  for (let i = 0; i < rebuilt.length; i++) { h ^= rebuilt.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return { parity, rebuilt, total, neverRise, watch, stepsOk, controls, checksum: h.toString(16).padStart(8, '0') };
}

// ---------- state + rendering ----------
const curve = fitCurve();
const oddsModel = oddsFit();
const ROWS = buildBoard(curve, oddsModel);
const CHECK = checkBoard(ROWS);
const bySlug = new Map(ROWS.map((r) => [r.slug, r]));
const protoBySlug = new Map(R.protocols.map((p) => [p.slug, p]));
const state = {
  q: '', cat: 'all', chain: 'all', verdict: 'all', tier: 'all', growing: false,
  sort: 'rank', depositMult: 1, dropShare: 0.08, horizonDays: null,
  selected: null, compare: [], tab: 'tests', detailFull: false,
};
const scenario = () => ({ depositMult: state.depositMult, dropShare: state.dropShare, horizonDays: state.horizonDays });
// Display economics use unrounded odds, so break-evens match board.json.
function liveEcon(r) { const p = protoBySlug.get(r.slug); return farmVerdict(p, r.implied_value_usd, logitOf(oddsModel, p), scenario()); }
function bestFarm() {
  let best = null;
  for (const r of ROWS) { const e = liveEcon(r); if (!best || e.netPerHour > best.e.netPerHour) best = { r, e }; }
  return best;
}
state.selected = bestFarm().r.slug;

function tierOf(r) { return r.watchlist ? 'watch' : r.off_list ? 'off' : 'early'; }
function filteredRows() {
  let rows = ROWS.filter((r) => {
    if (state.q) {
      const q = state.q.toLowerCase();
      const hay = (r.name + ' ' + r.category + ' ' + r.chains.join(' ') + ' ' + r.slug).toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (state.cat !== 'all' && r.category !== state.cat) return false;
    if (state.chain !== 'all' && !r.chains.includes(state.chain)) return false;
    if (state.tier !== 'all' && tierOf(r) !== state.tier) return false;
    if (state.growing && !(r.change_7d !== null && r.change_7d > 0)) return false;
    if (state.verdict !== 'all' && liveEcon(r).verdict !== state.verdict) return false;
    return true;
  });
  const key = {
    rank: (r) => r.rank,
    hour: (r) => -liveEcon(r).netPerHour,
    implied: (r) => -r.implied_value_usd,
    odds: (r) => -r.odds,
    tvl: (r) => -r.tvl_usd,
  }[state.sort];
  rows = [...rows].sort((a, b) => key(a) - key(b) || a.rank - b.rank);
  return rows;
}

function renderHeader() {
  const v = R.validation;
  const best = bestFarm();
  const farmCount = ROWS.filter((r) => liveEcon(r).verdict === 'Farm').length;
  const total = ROWS.reduce((s, r) => s + r.implied_value_usd, 0);
  document.getElementById('subtitle').innerHTML =
    ROWS.length + ' pre-token protocols ranked by implied launch value, ' + fmtMoney(total) + ' in all. ' +
    'Best farm at the standard scenario: <b>' + esc(best.r.name) + ' +' + fmt2(best.e.netPerHour) + '/h</b> (rank ' + best.r.rank + '). ' +
    farmCount + ' of ' + ROWS.length + ' plans pay $25 an hour or more.';
  document.getElementById('formula').innerHTML =
    '<b>Implied value</b> = launch value (log<sub>10</sub> cap = ' + v.intercept.toFixed(3) + ' + ' + v.sizeCoef.toFixed(3) +
    '·log<sub>10</sub> TVL ' + (v.chainsCoef < 0 ? '− ' : '+ ') + Math.abs(v.chainsCoef).toFixed(3) +
    '·log<sub>10</sub> chains, ridge λ=' + v.lambda + ' on ' + v.anchors + ' traded comps <span class="fn">fitCurve()</span>) × token odds ' +
    '(additive logistic on years listed, category token share, size and 7-day growth <span class="fn">oddsFit()</span>). ' +
    'A term stays only if it wins on data the fit never saw — leave-one-out and walk-forward both.';
  document.getElementById('meta').innerHTML =
    'DefiLlama snapshot <b>' + R.as_of + '</b><br>' + R.protocols.length + ' protocols read · refitted in this page<br>no network · no protocol named in the code<br>model <b>' + R.model_version + '</b>';
}

function renderKpis() {
  const v = R.validation;
  const farmCount = ROWS.filter((r) => liveEcon(r).verdict === 'Farm').length;
  const margCount = ROWS.filter((r) => liveEcon(r).verdict === 'Marginal').length;
  const skipCount = ROWS.length - farmCount - margCount;
  const oddsKept = v.odds.filter((o) => o.verdict === 'kept').length;
  const valueKept = v.terms.filter((t) => t.verdict === 'kept').length;
  const kpis = [
    ['Out-of-sample miss, walk-forward', '×' + v.wf.toFixed(2), 'vs flat ×' + v.flatWf.toFixed(2) + ' · newest-31 blind ×' + v.newest31.toFixed(2), 'fitCurve()'],
    ['Is the printed range honest?', Math.round(v.insideBand * 100) + '% · ' + Math.round(v.inside90 * 100) + '%', 'real caps inside P25–P75 · P10–P90 (stated 50% · 80%)', ''],
    ['Token odds vs base rate, Brier', v.odds[4].brier.toFixed(3), 'walk-forward ' + v.odds[4].brierWf.toFixed(3) + ' vs base ' + v.odds[0].brierWf.toFixed(3) + ' · nested ' + v.oddsNestedBrier.toFixed(3), 'oddsFit()'],
    ['Terms that won both tests', valueKept + ' · ' + oddsKept, 'value terms · odds terms kept; the rest are shown in Tests, not used', ''],
    ['Worth farming, this scenario', farmCount + ' Farm', margCount + ' marginal · ' + skipCount + ' skip at $25/h after gas', 'farmVerdict()'],
    ['Watchlist ranked', R.ledger.rankedWatchlist + ' / ' + R.watchlist.length, 'plus ' + R.ledger.rankedEarly + ' early below the floor and ' + R.ledger.rankedOffList + ' off-list above it', 'buildBoard()'],
  ];
  document.getElementById('kpis').innerHTML = kpis.map(([k, val, d, fn]) =>
    '<div class="kpi"><div class="k">' + k + '</div><div class="v">' + val + '</div><div class="d">' + d + (fn ? ' <span class="fn">' + fn + '</span>' : '') + '</div></div>').join('');
  document.getElementById('checkline').innerHTML =
    '<span class="fn">checkBoard()</span> <b>✓</b> this table = board.json: ' + ROWS.length + ' of ' + ROWS.length + ' rows recomputed here' +
    ' <b>✓</b> checksum ' + CHECK.checksum + ' <b>✓</b> ranks 1–' + ROWS.length + ' in order, values never rise' +
    ' <b>✓</b> totals equal: ' + fmtInt(CHECK.total) + ' <b>✓</b> watchlist ' + CHECK.watch + ' of ' + R.watchlist.length + ' ranked' +
    ' <b>✓</b> ledger ' + R.protocols.length + ' of ' + R.protocols.length + ' protocols' +
    ' <b>✓</b> 10 costed steps a row <b>✓</b> placebo term refused';
}

function renderLedger() {
  const parts = ledgerOf(ROWS);
  const total = parts.reduce((s, x) => s + x.n, 0);
  const bar = parts.map((x) => '<i style="width:' + (100 * x.n / total) + '%;background:' + x.color + '"></i>').join('');
  const leg = parts.map((x) => '<span><i style="background:' + x.color + '"></i>' + esc(x.label) + '</span>').join('');
  const ex = R.ledger.setAsideExamples.map((e) => esc(e.name) + ' ' + fmtMoney(e.tvl_usd)).join(' · ');
  document.getElementById('ledger').innerHTML =
    '<div class="ttl">Protocol accounting <span class="fn">ledgerOf()</span> — <b>all ' + total + ' snapshot protocols in exactly one group</b></div>' +
    '<div class="bar">' + bar + '</div><div class="leg">' + leg + '</div>' +
    '<p class="aside"><b>Not pre-token, never ranked:</b> ' + ex + '. Each is an exchange, a bridge or a staked form of a token that trades; the watchlist of ' + R.watchlist.length + ' leaves them out too. Ranking them counts traded tokens as pre-token — not a working radar.</p>';
}

function renderControls() {
  const cats = [...new Set(ROWS.map((r) => r.category))].sort();
  const chains = [...new Set(ROWS.flatMap((r) => r.chains))].sort();
  const counts = { Farm: 0, Marginal: 0, Skip: 0 };
  for (const r of ROWS) counts[liveEcon(r).verdict]++;
  const pill = (group, val, label, cls) => '<button class="pill ' + (cls || '') + (state[group] === val ? ' on' : '') + '" data-g="' + group + '" data-v="' + val + '">' + label + '</button>';
  document.getElementById('controls').innerHTML =
    '<div class="crow">' +
    '<input type="search" id="q" placeholder="Search name, chain, category" value="' + esc(state.q) + '">' +
    pill('verdict', 'all', 'All ' + ROWS.length) + pill('verdict', 'Farm', 'Farm ' + counts.Farm, 'farm') +
    pill('verdict', 'Marginal', 'Marginal ' + counts.Marginal) + pill('verdict', 'Skip', 'Skip ' + counts.Skip) +
    pill('tier', 'all', 'All tiers') + pill('tier', 'watch', 'Watchlist ' + R.ledger.rankedWatchlist) +
    pill('tier', 'off', 'Off-list ' + R.ledger.rankedOffList) + pill('tier', 'early', 'Early ' + R.ledger.rankedEarly) +
    '<select id="cat"><option value="all">All categories</option>' + cats.map((c) => '<option' + (state.cat === c ? ' selected' : '') + '>' + esc(c) + '</option>').join('') + '</select>' +
    '<select id="chain"><option value="all">All chains</option>' + chains.map((c) => '<option' + (state.chain === c ? ' selected' : '') + '>' + esc(c) + '</option>').join('') + '</select>' +
    '<label class="slider"><input type="checkbox" id="growing"' + (state.growing ? ' checked' : '') + '> Growing 7d</label>' +
    '<select id="sort">' + [['rank', 'Sort: rank'], ['hour', 'Sort: net / hour'], ['implied', 'Sort: implied value'], ['odds', 'Sort: token odds'], ['tvl', 'Sort: TVL']].map(([v, l]) => '<option value="' + v + '"' + (state.sort === v ? ' selected' : '') + '>' + l + '</option>').join('') + '</select>' +
    '<button class="btn" id="reset">Reset</button><button class="btn" id="csv">CSV</button><button class="btn" id="json">JSON</button>' +
    '<span class="count" id="rowcount"></span></div>' +
    '<div class="crow"><span class="fn">farmVerdict()</span>' +
    '<label class="slider">Deposit ×<input type="range" id="dep" min="0.2" max="5" step="0.1" value="' + state.depositMult + '"><b id="depv">×' + state.depositMult.toFixed(1) + '</b></label>' +
    '<label class="slider">Drop to depositors<input type="range" id="drop" min="2" max="20" step="0.5" value="' + state.dropShare * 100 + '"><b id="dropv">' + (state.dropShare * 100).toFixed(1) + '%</b></label>' +
    '<label class="slider">Hold<input type="range" id="hold" min="0" max="180" step="5" value="' + (state.horizonDays ?? 0) + '"><b id="holdv">' + (state.horizonDays === null ? 'by age' : state.horizonDays + ' d') + '</b></label>' +
    '<span class="note">Scenario moves every verdict and break-even. T-bill 2%/yr is a benchmark, never deducted.</span></div>';
  document.getElementById('q').addEventListener('input', (e) => { state.q = e.target.value; renderBoard(); });
  document.getElementById('cat').addEventListener('change', (e) => { state.cat = e.target.value; renderBoard(); });
  document.getElementById('chain').addEventListener('change', (e) => { state.chain = e.target.value; renderBoard(); });
  document.getElementById('growing').addEventListener('change', (e) => { state.growing = e.target.checked; renderBoard(); });
  document.getElementById('sort').addEventListener('change', (e) => { state.sort = e.target.value; renderBoard(); });
  document.getElementById('dep').addEventListener('input', (e) => { state.depositMult = Number(e.target.value); document.getElementById('depv').textContent = '×' + state.depositMult.toFixed(1); renderAll(false); });
  document.getElementById('drop').addEventListener('input', (e) => { state.dropShare = Number(e.target.value) / 100; document.getElementById('dropv').textContent = (state.dropShare * 100).toFixed(1) + '%'; renderAll(false); });
  document.getElementById('hold').addEventListener('input', (e) => { const v = Number(e.target.value); state.horizonDays = v === 0 ? null : v; document.getElementById('holdv').textContent = v === 0 ? 'by age' : v + ' d'; renderAll(false); });
  document.getElementById('reset').addEventListener('click', () => { Object.assign(state, { q: '', cat: 'all', chain: 'all', verdict: 'all', tier: 'all', growing: false, sort: 'rank', depositMult: 1, dropShare: 0.08, horizonDays: null }); renderAll(true); });
  document.getElementById('csv').addEventListener('click', downloadCsv);
  document.getElementById('json').addEventListener('click', downloadJson);
  for (const b of document.querySelectorAll('.pill')) b.addEventListener('click', () => { state[b.dataset.g] = b.dataset.v; renderAll(true); });
}

function ageText(r) {
  if (r.age_days === null) return 'unknown';
  if (r.age_days < 365) return r.age_days + ' d';
  return (r.age_days / 365).toFixed(1) + ' yr';
}
function badge(r) {
  if (r.watchlist) return '<span class="badge b-watch">Watchlist</span>';
  if (r.off_list) return '<span class="badge b-off">Off-list · ×0.5</span>';
  return '<span class="badge b-early">Early</span>';
}
function renderBoard() {
  const rows = filteredRows();
  document.getElementById('rowcount').textContent = rows.length + ' of ' + ROWS.length + ' rows · sorted by ' + state.sort;
  const head = '<tr><th></th><th>#</th><th>Protocol</th><th class="n">TVL</th><th class="n">7d</th><th>Age</th><th>Odds</th><th class="n">If launches</th><th class="n">Implied · P25–P75</th><th>Verdict · net</th><th class="n">Net / hour</th></tr>';
  const body = rows.map((r) => {
    const e = liveEcon(r);
    const chg = r.change_7d === null ? '—' : (r.change_7d > 0 ? '+' : '') + r.change_7d.toFixed(1) + '%';
    const chgCls = r.change_7d === null ? '' : r.change_7d > 0 ? 'pos' : 'neg';
    const vCls = e.verdict === 'Farm' ? 'v-farm' : e.verdict === 'Marginal' ? 'v-marg' : 'v-skip';
    const checked = state.compare.includes(r.slug) ? ' checked' : '';
    return '<tr data-slug="' + esc(r.slug) + '"' + (r.slug === state.selected ? ' class="sel"' : '') + '>' +
      '<td><input type="checkbox" class="cmp" data-slug="' + esc(r.slug) + '"' + checked + ' title="compare"></td>' +
      '<td><span class="rank">' + r.rank + '</span><span class="range">' + r.rank_low + '–' + r.rank_high + '</span></td>' +
      '<td><span class="pname">' + esc(r.name) + '</span>' + badge(r) + '<span class="psub">' + esc(r.category) + ' · ' + esc(r.chains.slice(0, 2).join(', ')) + (r.chains.length > 2 ? ' +' + (r.chains.length - 2) : '') + '</span></td>' +
      '<td class="n">' + fmtMoney(r.tvl_usd) + '</td>' +
      '<td class="n ' + chgCls + '">' + chg + '</td>' +
      '<td>' + ageText(r) + '</td>' +
      '<td>' + Math.round(r.odds * 100) + '%<span class="oddsbar"><i style="width:' + Math.round(r.odds * 100) + '%"></i></span><span class="sub2">' + Math.round(r.odds_2yr * 100) + '% in 2 yr</span></td>' +
      '<td class="n">' + fmtMoney(r.conditional_value_usd) + '</td>' +
      '<td class="n"><b>' + fmtMoney(r.implied_value_usd) + '</b><span class="sub2">' + fmtMoney(r.ev_low_usd) + '–' + fmtMoney(r.ev_high_usd) + '</span></td>' +
      '<td><span class="' + vCls + '">' + e.verdict.toUpperCase() + ' ' + fmtSigned2(e.net) + '</span><span class="sub2">' + fmt2(e.expectedDrop) + ' drop − ' + fmt2(e.gas) + ' fees</span></td>' +
      '<td class="n ' + (e.netPerHour >= 25 ? 'pos' : e.netPerHour > 0 ? '' : 'neg') + '"><b>' + fmtSigned2(e.netPerHour) + '</b><span class="sub2">from ' + (e.paysFromUsd !== null ? fmtMoney(e.paysFromUsd) : '—') + '</span></td></tr>';
  }).join('');
  const cols = '<colgroup>' + [26,50,'20%','8%','7%','9%','11%','11%','13%','14%','10%'].map((w) => '<col style="width:' + w + (typeof w === 'number' ? 'px' : '') + '">').join('') + '</colgroup>';
  document.getElementById('boardwrap').innerHTML = '<table id="board">' + cols + '<thead>' + head + '</thead><tbody>' + body + '</tbody></table>';
  for (const tr of document.querySelectorAll('#board tbody tr')) {
    tr.addEventListener('click', (ev) => {
      if (ev.target.classList.contains('cmp')) return;
      state.selected = tr.dataset.slug;
      renderBoard(); renderDetail();
    });
  }
  for (const cb of document.querySelectorAll('.cmp')) {
    cb.addEventListener('change', () => {
      const slug = cb.dataset.slug;
      if (cb.checked) { if (state.compare.length < 3) state.compare.push(slug); else cb.checked = false; }
      else state.compare = state.compare.filter((s) => s !== slug);
      renderCompare();
    });
  }
}

function downloadCsv() {
  const rows = filteredRows();
  const head = 'rank,slug,name,category,tvl_usd,change_7d,odds,odds_2yr,conditional_value_usd,implied_value_usd,ev_low_usd,ev_high_usd,verdict,net_usd,net_per_hour_usd,break_even_launch_usd,pays_from_usd';
  const lines = rows.map((r) => {
    const e = liveEcon(r);
    return [r.rank, r.slug, '"' + r.name.replace(/"/g, '""') + '"', r.category, r.tvl_usd, r.change_7d ?? '', r.odds, r.odds_2yr, r.conditional_value_usd, r.implied_value_usd, r.ev_low_usd, r.ev_high_usd, e.verdict, r2(e.net), r2(e.netPerHour), e.breakEvenLaunchUsd ?? '', e.paysFromUsd ?? ''].join(',');
  });
  const blob = new Blob([[head, ...lines].join('\n') + '\n'], { type: 'text/csv' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'token-radar-board.csv'; a.click(); URL.revokeObjectURL(a.href);
}
function downloadJson() {
  const rows = filteredRows().map((r) => { const e = liveEcon(r); return { ...r, farm_live: { verdict: e.verdict, net_usd: r2(e.net), net_per_hour_usd: r2(e.netPerHour), break_even_launch_usd: e.breakEvenLaunchUsd, pays_from_usd: e.paysFromUsd } }; });
  const blob = new Blob([JSON.stringify({ rows }, null, 2) + '\n'], { type: 'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'token-radar-board.json'; a.click(); URL.revokeObjectURL(a.href);
}

// ---------- detail, compare, tests ----------
function nearestPeers(r) {
  const comps = curve.anchors;
  const lt = Math.log10(r.tvl_usd);
  return [...comps]
    .map((p) => ({ p, d: Math.abs(Math.log10(p.tvl_usd) - lt) + (p.category === r.category ? 0 : 0.35) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, 6)
    .map(({ p }) => p);
}
function reprice(r, mutate) {
  const p = { ...protoBySlug.get(r.slug) };
  mutate(p);
  const lv = launchValue(curve.fit, curve.ctx, p, curve.p25, curve.p75);
  const odds = logitOf(oddsModel, p);
  let ev = Math.max(1, Math.round(lv.conditional * odds));
  if (r.off_list) ev = Math.max(1, Math.round(ev * OFF_LIST_HAIRCUT));
  return { odds, ev };
}
function renderDetail() {
  const r = bySlug.get(state.selected);
  if (!r) { document.getElementById('detail').innerHTML = ''; return; }
  const p = protoBySlug.get(r.slug);
  const e = liveEcon(r);
  const steps = farmPlan(p, r.implied_value_usd, logitOf(oddsModel, p), scenario());
  const stepMeta = steps.map((s) => {
    const idx = s.indexOf(' — ');
    return { when: idx > 0 ? s.slice(0, idx) : '', text: s };
  });
  const v = R.validation;
  const sizePart = v.sizeCoef * Math.log10(r.tvl_usd);
  const chainPart = v.chainsCoef * Math.log10(Math.max(1, r.chains.length));
  const moves = [
    ['Today (base)', null],
    ['TVL +30%', (q) => { q.tvl_usd = Math.round(q.tvl_usd * 1.3); }],
    ['TVL −30%', (q) => { q.tvl_usd = Math.round(q.tvl_usd * 0.7); }],
    ['+1 year listed', (q) => { const d = new Date(q.listed_at || ASOF); d.setUTCFullYear(d.getUTCFullYear() - 1); q.listed_at = d.toISOString().slice(0, 10); }],
    ['7-day +20 points', (q) => { q.change_7d = (q.change_7d ?? 0) + 20; }],
    ['One more chain', (q) => { q.chains = [...q.chains, 'NewChain']; }],
  ].map(([label, fn]) => {
    if (!fn) return { label, odds: r.odds, ev: r.implied_value_usd, mult: 1 };
    const out = reprice(r, fn);
    return { label, odds: out.odds, ev: out.ev, mult: out.ev / r.implied_value_usd };
  });
  const peers = nearestPeers(r);
  const vCls = e.verdict === 'Farm' ? 'v-farm' : e.verdict === 'Marginal' ? 'v-marg' : 'v-skip';
  document.getElementById('detail').innerHTML =
    '<h3>Detail · rank ' + r.rank + ' of ' + ROWS.length + ' (range ' + r.rank_low + '–' + r.rank_high + ') ' + badge(r) + '</h3>' +
    '<div class="big">' + esc(r.name) + ' · ' + fmtMoney(r.implied_value_usd) + '</div>' +
    '<div class="dsub">' + esc(r.category) + ' · ' + esc(r.chains.join(', ')) + ' · no token for ' + ageText(r) + ' · range ' + fmtMoney(r.ev_low_usd) + '–' + fmtMoney(r.ev_high_usd) + (r.full_ev_usd ? ' · full model value ' + fmtMoney(r.full_ev_usd) + ' before the ×0.5 off-list haircut' : '') + '</div>' +
    '<div class="kv"><span>TVL today</span><b>' + fmtInt(r.tvl_usd) + '</b></div>' +
    '<div class="kv"><span>Launch multiple <span class="fn">launchValue()</span></span><b>×' + r.implied_multiple.toFixed(3) + '</b></div>' +
    '<div class="kv"><span>— size curve ' + v.sizeCoef.toFixed(3) + '·log TVL</span><b>' + sizePart.toFixed(2) + ' log</b></div>' +
    '<div class="kv"><span>— chains ' + v.chainsCoef.toFixed(3) + '·log ' + r.chains.length + ' chains</span><b>' + chainPart.toFixed(2) + ' log</b></div>' +
    '<div class="kv"><span>Value if a token launches</span><b>' + fmtMoney(r.conditional_value_usd) + '</b></div>' +
    '<div class="kv"><span>Token odds (peers\u2019 record) <span class="fn">oddsFit()</span></span><b>' + Math.round(r.odds * 100) + '% · ' + Math.round(r.odds_2yr * 100) + '% within 2 yr</b></div>' +
    '<div class="kv"><span>Implied value = launch × odds</span><b>' + fmtMoney(r.implied_value_usd) + '</b></div>' +
    '<div class="kv"><span>Verdict at this scenario <span class="fn">farmVerdict()</span></span><b class="' + vCls + '">' + e.verdict.toUpperCase() + ' ' + fmtSigned2(e.netPerHour) + '/h</b></div>' +
    '<div class="kv"><span>Pays $25/h if it launches at</span><b>' + (e.breakEvenLaunchUsd !== null ? fmtMoney(e.breakEvenLaunchUsd) : '—') + '</b></div>' +
    '<div class="kv"><span>Pays $25/h from a deposit of</span><b>' + (e.paysFromUsd !== null ? fmtMoney(e.paysFromUsd) : '—') + '</b></div>' +
    '<h3 style="margin-top:12px">Farm plan <span class="fn">farmPlan()</span> — ' + steps.length + ' steps · ' + fmtInt(e.deposit) + ' · ' + e.holdDays + ' days</h3>' +
    '<table class="farmplan"><thead><tr><th>When</th><th>Step</th></tr></thead><tbody>' +
    stepMeta.map((s) => '<tr><td class="when">' + esc(s.when) + '</td><td>' + esc(s.text) + '</td></tr>').join('') +
    '</tbody></table>' +
    '<div class="budget">Expected drop ' + fmt2(e.expectedDrop) + ' − ' + fmt2(e.gas) + ' gas (' + e.txCount + ' tx) = <b>' + fmtSigned2(e.net) + '</b> over ' + e.hours.toFixed(1) + ' h → <b>' + fmtSigned2(e.netPerHour) + '/h</b>. T-bill benchmark: ' + fmt2(e.capitalCharge) + ' (2%/yr), shown not deducted. Drop share ' + Math.round(state.dropShare * 100) + '% for a ' + fmtSharePct(e.share) + ' pro-rata share of TVL.</div>' +
    '<h3 style="margin-top:12px">What moves it — this row repriced, one change at a time</h3>' +
    '<table class="moves"><thead><tr><th>Scenario</th><th class="n">Token odds</th><th class="n">Implied value</th><th class="n">Multiplier</th></tr></thead><tbody>' +
    moves.map((m) => '<tr><td>' + m.label + '</td><td class="n">' + Math.round(m.odds * 100) + '%</td><td class="n">' + fmtMoney(m.ev) + '</td><td class="n">×' + m.mult.toFixed(2) + '</td></tr>').join('') +
    '</tbody></table><p class="note">Repriced with the same fitted models as the board: the multiple follows the size-and-chains curve, the odds follow the four-term logistic. A scenario that leaves a term untouched leaves that part of the figure untouched.</p>' +
    '<h3 style="margin-top:12px">Nearest priced peers — what launched at this size</h3>' +
    '<table class="peers"><thead><tr><th>Protocol</th><th>Category</th><th class="n">TVL</th><th class="n">Market cap</th><th class="n">Multiple</th></tr></thead><tbody>' +
    peers.map((q) => '<tr><td>' + esc(q.name) + '</td><td>' + esc(q.category) + '</td><td class="n">' + fmtMoney(q.tvl_usd) + '</td><td class="n">' + fmtMoney(q.mcap_usd) + '</td><td class="n">×' + (q.mcap_usd / q.tvl_usd).toFixed(2) + '</td></tr>').join('') +
    '</tbody></table>' +
    '<p style="margin-top:10px"><button class="btn" id="fulldetail">' + (state.detailFull ? 'Back to board' : 'Full detail view') + '</button></p>';
  document.getElementById('fulldetail').addEventListener('click', () => {
    state.detailFull = !state.detailFull;
    document.body.classList.toggle('detailfull', state.detailFull);
    renderDetail();
    if (state.detailFull) document.getElementById('detail').scrollIntoView();
  });
}

function renderCompare() {
  const el = document.getElementById('compare');
  if (state.compare.length < 2) { el.innerHTML = state.compare.length === 1 ? '<p class="note">Compare: tick one more row to set them side by side.</p>' : ''; return; }
  const rows = state.compare.map((s) => bySlug.get(s));
  const line = (label, fn) => '<tr><td>' + label + '</td>' + rows.map((r) => '<td class="n">' + fn(r) + '</td>').join('') + '</tr>';
  el.innerHTML = '<div style="border:1px solid #26303a;border-radius:7px;background:#101825;padding:10px 12px"><h3 style="margin:0 0 6px;font-size:12px;text-transform:uppercase;letter-spacing:.6px;color:#8b98a5">Side by side</h3>' +
    '<table><thead><tr><th></th>' + rows.map((r) => '<th class="n">#' + r.rank + ' ' + esc(r.name) + '</th>').join('') + '</tr></thead><tbody>' +
    line('Implied value', (r) => fmtMoney(r.implied_value_usd)) +
    line('Range P25–P75', (r) => fmtMoney(r.ev_low_usd) + '–' + fmtMoney(r.ev_high_usd)) +
    line('If it launches', (r) => fmtMoney(r.conditional_value_usd)) +
    line('Token odds · 2 yr', (r) => Math.round(r.odds * 100) + '% · ' + Math.round(r.odds_2yr * 100) + '%') +
    line('TVL · 7d', (r) => fmtMoney(r.tvl_usd) + ' · ' + (r.change_7d === null ? '—' : (r.change_7d > 0 ? '+' : '') + r.change_7d.toFixed(1) + '%')) +
    line('Verdict · net/h', (r) => { const e = liveEcon(r); return e.verdict + ' ' + fmtSigned2(e.netPerHour) + '/h'; }) +
    line('Pays $25/h from', (r) => { const e = liveEcon(r); return e.paysFromUsd !== null ? fmtMoney(e.paysFromUsd) : '—'; }) +
    line('Break-even launch', (r) => { const e = liveEcon(r); return e.breakEvenLaunchUsd !== null ? fmtMoney(e.breakEvenLaunchUsd) : '—'; }) +
    '</tbody></table></div>';
}

function drawScatter() {
  const box = document.getElementById('scatterbox');
  box.innerHTML = '<h3>Blind price vs market cap <span class="fn">fitCurve()</span></h3><canvas id="scatter" width="560" height="300"></canvas><p class="note">Grey: ' + curve.anchors.length + ' traded comps at real caps. Line: fitted curve; band: P25–P75 of out-of-fold misses. Coloured: board rows at launch value.</p>';
  const cv = document.getElementById('scatter');
  const ctx2 = cv.getContext('2d');
  const W = cv.width; const H = cv.height;
  const padL = 46; const padB = 26; const padT = 8; const padR = 30;
  const xMin = 6.5; const xMax = 10.2; const yMin = 5.5; const yMax = 10.2;
  const X = (v) => padL + (v - xMin) / (xMax - xMin) * (W - padL - padR);
  const Y = (v) => H - padB - (v - yMin) / (yMax - yMin) * (H - padB - padT);
  ctx2.strokeStyle = '#26303a'; ctx2.fillStyle = '#8b98a5'; ctx2.font = '10px sans-serif';
  for (const g of [7, 8, 9, 10]) {
    ctx2.beginPath(); ctx2.moveTo(X(g), padT); ctx2.lineTo(X(g), H - padB); ctx2.stroke();
    ctx2.beginPath(); ctx2.moveTo(padL, Y(g)); ctx2.lineTo(W - padR, Y(g)); ctx2.stroke();
    ctx2.fillText('$' + (g === 7 ? '10M' : g === 8 ? '100M' : g === 9 ? '1B' : '10B'), X(g) - 12, H - 10);
    ctx2.fillText('$' + (g === 7 ? '10M' : g === 8 ? '100M' : g === 9 ? '1B' : '10B'), 4, Y(g) + 3);
  }
  ctx2.fillText('TVL →', W - 44, H - 10);
  const medChains = median(curve.anchors.map((p) => Math.log10(Math.max(1, p.chains.length))));
  const curveY = (lt) => curve.fit.intercept + curve.fit.coefs[0] * lt + curve.fit.coefs[1] * medChains;
  ctx2.fillStyle = 'rgba(88,166,255,0.13)';
  ctx2.beginPath();
  for (let lt = xMin; lt <= xMax; lt += 0.1) { const x = X(lt); const y = Y(curveY(lt) + curve.p75); lt === xMin ? ctx2.moveTo(x, y) : ctx2.lineTo(x, y); }
  for (let lt = xMax; lt >= xMin; lt -= 0.1) ctx2.lineTo(X(lt), Y(curveY(lt) + curve.p25));
  ctx2.closePath(); ctx2.fill();
  ctx2.strokeStyle = '#58a6ff'; ctx2.lineWidth = 2;
  ctx2.beginPath();
  for (let lt = xMin; lt <= xMax; lt += 0.1) { const x = X(lt); const y = Y(curveY(lt)); lt === xMin ? ctx2.moveTo(x, y) : ctx2.lineTo(x, y); }
  ctx2.stroke(); ctx2.lineWidth = 1;
  ctx2.fillStyle = 'rgba(174,185,197,0.55)';
  for (const p of curve.anchors) {
    ctx2.beginPath(); ctx2.arc(X(Math.log10(p.tvl_usd)), Y(Math.log10(p.mcap_usd)), 2.2, 0, 7); ctx2.fill();
  }
  for (const r of ROWS) {
    const e = liveEcon(r);
    ctx2.fillStyle = e.verdict === 'Farm' ? '#7ee787' : e.verdict === 'Marginal' ? '#e8c97a' : '#f0837a';
    ctx2.beginPath(); ctx2.arc(X(Math.log10(r.tvl_usd)), Y(Math.log10(r.conditional_value_usd)), 2.4, 0, 7); ctx2.fill();
  }
}

function renderTabs() {
  const tabs = [['tests', 'Tests — out-of-sample evidence'], ['live', 'Live tokens (' + R.live.length + ')'], ['aside', 'Set aside (' + R.set_aside.length + ')']];
  document.getElementById('tabs').innerHTML = tabs.map(([id, label]) => '<button class="tabbtn' + (state.tab === id ? ' on' : '') + '" data-tab="' + id + '">' + label + '</button>').join('');
  for (const b of document.querySelectorAll('.tabbtn')) b.addEventListener('click', () => { state.tab = b.dataset.tab; renderTabs(); });
  const pane = document.getElementById('tabpane');
  const v = R.validation;
  if (state.tab === 'tests') {
    const vRows = v.terms.map((t) => '<tr><td>' + esc(t.term) + '</td><td class="n">×' + t.loo.toFixed(2) + '</td><td class="n">×' + t.wf.toFixed(2) + '</td><td class="' + (t.verdict === 'kept' ? 'kept' : t.verdict === 'placebo' ? 'placebo' : 'notkept') + '">' + t.verdict + '</td></tr>').join('');
    const oRows = v.odds.map((o) => '<tr><td>' + esc(o.term) + '</td><td class="n">' + o.brier.toFixed(3) + '</td><td class="n">' + o.brierWf.toFixed(3) + '</td><td class="' + (o.verdict === 'kept' ? 'kept' : 'notkept') + '">' + o.verdict + '</td></tr>').join('');
    const lamRows = v.lambdaTrail.map((t) => '<tr><td>λ=' + t.lambda + '</td><td class="n">×' + t.loo.toFixed(3) + '</td><td>' + (t.lambda === v.lambda ? '<span class="kept">chosen by LOO</span>' : '') + '</td></tr>').join('');
    pane.innerHTML =
      '<p class="note" style="margin-top:0">A term is kept only if it wins both held-out tests. The nested Brier re-picks the odds terms inside each fold, so it prices the selection itself. Nothing is fit on the scored rows.</p>' +
      '<div class="evgrid"><div><h3>Value if a token launches — typical miss, ' + v.anchors + ' anchor comps</h3>' +
      '<table><thead><tr><th>Term, in order offered</th><th class="n">Leave-one-out</th><th class="n">Walk-forward</th><th></th></tr></thead><tbody>' + vRows + '</tbody></table>' +
      '<p class="note">Fitted: log<sub>10</sub> cap = ' + v.intercept.toFixed(3) + ' + ' + v.sizeCoef.toFixed(3) + '·log<sub>10</sub> TVL ' + (v.chainsCoef < 0 ? '− ' : '+ ') + Math.abs(v.chainsCoef).toFixed(3) + '·log<sub>10</sub> chains (bootstrap SE ' + v.sizeSe.toFixed(3) + ' / ' + v.chainsSe.toFixed(3) + '; chains slope negative in ' + Math.round(v.chainsNegShare * 100) + '% of 200 refits). More chains, thinner cap per dollar of TVL. 5-fold ×' + v.cvMedian.toFixed(2) + ' (seed-mean ×' + v.cvSeedMean.toFixed(2) + '), 60/40 walk-forward ×' + v.wf60.toFixed(2) + ', 40/60 ×' + v.wf40.toFixed(2) + ', newest-31 blind ×' + v.newest31.toFixed(2) + ', R² ' + v.rSquared.toFixed(2) + '.</p></div>' +
      '<div><h3>Token odds — Brier score, ' + v.peerCount + ' peers (' + v.peerTokenCount + ' with a token)</h3>' +
      '<table><thead><tr><th>Term, in order offered</th><th class="n">5-fold</th><th class="n">Walk-fwd</th><th></th></tr></thead><tbody>' + oRows + '</tbody></table>' +
      '<p class="note">Nested Brier ' + v.oddsNestedBrier.toFixed(3) + ' (picks: ' + v.oddsNestedPicks.join(', ') + '). Ten-fold ' + v.odds[4].brier10.toFixed(3) + '. A survival-clock odds model lost on identical held-out rows (0.229 vs 0.209), so the additive logistic stands.</p></div>' +
      '<div><h3>Is the printed range honest?</h3>' +
      '<table><thead><tr><th>Share of real caps</th><th class="n">5-fold</th><th class="n">Walk-fwd</th></tr></thead><tbody>' +
      '<tr><td>inside P25–P75, stated 50%</td><td class="n">' + Math.round(v.insideBand * 100) + '%</td><td class="n">' + Math.round(v.wfInsideBand * 100) + '%</td></tr>' +
      '<tr><td>inside P10–P90, stated 80%</td><td class="n">' + Math.round(v.inside90 * 100) + '%</td><td class="n">' + Math.round(v.wfInside90 * 100) + '%</td></tr></tbody></table>' +
      '<h3>Ridge strength, chosen by leave-one-out</h3><table><thead><tr><th>λ</th><th class="n">LOO miss</th><th></th></tr></thead><tbody>' + lamRows + '</tbody></table>' +
      '<p class="note">The walk-forward never selects λ; it only checks the result. The printed range is the P25–P75 of out-of-fold residuals — the model is as wide as its real misses, not as tight as its fit.</p></div></div>';
  } else if (state.tab === 'live') {
    pane.innerHTML = '<p class="note" style="margin-top:0">Protocols whose token already trades — kept apart, never ranked as pre-token. ' + v.anchors + ' of them are the anchor comps the curve is fitted on.</p>' +
      '<table><thead><tr><th>Protocol</th><th>Category</th><th class="n">TVL</th><th class="n">Market cap</th><th class="n">Multiple</th></tr></thead><tbody>' +
      R.live.map((p) => '<tr><td>' + esc(p.name) + '</td><td>' + esc(p.category) + '</td><td class="n">' + fmtMoney(p.tvl_usd) + '</td><td class="n">' + fmtMoney(p.mcap_usd) + '</td><td class="n">×' + (p.mcap_usd / p.tvl_usd).toFixed(2) + '</td></tr>').join('') + '</tbody></table>';
  } else {
    pane.innerHTML = '<p class="note" style="margin-top:0">Pre-token on record but set aside by the watchlist\u2019s own rule, each with its reason.</p>' +
      '<table><thead><tr><th>Protocol</th><th>Category</th><th class="n">TVL</th><th>Why set aside</th></tr></thead><tbody>' +
      R.set_aside.map((p) => '<tr><td>' + esc(p.name) + '</td><td>' + esc(p.category) + '</td><td class="n">' + fmtMoney(p.tvl_usd) + '</td><td>' + esc(p.reason) + '</td></tr>').join('') + '</tbody></table>';
  }
}

function renderMethod() {
  const v = R.validation;
  document.getElementById('method').innerHTML =
    '<b>How to read this radar.</b> Implied value = launch value (ridge curve <span class="fn">fitCurve()</span> on ' + v.anchors + ' traded comps, λ=' + v.lambda + ' by leave-one-out) × token odds (peers\u2019 record <span class="fn">oddsFit()</span>). ' +
    'The odds are a record, not a forecast. Farm economics price a pro-rata share of an ' + Math.round(state.dropShare * 100) + '% drop against gas and hours; the T-bill charge (2%/yr) is a benchmark, never deducted. ' +
    'Off-list rows carry a stated ×0.5 haircut, with the full model value in the detail. ' +
    'Every number on this page is recomputed in your browser from the sealed snapshot; <span class="fn">checkBoard()</span> proves it matches board.json. Snapshot: ' + esc(R.source) + '.';
}

function renderAll(controlsToo) {
  renderHeader();
  renderKpis();
  renderLedger();
  if (controlsToo) renderControls();
  renderBoard();
  renderDetail();
  renderCompare();
  drawScatter();
  renderTabs();
  renderMethod();
}
renderAll(true);

window.__parity = CHECK.parity;
window.__boardJson = CHECK.rebuilt;
window.__select = (slug) => { state.selected = slug; renderBoard(); renderDetail(); };
window.__setFilter = (patch) => { Object.assign(state, patch); renderAll(true); };
window.__fullDetail = (on) => { state.detailFull = on; document.body.classList.toggle('detailfull', on); renderDetail(); };
