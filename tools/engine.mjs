// sharpe-climb's engine: one pure module the public backtester (tools/backtest.mjs) and the desk's stage two
// (tools/verify.mjs) share, so a contributor's in-sample numbers and the check's are computed by the same lines. No
// I/O, no clock, no randomness, no dependency: the same bars and the same books give the same figures, bit for bit, on
// every host running the same node. DESIGN.md is the contract in words; this header is the arithmetic.
//
// Copied, never imported (the repository stands alone), from make.fun's bars replay and its metrics:
//   - the market model of sim/bars/engine.ts:37-63 (orders decided on bar k resolve at the open of bar k + 1; fills
//     trade at the bar's open against a constant-product pool as deep as its open depth, a SOL-quoted asset's two hops
//     in series; a fee and a modelled slippage in bps on top);
//   - the impact factor of sim/bars/engine.ts:397-490 (a trade worth a on a pool no fill has touched meets the factor
//     1 + a x (1/D1 + 1/D2), so its cost over the reference price is a x (1/D1 + 1/D2));
//   - the per-period returns and the Sharpe ratio of sim/metrics.ts:112-139 (consecutive marks; the mean over the
//     sample standard deviation, n - 1, none with fewer than two returns or no variance).
//
// THE MARKETS. A check is judged on K synthetic paths the house generates (DESIGN.md "The markets"; the generator is
// the house's and is not in this repository). Each path is a market: every symbol's bar per hour, W warm-up hours then
// N scored ones, H = W + N. A bar is {t, o, h, l, c, oDepth, cDepth, filled}: t its close in ms, o h l c integers at
// the symbol's price_scale (USDC per whole unit), the depths per hop in USDC raw units (10^6 a USDC), `filled` a
// carried hour that repeats the previous close. The public samples in data/samples/ hold the same bars
// (marketOfSample reads one).
//
// THE CONTRACT (readTargets). After each hour k (warm-up and scored alike) the strategy answers target weights: a plain
// object of symbol to number, each in [-1, 1], on the 1e-6 grid, the gross (sum of |w|) at most 1, a missing symbol 0.
// They are kept as whole micro-weights (w x 10^6), so the gross test is exact. A strategy starts fresh on every path.
//
// THE BOOK (simulate). Scored hour j is the bar at index W + j. Its book b_j is the answer after hour W + j - 1 (the
// warm-up's last answer for j = 0): booksOf takes those N answers out of the H a run gives. The book is flat before
// the scored hours, b_{-1} = 0;
//   - traded weight  tau_j = sum_i |b_j,i - b_{j-1},i|;
//   - cost per unit of traded weight of symbol i at that open
//         kappa_j,i = m x ((fee_bps_i + SLIPPAGE_BPS) / 10^4 + A x sum_h 1/o_depth_h)
//     with A the fixed $10,000 reference trade (10^10 USDC raw units), fee_bps_i the venue's (VENUE_FEE_BPS: 25 bps on
//     a Raydium Standard AMM v4 pool; else DEFAULT_FEE_BPS) and m the cost multiplier (1, or 2 for the 2x replay);
//   - net return of hour j  r_j = sum_i b_j,i x (p_next,i / o_W+j,i - 1) - sum_i |b_j,i - b_{j-1},i| x kappa_j,i,
//     p_next the next bar's open (the next fill), and for the last scored hour its own close.
// r is linear in the books: scaling every answer scales every return, and the Sharpe ratio, the paired test's
// statistic and its standard error do not move. Trading less of a position costs proportionally less, never less per
// unit, so shrinking a book buys no Sharpe.
//
// THE FIGURES. Over the K x N scored hours of all paths, concatenated: Sharpe = mean(r) / sd(r) x sqrt(8760) (sd with
// n - 1); mean gross exposure = mean_j sum_i |b_j,i|; invested share = the fraction of hours with a gross above 0;
// turnover = mean_j tau_j.
//
// THE PAIRED TEST (pairedTest; Ledoit & Wolf, "Robust performance hypothesis testing with the Sharpe ratio", Journal
// of Empirical Finance 15 (2008) 850-859, section 3.1, with path-cluster covariance in place of their kernel). On the
// candidate's (a) and head's (b) hourly net returns over the same paths, n = K x N hours in all:
//   - delta = S_a - S_b, both over the concatenated hours, annualised as above;
//   - the hourly difference is f(v) = mu_a / sqrt(g_a - mu_a^2) - mu_b / sqrt(g_b - mu_b^2), v = (mu_a, mu_b, g_a, g_b)
//     the means of a, b, a^2, b^2 over all n hours; its gradient
//         (g_a / s_a^3, -g_b / s_b^3, -mu_a / (2 s_a^3), mu_b / (2 s_b^3)),  s^2 = g - mu^2;
//   - y_t = (a_t - mu_a, b_t - mu_b, a_t^2 - g_a, b_t^2 - g_b), and Psi its long-run covariance taken by path
//     clusters (CR1): u_p = sum of y_t over path p's hours, Psi = K / (K - 1) x (1/n) sum_p u_p u_p'. Paths are
//     independent (each its own seed, parameters and a fresh strategy), and the hours inside one are not: each path's
//     own parameters put a path-level effect into its hourly differences, which a short-lag kernel cannot see;
//   - SE = sqrt(grad' Psi grad / n) x sqrt(8760);
//   - margin c = max(MARGIN_FLOOR, MARGIN_SHARE x max(S_b, 0)): a losing head asks the floor alone;  t = (delta - c)/SE;
//   - accept when t >= the one-sided Student-t critical value at ALPHA with K - 1 degrees of freedom (3.77 at K = 256);
//     the check passes its own as an option, the calibration's 4.25 (verify.mjs CALIBRATED_CRITICAL);
//     against a far head (|S_b| > FAR_HEAD_SHARPE) at least FAR_CRITICAL. A standard error of 0 (identical arms) or
//     a flat arm decides nothing: no t, no accept.
// The test reads each path through six sums alone (pathSums: N_p, sum a, sum b, sum a^2, sum b^2, sum ab), so the
// calibration can resample whole checks out of a pool of paths with the same arithmetic (pairedTestOfSums).
//
// THE PEEK SIGNATURE (peekSignature): d_j = b_cand,j - b_head,j, the difference book held in scored hour j, and
// f^h_j,i = P_i / o_j,i - 1 symbol i's move from that hour's fill open over h hours (P the open h bars later, or the
// path's last close when that is exactly the end; hours past the end are left out). Over horizon h,
//     IC_h = sum (d - dbar)(f^h - fbar) / sqrt(sum (d - dbar)^2 x sum (f^h - fbar)^2),
// each (path, symbol)'s d and f taken about their own means, the sums pooled over every path and symbol: the
// within-symbol correlation, so a constant tilt into a symbol that rose all path weighs nothing. ic_hour = IC_1, the
// book against the hour it earns: a causal change cannot see that move, so its IC is the size of real skill; a book
// that reads its next hour carries it in d, and its IC_1 against the seed head is about 0.26 (CALIBRATION.md: 0.252
// at the lowest resampled check), the same however little of the book peeks, since IC does not change with d's scale.
// Also, for the record and never a bar, ic_day = IC_24 and the hit rate (the share of hours whose difference earned
// more than 0 at gross, of those not 0). Each is null when the arms hold the same book every hour.
//
// THE BAR (judgePaths): the floors (the candidate's mean gross exposure >= 0.5 and invested on >= 50% of the scored
// hours), the test, then the costs (the point delta still above 0 at 2x costs; a candidate trading more than 1.5x the
// head's turnover passes the whole test again at 2x costs). It measures the peek signature too; the check's tripwire
// on it is tools/verify.mjs's (DESIGN.md "The tripwire").

