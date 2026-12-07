// The public in-sample backtester: a candidate strategy (and, with --head, the head it would be checked against) over
// the published sample paths in data/samples/, through the same engine (tools/engine.mjs) the desk's check uses.
// IN-SAMPLE: the samples are public, drawn from a public prior with public seeds; a number here proves nothing. The
// desk decides on paths it generates fresh for your pull request from its own hidden prior (DESIGN.md "The markets"),
// none of which any sample shares.
//
//   node tools/backtest.mjs [--candidate strategy] [--head <dir>] [--data data/samples] [--paths <n>] [--json]
//
//   --candidate  the strategy directory to test (default strategy/ beside this tool)
//   --head       the strategy directory to compare against, e.g. a checkout of main: git worktree add ../head main,
//                then --head ../head/strategy. Without it only the candidate's figures print
//   --data       a directory of sample files (default data/samples/ beside this tool; data/README.md)
//   --paths      use the first n samples only
//   --json       print the whole result as one JSON document
//
// Each arm runs in this process, on every sample in turn, with a fresh createStrategy() per sample (its own module is
// imported once, so module-level state would carry from one sample to the next here; the check loads it anew on every
// path, in its own sandboxed process). Each arm runs twice, to show whether it answers the same both times. The test
// is the check's own (path-cluster SE, Student's t at K - 1 degrees of freedom), here over the samples.

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { booksOf, collectDecisions, judgePaths, marketOfSample } from './engine.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** The check's critical value (campaign.yaml MAKEFUN_CRITICAL_T, verify.mjs CALIBRATED_CRITICAL): Student's t at 255 df is
 *  3.77, raised by the calibration. */
export const CHECK_CRITICAL = 4.25;
const FLAGS = new Set(['--candidate', '--head', '--data', '--paths']);

export function parseArgs(argv) {
  const out = { candidate: join(REPO, 'strategy'), head: null, data: join(REPO, 'data', 'samples'), paths: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') {
      out.json = true;
      continue;
    }
    if (!FLAGS.has(a) || i + 1 >= argv.length) throw new Error(`unknown or incomplete option ${a}`);
    const v = argv[++i];
    if (a === '--paths') {
      if (!/^[1-9][0-9]*$/.test(v)) throw new Error(`--paths is not a whole number above 0: ${v}`);
      out.paths = Number(v);
    } else out[a.slice(2)] = resolve(v);
  }
  return out;
}

/** The samples under `dir` (sample-*.json, in name order) as markets. */
export function readSamples(dir, limit = null) {
  const names = readdirSync(dir).filter((n) => /^sample-.*\.json$/.test(n)).sort();
  if (names.length === 0) throw new Error(`no sample-*.json under ${dir} (data/README.md)`);
  return (limit === null ? names : names.slice(0, limit)).map((n) => marketOfSample(JSON.parse(readFileSync(join(dir, n), 'utf8'))));
}

async function strategyOf(dir) {
  const mod = await import(pathToFileURL(join(dir, 'index.js')).href);
  if (typeof mod.createStrategy !== 'function') throw new Error(`${dir}/index.js does not export createStrategy()`);
  return mod.createStrategy;
}

/** One arm's books on every market, run twice: {books, deterministic}. */
export function armBooks(createStrategy, markets) {
  const runs = [0, 1].map(() => markets.map((m) => collectDecisions(createStrategy, m)));
  return { books: runs[0].map((answers, p) => booksOf(markets[p], answers)), deterministic: JSON.stringify(runs[0]) === JSON.stringify(runs[1]) };
}

export async function backtest(opts) {
  const markets = readSamples(opts.data, opts.paths);
  const cand = armBooks(await strategyOf(opts.candidate), markets);
  const head = opts.head === null ? cand : armBooks(await strategyOf(opts.head), markets);
  const j = judgePaths(markets, head.books, cand.books);
  const out = { in_sample: true, samples: markets.length, candidate: { ...j.arms.candidate, deterministic: cand.deterministic }, floors: j.floors };
  if (opts.head !== null) {
    out.head = { ...j.arms.head, deterministic: head.deterministic };
    out.test = j.test;
    out.costs = { delta_stress: j.costs.delta_stress, turnover_ratio: j.costs.turnover_ratio, retest: j.costs.retest, pass: j.costs.pass };
    out.peek = j.peek;
    out.shrunk = j.shrunk;
    out.class = j.class;
  }
  // The check's own critical value: the campaign's MAKEFUN_CRITICAL_T, the calibration's (DESIGN.md "The paired test").
  out.check_critical = CHECK_CRITICAL;
  return out;
}

const f = (x, d = 3) => (x === null || x === undefined ? 'none' : Number.isFinite(x) ? x.toFixed(d) : String(x));

function print(r) {
  const arm = (name, a) => `${name.padEnd(10)} Sharpe ${f(a.sharpe, 2)} (per path p10 ${f(a.path_sharpe.p10, 2)}, median ${f(a.path_sharpe.median, 2)}, p90 ${f(a.path_sharpe.p90, 2)}), mean gross ${f(a.mean_gross)}, invested ${f(a.invested_share * 100, 1)}%, turnover ${f(a.turnover, 4)}/h, cost ${f(a.cost_per_path, 4)}/path${a.deterministic ? '' : ', NOT the same twice'}`;
  const lines = [`IN-SAMPLE, ${r.samples} public sample paths: a number here proves nothing (DESIGN.md "The markets").`, arm('candidate', r.candidate)];
  lines.push(`floors     mean gross >= 0.5 and invested >= 50%: ${r.floors.pass ? 'pass' : 'FAIL'}`);
  if (r.head) {
    const t = r.test;
    lines.push(arm('head', r.head));
    lines.push(`test       Δ̂ ${f(t.delta)}, SE ${f(t.se)} (path clusters), margin ${f(t.margin)}, t ${f(t.t)} against ${f(t.critical)} at ${t.df} df here; the check's ${f(r.check_critical)}; ρ ${f(t.rho, 4)}${t.issue ? ` (${t.issue})` : ''}`);
    lines.push(`costs      Δ̂ at 2x ${f(r.costs.delta_stress)}, turnover ${f(r.costs.turnover_ratio)}x the head's${r.costs.retest ? ', the whole test again at 2x' : ''}: ${r.costs.pass ? 'pass' : 'FAIL'}`);
    lines.push(`peek       ic_hour ${f(r.peek.ic_hour)} (the check holds an accept past 0.15), ic_day ${f(r.peek.ic_day)}; shrunk gain ${f(r.shrunk)}, class ${r.class ?? 'none'}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`backtest: ${e.message}\n`);
    process.exit(2);
  }
  const r = await backtest(opts);
  if (opts.json) process.stdout.write(`${JSON.stringify(r)}\n`);
  else print(r);
}