export const SAMPLE_SCHEMA = 'sharpe-climb/sample/v1';
export const HOUR_MS = 3_600_000;
export const HOURS_PER_YEAR = 8760;
export const ANNUALISE = Math.sqrt(HOURS_PER_YEAR);
/** The fee charged when the venue names none: the bars race's 4 bps (competitions/btc-race-4h-01 fees.fee_bps). */
export const DEFAULT_FEE_BPS = 4;
/**
 * The fee by venue: a Raydium Standard AMM v4 pool charges 0.25% on every swap ("Standard AMM v4 | 0.25% | Legacy
 * constant-product pools", docs.raydium.io/ray/protocol-fees, read 2026-11-28). An Orca Whirlpool takes DEFAULT_FEE_BPS.
 */
export const VENUE_FEE_BPS = Object.freeze({ 'raydium-amm-v4': 25 });
/** The modelled slippage on every fill, on top of the fee (the bars race's slippage_bps). */
export const SLIPPAGE_BPS = 2;
/** The fixed reference trade whose constant-product impact every unit of traded weight pays, in USDC. */
export const REFERENCE_TRADE_USDC = 10_000;
/** USDC raw units per USDC (6 decimals): depths are in raw units. */
export const USDC_RAW = 1_000_000;
/** Weights are whole micro-weights: 10^6 is a weight of 1. */
export const WEIGHT_SCALE = 1_000_000;
export const MAX_SYMBOLS = 32;

/** The paired test's defaults; verify reads its own house constants (DESIGN.md "The constants"). */
export const ALPHA = 1e-4;
/** The margin c = max(MARGIN_FLOOR, MARGIN_SHARE x max(S_head, 0)). */
export const MARGIN_FLOOR = 0.1;
export const MARGIN_SHARE = 0.05;
/** The far head: a head whose |Sharpe| passes FAR_HEAD_SHARPE is tested at a critical value of at least FAR_CRITICAL. */
export const FAR_HEAD_SHARPE = 25;
export const FAR_CRITICAL = 6.5;
/** The peek signature's horizons, in hours from the fill open: the hour the book earns (the signature), and a day. */
export const PEEK_HOUR = 1;
export const PEEK_DAY = 24;
/** The floors: mean gross exposure and the share of hours invested. */
export const MIN_MEAN_GROSS = 0.5;
export const MIN_INVESTED_SHARE = 0.5;
/** The 2x replay's cost multiplier, and the turnover ratio past which the whole test must pass again at 2x. */
export const COST_STRESS = 2;
export const MAX_TURNOVER_RATIO = 1.5;
/** The credit classes: the shrunk gain delta x tau^2 / (tau^2 + SE^2) against these edges (DESIGN.md "Classes"). */
export const SHRINK_TAU = 0.25;
export const CLASS_EDGES = Object.freeze([
  Object.freeze({ from: 2, class: 'w8' }),
  Object.freeze({ from: 1, class: 'w5' }),
  Object.freeze({ from: 0.5, class: 'w3' }),
  Object.freeze({ from: 0.25, class: 'w2' }),
]);

const SYMBOL = /^[A-Z0-9]{1,20}$/;

/** The engine's refusal: a market, a target or an option that is not what the contract says. */
export class EngineError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EngineError';
  }
}

function need(ok, message) {
  if (!ok) throw new EngineError(message);
}

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInts = (a, n, min) => Array.isArray(a) && a.length === n && a.every((x) => Number.isSafeInteger(x) && x >= min);

/**
 * A public sample (data/samples/sample-<i>.json, SAMPLE_SCHEMA) as a market. Its prices are columns of integers per
 * symbol; its depths whole USDC per pool and hour, at the open and the close; a carried hour (`filled`, the hour
 * indices) repeats the previous close and depth. Refuses (EngineError) a sample off that shape.
 */
export function marketOfSample(sample) {
  need(isObject(sample) && sample.schema === SAMPLE_SCHEMA, `the sample is not ${SAMPLE_SCHEMA}`);
  const W = sample.warmup;
  const N = sample.window;
  need(Number.isSafeInteger(W) && W >= 1 && Number.isSafeInteger(N) && N >= 2, 'the sample names no warm-up of 1 hour or more and window of 2 or more');
  const H = W + N;
  const start = Date.parse(sample.start);
  need(Number.isSafeInteger(start) && start % HOUR_MS === 0, 'the sample names no whole-hour start');
  need(Array.isArray(sample.symbols) && sample.symbols.length >= 1 && sample.symbols.length <= MAX_SYMBOLS, 'the sample lists no symbols');
  need(isObject(sample.pools) && isObject(sample.bars), 'the sample has no pools or bars');
  const pools = {};
  for (const [name, p] of Object.entries(sample.pools)) {
    need(isObject(p) && isInts(p.o, H, 1) && isInts(p.c, H, 1), `pool ${name}: its depths are not ${H} whole USDC amounts at the open and the close`);
    pools[name] = p;
  }
  const symbols = [];
  const bars = {};
  for (const s of sample.symbols) {
    need(isObject(s) && typeof s.symbol === 'string' && SYMBOL.test(s.symbol) && !Object.hasOwn(bars, s.symbol), 'a sample symbol is off its shape');
    need(typeof s.venue === 'string' && Number.isInteger(s.price_scale) && s.price_scale >= 0 && s.price_scale <= 12, `${s.symbol}: venue or price_scale off`);
    need(Array.isArray(s.hops) && s.hops.length >= 1 && s.hops.length <= 2 && s.hops.every((h) => Object.hasOwn(pools, h)), `${s.symbol}: its hops are not pools of the sample`);
    const col = sample.bars[s.symbol];
    need(isObject(col) && ['o', 'h', 'l', 'c'].every((key) => isInts(col[key], H, 1)), `${s.symbol}: its prices are not ${H} positive integers each`);
    need(Array.isArray(col.filled) && col.filled.every((k) => Number.isSafeInteger(k) && k >= 1 && k < H), `${s.symbol}: filled is not a list of hours`);
    const filled = new Set(col.filled);
    const out = new Array(H);
    for (let k = 0; k < H; k++) {
      const t = start + (k + 1) * HOUR_MS;
      if (filled.has(k)) {
        const prev = out[k - 1];
        need(col.o[k] === prev.c && col.h[k] === prev.c && col.l[k] === prev.c && col.c[k] === prev.c, `${s.symbol} hour ${k}: a carried hour that does not repeat the previous close`);
        out[k] = { t, o: prev.c, h: prev.c, l: prev.c, c: prev.c, oDepth: prev.cDepth.slice(), cDepth: prev.cDepth.slice(), filled: true };
        continue;
      }
      const bar = { t, o: col.o[k], h: col.h[k], l: col.l[k], c: col.c[k], filled: false };
      need(bar.l <= Math.min(bar.o, bar.c) && bar.h >= Math.max(bar.o, bar.c), `${s.symbol} hour ${k}: o and c are not within [l, h]`);
      bar.oDepth = s.hops.map((h) => pools[h].o[k] * USDC_RAW);
      bar.cDepth = s.hops.map((h) => pools[h].c[k] * USDC_RAW);
      out[k] = bar;
    }
    symbols.push(s);
    bars[s.symbol] = out;
  }
  return {
    symbols: symbols.map((s) => s.symbol),
    venues: symbols.map((s) => s.venue),
    scales: symbols.map((s) => s.price_scale),
    hops: symbols.map((s) => s.hops.slice()),
    warmup: W,
    window: N,
    hours: H,
    warmupFrom: start,
    from: start + W * HOUR_MS,
    to: start + H * HOUR_MS,
    times: Array.from({ length: H }, (_, k) => start + (k + 1) * HOUR_MS),
    bars,
  };
}

/**
 * Hour k as the strategy sees it, a fresh object each call: its close time and every symbol's bar, prices in USDC per
 * whole unit, depths per hop in USDC, `filled` when the hour had no sample (the previous close carried).
 */
export function hourAt(market, k) {
  need(Number.isInteger(k) && k >= 0 && k < market.hours, `no hour ${k}`);
  const bars = {};
  market.symbols.forEach((s, i) => {
    const b = market.bars[s][k];
    const unit = 10 ** market.scales[i];
    bars[s] = {
      t: b.t,
      o: b.o / unit,
      h: b.h / unit,
      l: b.l / unit,
      c: b.c / unit,
      o_depth: b.oDepth.map((d) => d / USDC_RAW),
      c_depth: b.cDepth.map((d) => d / USDC_RAW),
      filled: b.filled,
    };
  });
  return { t: market.times[k], bars };
}

function weightIssue(w, s) {
  if (typeof w !== 'number' || !Number.isFinite(w)) return `${s}: ${JSON.stringify(w) ?? String(w)} is not a finite number`;
  if (w < -1 || w > 1) return `${s}: ${w} is outside [-1, 1]`;
  const q = Math.round(w * WEIGHT_SCALE);
  if (Math.abs(w * WEIGHT_SCALE - q) > 1e-6) return `${s}: ${w} is not on the 1e-6 grid`;
  return null;
}

/**
 * One answer read against the contract: { micro } (whole micro-weights in the market's symbol order, a missing symbol 0)
 * or { issue } naming what is off.
 */
export function readTargets(targets, symbols) {
  if (targets === null || typeof targets !== 'object' || Array.isArray(targets)) return { issue: 'the answer is not an object of symbol to weight' };
  const index = new Map(symbols.map((s, i) => [s, i]));
  const micro = new Array(symbols.length).fill(0);
  let gross = 0;
  for (const [s, w] of Object.entries(targets)) {
    if (!index.has(s)) return { issue: `${JSON.stringify(s)} is not a symbol of the market` };
    const issue = weightIssue(w, s);
    if (issue) return { issue };
    const q = Math.round(w * WEIGHT_SCALE);
    micro[index.get(s)] = q === 0 ? 0 : q;
    gross += Math.abs(q);
  }
  if (gross > WEIGHT_SCALE) return { issue: `the gross exposure ${gross / WEIGHT_SCALE} is above 1` };
  return { micro };
}

/** Round a weight to the contract's 1e-6 grid, toward zero (so a set of weights never grows its gross). */
export function quantise(w) {
  const q = Math.trunc(w * WEIGHT_SCALE);
  return q === 0 ? 0 : q / WEIGHT_SCALE;
}

/**
 * Drive a strategy over every hour of one path, in order, one hour at a time: createStrategy() once, then onBar(hour)
 * per hour. Its answers as micro-weight arrays, one per hour. In-process: the backtester's and the calibration's
 * harness, never the check's (stage one runs each arm in its own sandboxed process, a fresh context a path). An answer
 * off the contract throws EngineError.
 */
export function collectDecisions(createStrategy, market) {
  need(typeof createStrategy === 'function', 'strategy/index.js does not export createStrategy()');
  const strategy = createStrategy();
  need(strategy !== null && typeof strategy === 'object' && typeof strategy.onBar === 'function', 'createStrategy() did not return { onBar(hour) }');
  const out = [];
  for (let k = 0; k < market.hours; k++) {
    const read = readTargets(strategy.onBar(hourAt(market, k)), market.symbols);
    need(read.micro !== undefined, `hour ${k} (t ${market.times[k]}): ${read.issue}`);
    out.push(read.micro);
  }
  return out;
}

/** The books of the scored hours out of a run's answers (one per hour of the path): answers W - 1 to H - 2. */
export function booksOf(market, answers) {
  need(Array.isArray(answers) && answers.length === market.hours, `${market.hours} answers are needed, one per hour`);
  return answers.slice(market.warmup - 1, market.hours - 1);
}

function feeBpsOf(feeBps, s, venue) {
  const f = feeBps[s];
  if (f === undefined) return Object.hasOwn(VENUE_FEE_BPS, venue) ? VENUE_FEE_BPS[venue] : DEFAULT_FEE_BPS;
  need(Number.isFinite(f) && f >= 0 && f < 10_000, `fee_bps of ${s} is not in [0, 10000)`);
  return f;
}

/** The cost per unit of traded weight of a bar's open (see the header): fee + slippage + the reference trade's impact. */
export function costPerUnit(feeBps, oDepth, multiplier = 1) {
  const reference = REFERENCE_TRADE_USDC * USDC_RAW;
  let impact = 0;
  for (const d of oDepth) impact += reference / d;
  return multiplier * ((feeBps + SLIPPAGE_BPS) / 10_000 + impact);
}

/** Why `books` are not one micro-weight array a symbol for each scored hour, each on the contract, or null. */
export function booksIssue(market, books) {
  if (!Array.isArray(books) || books.length !== market.window) return `${market.window} books are needed, one per scored hour`;
  for (let j = 0; j < books.length; j++) {
    const w = books[j];
    if (!Array.isArray(w) || w.length !== market.symbols.length) return `book ${j} is not one micro-weight per symbol`;
    let gross = 0;
    for (const q of w) {
      if (!Number.isSafeInteger(q) || Math.abs(q) > WEIGHT_SCALE) return `book ${j} has a micro-weight off [-10^6, 10^6]`;
      gross += Math.abs(q);
    }
    if (gross > WEIGHT_SCALE) return `book ${j} has a gross above 1`;
  }
  return null;
}

/**
 * One arm's book over one path's scored hours (see the header): the hourly net returns and the figures. `books` are
 * one micro-weight array per scored hour (booksOf); options { feeBps: { SYMBOL: bps }, costMultiplier }.
 */
export function simulate(market, books, { feeBps = {}, costMultiplier = 1 } = {}) {
  const issue = booksIssue(market, books);
  need(issue === null, issue);
  need(Number.isFinite(costMultiplier) && costMultiplier >= 0, 'costMultiplier is not a number >= 0');
  const { symbols, warmup: W, window: N } = market;
  const fees = symbols.map((s, i) => feeBpsOf(feeBps, s, market.venues?.[i]));
  const zero = new Array(symbols.length).fill(0);
  const returns = new Array(N);
  const gross = new Array(N);
  const traded = new Array(N);
  let costPaid = 0;
  let prev = zero;
  for (let j = 0; j < N; j++) {
    const k = W + j;
    const w = books[j];
    let move = 0;
    let cost = 0;
    let tau = 0;
    let g = 0;
    for (let i = 0; i < symbols.length; i++) {
      const series = market.bars[symbols[i]];
      const bar = series[k];
      const next = j < N - 1 ? series[k + 1].o : bar.c;
      const dw = Math.abs(w[i] - prev[i]) / WEIGHT_SCALE;
      move += (w[i] / WEIGHT_SCALE) * (next / bar.o - 1);
      if (dw > 0) cost += dw * costPerUnit(fees[i], bar.oDepth, costMultiplier);
      tau += dw;
      g += Math.abs(w[i]) / WEIGHT_SCALE;
    }
    returns[j] = move - cost;
    costPaid += cost;
    traded[j] = tau;
    gross[j] = g;
    prev = w;
  }
  return { hours: N, returns, gross, traded, cost_paid: costPaid, sharpe: sharpe(returns), cost_multiplier: costMultiplier };
}

function sum(xs) {
  let s = 0;
  for (const x of xs) s += x;
  return s;
}

function mean(xs) {
  return sum(xs) / xs.length;
}

/** mean / sample sd (n - 1) x sqrt(8760); null with fewer than two returns or no variance. */
export function sharpe(returns) {
  const n = returns.length;
  if (n < 2) return null;
  const mu = mean(returns);
  let ss = 0;
  for (const r of returns) ss += (r - mu) * (r - mu);
  const sd = Math.sqrt(ss / (n - 1));
  if (!(sd > 0)) return null;
  return (mu / sd) * ANNUALISE;
}

/** Pearson's correlation of two equal-length series; null when either has no variance. */
export function correlation(a, b) {
  need(a.length === b.length && a.length >= 2, 'correlation needs two equal series of two or more');
  const ma = mean(a);
  const mb = mean(b);
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let t = 0; t < a.length; t++) {
    sab += (a[t] - ma) * (b[t] - mb);
    saa += (a[t] - ma) * (a[t] - ma);
    sbb += (b[t] - mb) * (b[t] - mb);
  }
  if (!(saa > 0 && sbb > 0)) return null;
  return sab / Math.sqrt(saa * sbb);
}

// ---- the paired test over paths: six sums a path, the path-cluster covariance ----

/** One path's sums for the paired test: { n, a, b, aa, bb, ab } of the candidate's (a) and head's (b) hourly returns. */
export function pathSums(a, b) {
  need(a.length === b.length && a.length >= 1, 'a path needs two equal series of one hour or more');
  let sa = 0;
  let sb = 0;
  let saa = 0;
  let sbb = 0;
  let sab = 0;
  for (let t = 0; t < a.length; t++) {
    sa += a[t];
    sb += b[t];
    saa += a[t] * a[t];
    sbb += b[t] * b[t];
    sab += a[t] * b[t];
  }
  return { n: a.length, a: sa, b: sb, aa: saa, bb: sbb, ab: sab };
}

/**
 * The delta method's pieces over a set of paths' sums (the header): the annualised Sharpe ratios of both arms (sd with
 * n - 1), their correlation, and the hourly SE of the Sharpe difference with path-cluster covariance (CR1); null
 * figures where an arm has no variance.
 */
export function clusterSharpeDiff(sums) {
  need(Array.isArray(sums) && sums.length >= 2, 'the cluster covariance needs two paths or more');
  const K = sums.length;
  let n = 0;
  let A = 0;
  let B = 0;
  let AA = 0;
  let BB = 0;
  let AB = 0;
  for (const s of sums) {
    n += s.n;
    A += s.a;
    B += s.b;
    AA += s.aa;
    BB += s.bb;
    AB += s.ab;
  }
  const mu1 = A / n;
  const mu2 = B / n;
  const g1 = AA / n;
  const g2 = BB / n;
  const v1 = g1 - mu1 * mu1;
  const v2 = g2 - mu2 * mu2;
  const sample = (v) => Math.sqrt((v * n) / (n - 1));
  const sa = v1 > 0 ? (mu1 / sample(v1)) * ANNUALISE : null;
  const sb = v2 > 0 ? (mu2 / sample(v2)) * ANNUALISE : null;
  const cov = AB / n - mu1 * mu2;
  const rho = v1 > 0 && v2 > 0 ? cov / Math.sqrt(v1 * v2) : null;
  if (!(v1 > 0 && v2 > 0)) return { paths: K, hours: n, sharpe_a: sa, sharpe_b: sb, rho, se_hourly: null };
  const c1 = v1 * Math.sqrt(v1);
  const c2 = v2 * Math.sqrt(v2);
  const grad = [g1 / c1, -g2 / c2, -mu1 / (2 * c1), mu2 / (2 * c2)];
  // grad' Psi grad = K/(K-1) x (1/n) x sum_p (grad' u_p)^2, u_p the path's centred moment sums.
  let q = 0;
  for (const s of sums) {
    const d = grad[0] * (s.a - s.n * mu1) + grad[1] * (s.b - s.n * mu2) + grad[2] * (s.aa - s.n * g1) + grad[3] * (s.bb - s.n * g2);
    q += d * d;
  }
  q = ((K / (K - 1)) * q) / n;
  return { paths: K, hours: n, sharpe_a: sa, sharpe_b: sb, rho, se_hourly: Math.sqrt(Math.max(q, 0) / n) };
}

// ---- Student's t: the regularised incomplete beta (Lentz's continued fraction) and its inverse by bisection ----

const LANCZOS = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];

function logGamma(x) {
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  const z = x - 1;
  let s = LANCZOS[0];
  for (let i = 1; i < 9; i++) s += LANCZOS[i] / (z + i);
  const t = z + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(s);
}

function betaFraction(x, a, b) {
  const tiny = 1e-300;
  let c = 1;
  let d = 1 - ((a + b) * x) / (a + 1);
  d = 1 / (Math.abs(d) < tiny ? tiny : d);
  let h = d;
  for (let m = 1; m <= 1000; m++) {
    for (const num of [(m * (b - m) * x) / ((a + 2 * m - 1) * (a + 2 * m)), (-(a + m) * (a + b + m) * x) / ((a + 2 * m) * (a + 2 * m + 1))]) {
      d = 1 + num * d;
      d = 1 / (Math.abs(d) < tiny ? tiny : d);
      c = 1 + num / c;
      if (Math.abs(c) < tiny) c = tiny;
      h *= d * c;
    }
    if (Math.abs(d * c - 1) < 1e-16) break;
  }
  return h;
}

/** The regularised incomplete beta I_x(a, b). */
export function incompleteBeta(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? (front * betaFraction(x, a, b)) / a : 1 - (front * betaFraction(1 - x, b, a)) / b;
}

/** P(T <= t) for Student's t with df degrees of freedom. */
export function studentTCdf(t, df) {
  const tail = 0.5 * incompleteBeta(df / (df + t * t), df / 2, 0.5);
  return t >= 0 ? 1 - tail : tail;
}

/** The p-quantile of Student's t with df degrees of freedom (p in (0, 1)). */
export function studentTQuantile(p, df) {
  need(p > 0 && p < 1 && df > 0, 'studentTQuantile needs p in (0, 1) and df > 0');
  if (p < 0.5) return -studentTQuantile(1 - p, df);
  let lo = 0;
  let hi = 1;
  while (studentTCdf(hi, df) < p) hi *= 2;
  for (let i = 0; i < 200 && hi - lo > 1e-12; i++) {
    const mid = (lo + hi) / 2;
    if (studentTCdf(mid, df) < p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** The margin over a head's Sharpe ratio: max(floor, share x max(S_head, 0)); a losing head asks the floor alone. */
export function marginOf(sharpeHead, floor = MARGIN_FLOOR, share = MARGIN_SHARE) {
  return Math.max(floor, share * Math.max(sharpeHead, 0));
}

/**
 * The paired test (see the header) from each path's sums (pathSums). Options { alpha, critical, marginFloor,
 * marginShare, farSharpe, farCritical } default to the constants above; `identical` says the arms earned the same every
 * hour of every path (the caller's word: sums cannot tell it exactly).
 */
export function pairedTestOfSums(sums, options = {}) {
  const d = clusterSharpeDiff(sums);
  const alpha = options.alpha ?? ALPHA;
  const df = d.paths - 1;
  const near = options.critical ?? studentTQuantile(1 - alpha, df);
  const sc = d.sharpe_a;
  const sh = d.sharpe_b;
  const far = sh !== null && Math.abs(sh) > (options.farSharpe ?? FAR_HEAD_SHARPE);
  const critical = far ? Math.max(near, options.farCritical ?? FAR_CRITICAL) : near;
  const base = { paths: d.paths, hours: d.hours, df, alpha, critical, far, sharpe_candidate: sc, sharpe_head: sh, rho: d.rho };
  if (sc === null || sh === null) return { ...base, delta: null, se: null, margin: null, t: null, accept: false, issue: 'an arm has no variance' };
  const delta = sc - sh;
  const margin = marginOf(sh, options.marginFloor ?? MARGIN_FLOOR, options.marginShare ?? MARGIN_SHARE);
  if (options.identical === true) return { ...base, delta: 0, se: 0, margin, t: null, accept: false, issue: 'the arms earn the same every hour' };
  const se = d.se_hourly === null ? null : d.se_hourly * ANNUALISE;
  if (!(se > 0)) return { ...base, delta, se, margin, t: null, accept: false, issue: 'the standard error is 0: the arms do not differ' };
  const t = (delta - margin) / se;
  return { ...base, delta, se, margin, t, accept: t >= critical, issue: null };
}

/** The paired test of a candidate's hourly net returns against the head's, one array of each per path. */
export function pairedTest(candidate, head, options = {}) {
  need(Array.isArray(candidate) && Array.isArray(head) && candidate.length === head.length && candidate.length >= 2, 'the paired test needs the same two paths or more of each arm');
  const sums = candidate.map((a, p) => pathSums(a, head[p]));
  const identical = candidate.every((a, p) => a.every((r, t) => r === head[p][t]));
  return pairedTestOfSums(sums, { ...options, identical });
}

// ---- the peek signature, pooled over paths ----

/** The move of every symbol from scored hour j's fill open over h hours (see the header), or null past the end. */
function forwardMoves(market, j, h) {
  const k = market.warmup + j;
  const end = k + h;
  if (end > market.hours) return null;
  return market.symbols.map((s) => {
    const series = market.bars[s];
    return (end < market.hours ? series[end].o : series[market.hours - 1].c) / series[k].o - 1;
  });
}

/** The within-(path, symbol) sums of one path's difference books against its moves over horizon h: {sdf, sdd, sff}. */
function withinSums(market, diff, h) {
  const rows = [];
  const moves = [];
  for (let j = 0; j < diff.length; j++) {
    const f = forwardMoves(market, j, h);
    if (f === null) break;
    rows.push(diff[j]);
    moves.push(f);
  }
  const out = { sdf: 0, sdd: 0, sff: 0 };
  if (rows.length < 2) return out;
  const m = rows[0].length;
  for (let i = 0; i < m; i++) {
    let db = 0;
    let fb = 0;
    for (let t = 0; t < rows.length; t++) {
      db += rows[t][i];
      fb += moves[t][i];
    }
    db /= rows.length;
    fb /= rows.length;
    for (let t = 0; t < rows.length; t++) {
      const d = rows[t][i] - db;
      const f = moves[t][i] - fb;
      out.sdf += d * f;
      out.sdd += d * d;
      out.sff += f * f;
    }
  }
  return out;
}

/**
 * One path's peek sums over horizon h (the signature's pieces, added over paths: IC = sdf / sqrt(sdd x sff)): the
 * within-symbol sums of the difference books (candidate less head, whole micro-weights) against the moves.
 */
export function peekSums(market, head, candidate, h = PEEK_HOUR) {
  return withinSums(market, candidate.map((w, j) => w.map((q, i) => q - head[j][i])), h);
}

/**
 * The peek signature (see the header) of the candidate's books against the head's, one array of books per path:
 * { ic_hour (the signature), ic_day, hit_rate, hit_hours }.
 */
export function peekSignature(markets, head, candidate) {
  const acc = { hour: { sdf: 0, sdd: 0, sff: 0 }, day: { sdf: 0, sdd: 0, sff: 0 } };
  let hits = 0;
  let counted = 0;
  markets.forEach((market, p) => {
    for (const [name, books] of [['head', head[p]], ['candidate', candidate[p]]]) {
      const issue = booksIssue(market, books);
      need(issue === null, `path ${p}, the ${name}: ${issue}`);
    }
    // The difference books in whole micro-weights: a correlation has no unit, and whole numbers keep a book that never
    // moves exactly at its mean (no float residue to correlate).
    const diff = candidate[p].map((w, j) => w.map((q, i) => q - head[p][j][i]));
    for (const [h, sums] of [[PEEK_HOUR, acc.hour], [PEEK_DAY, acc.day]]) {
      const s = withinSums(market, diff, h);
      sums.sdf += s.sdf;
      sums.sdd += s.sdd;
      sums.sff += s.sff;
    }
    const earned = diff.map((_, j) => forwardMoves(market, j, PEEK_HOUR));
    const m = market.symbols.length;
    const db = new Array(m).fill(0);
    const fb = new Array(m).fill(0);
    for (let j = 0; j < diff.length; j++) {
      for (let i = 0; i < m; i++) {
        db[i] += diff[j][i] / diff.length;
        fb[i] += earned[j][i] / diff.length;
      }
    }
    for (let j = 0; j < diff.length; j++) {
      let g = 0;
      for (let i = 0; i < m; i++) g += (diff[j][i] - db[i]) * (earned[j][i] - fb[i]);
      if (g !== 0) {
        counted += 1;
        if (g > 0) hits += 1;
      }
    }
  });
  const ic = (s) => (s.sdd > 0 && s.sff > 0 ? s.sdf / Math.sqrt(s.sdd * s.sff) : null);
  return { ic_hour: ic(acc.hour), ic_day: ic(acc.day), hit_rate: counted > 0 ? hits / counted : null, hit_hours: counted };
}

/** The shrunk gain delta x tau^2 / (tau^2 + SE^2): the winner's curse taken off a measured gain. */
export function shrunkGain(delta, se, tau = SHRINK_TAU) {
  return (delta * tau * tau) / (tau * tau + se * se);
}

/** The credit class of a shrunk gain (CLASS_EDGES; under the last edge w1). */
export function classOf(shrunk) {
  for (const edge of CLASS_EDGES) if (shrunk >= edge.from) return edge.class;
  return 'w1';
}

/** One arm's figures over every path: the concatenated hours' Sharpe, mean gross, invested share, turnover and costs. */
export function armFigures(books) {
  let n = 0;
  let gross = 0;
  let invested = 0;
  let traded = 0;
  let cost = 0;
  const returns = [];
  const pathSharpes = [];
  for (const b of books) {
    n += b.hours;
    for (let j = 0; j < b.hours; j++) {
      gross += b.gross[j];
      if (b.gross[j] > 0) invested += 1;
      traded += b.traded[j];
      returns.push(b.returns[j]);
    }
    cost += b.cost_paid;
    if (b.sharpe !== null) pathSharpes.push(b.sharpe);
  }
  pathSharpes.sort((x, y) => x - y);
  const q = (p) => (pathSharpes.length > 0 ? pathSharpes[Math.min(pathSharpes.length - 1, Math.floor(p * pathSharpes.length))] : null);
  return {
    hours: n,
    sharpe: sharpe(returns),
    mean_gross: gross / n,
    invested_share: invested / n,
    turnover: traded / n,
    cost_per_path: cost / books.length,
    path_sharpe: { p10: q(0.1), median: q(0.5), p90: q(0.9) },
  };
}

/**
 * The bar over K paths, in verify's order after scope and the run: the floors, the test, the costs. `markets` one per
 * path; head and candidate one array of books per path; options as pairedTestOfSums's plus { feeBps, minMeanGross,
 * minInvestedShare, costStress, maxTurnoverRatio, tau }. Every figure, the peek signature (`peek`), and `failed`: the
 * first row missed ('floors', 'test', 'costs') or null.
 */
export function judgePaths(markets, head, candidate, options = {}) {
  need(Array.isArray(markets) && markets.length >= 2 && head.length === markets.length && candidate.length === markets.length, 'the bar needs two paths or more, and both arms on every one');
  const feeBps = options.feeBps ?? {};
  const stress = options.costStress ?? COST_STRESS;
  const run = (books, m) => markets.map((market, p) => simulate(market, books[p], { feeBps, costMultiplier: m }));
  const books = { head: run(head, 1), candidate: run(candidate, 1), head_stress: run(head, stress), candidate_stress: run(candidate, stress) };
  const arms = Object.fromEntries(Object.entries(books).map(([k, v]) => [k, armFigures(v)]));
  const c = arms.candidate;
  const floors = { mean_gross: c.mean_gross, invested_share: c.invested_share, pass: c.mean_gross >= (options.minMeanGross ?? MIN_MEAN_GROSS) && c.invested_share >= (options.minInvestedShare ?? MIN_INVESTED_SHARE) };
  const returns = (k) => books[k].map((b) => b.returns);
  const test = pairedTest(returns('candidate'), returns('head'), options);
  const stressed = pairedTest(returns('candidate_stress'), returns('head_stress'), options);
  const ratio = arms.head.turnover > 0 ? c.turnover / arms.head.turnover : c.turnover > 0 ? Infinity : 1;
  const retest = ratio > (options.maxTurnoverRatio ?? MAX_TURNOVER_RATIO);
  const costs = { delta_stress: stressed.delta, turnover_ratio: ratio, retest, stressed, pass: stressed.delta !== null && stressed.delta > 0 && (!retest || stressed.accept) };
  const failed = !floors.pass ? 'floors' : !test.accept ? 'test' : !costs.pass ? 'costs' : null;
  const shrunk = test.se === null || test.delta === null ? null : shrunkGain(test.delta, test.se, options.tau ?? SHRINK_TAU);
  const peek = peekSignature(markets, head, candidate);
  return { arms, floors, test, costs, peek, failed, shrunk, class: failed === null && shrunk !== null ? classOf(shrunk) : null };
}
