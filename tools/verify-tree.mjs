// The whole-tree check's verify_cmd (`node tools/verify-tree.mjs`), stage two over a head of the campaign's branch, run
// by the desk's trusted stage in the image's own /base. Stage one ran `tools/run.mjs --tree`: one arm, `head`, the
// working tree's strategy/, over the tree run's paths (tools/synthetic.mjs: seeded with TREE_RUN_DIGEST for both trees,
// so a sanity run has no candidate to tell apart). This stage reads $MAKEFUN_INPUT_DIR (the desk's /input):
//
//   job.json          {mode: 'tree', cases: {version, sha256}, result_path, ...}
//   expect.json       the case store's composed expect, read as tools/verify.mjs reads it; the paths generated again
//   export/<result>   stage one's result (makefun/sharpe-climb-run/v2, mode `tree`): the markets it names held to this
//                     stage's, its one arm's status, blame, failure and books alone, every figure recomputed here
//   head/<path>       the head's tree (verify_reads `head`); with none staged, the image's /base
//
// There is no metric bar: a tree is not compared with anything. It decides, in this order:
//
//   a job not a tree's, the expect, its generator, the house constants, or      FAULT verify_fault
//     stage one's result unreadable, of other markets, or naming a fault; the
//     arm failing on the house's side (setup, spawn)
//   the static gate (gate/gate.mjs, every .js file of strategy/) refuses it      REJECTED policy_violation
//   the head crashed, stalled, answered off the contract or answered             REJECTED wrong_output
//     differently between its runs (blame `tree`), or its books are off
//     their shape
//   its mean gross exposure or its invested share under the floors               REJECTED test_failed
//     (MAKEFUN_MIN_MEAN_GROSS, MAKEFUN_MIN_INVESTED_SHARE)
//   else ACCEPTED
//
// A REJECTED names no unit (no rejected_units): a tree's failure is not one landed change's to tell, so the desk names
// every unit landed since the last good head. It prints MANIFEST then VERDICT and exits as tools/verify.mjs does. The
// MANIFEST names the markets, the constants, the gate, the books' digest and the head's figures (Sharpe ratio over all
// scored hours, mean gross exposure, invested share, turnover, cost per path; the floors).

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { armFigures, simulate } from './engine.mjs';
import { armFiguresOf, armOf, asVerifier, BASE, fmt, gateOf, generateFor, outputDir, readJob, readResult, readSynthetic, TREE_RUN_TREES } from './verify.mjs';

export const TREE_MANIFEST_SCHEMA = 'sharpe-climb/verify-tree/v2';

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The tree verdict as data: {manifest, verdict}. `gate` as tools/verify.mjs runVerify's. */
export async function runVerifyTree({ input, base = BASE, output, env = process.env, gate }) {
  const manifest = { schema: TREE_MANIFEST_SCHEMA, synthetic: null, constants: null, gate: null, run: null, figures: null, audit: {} };
  const done = (outcome, reason_class, detail) => ({ manifest, verdict: { outcome, reason_class, detail } });
  const j = readJob(input);
  if (j.issue) return done('FAULT', 'verify_fault', j.issue);
  const { job } = j;
  if (!isObject(job) || job.mode !== 'tree') return done('FAULT', 'verify_fault', "the job is not a whole-tree check's");
  const m = await readSynthetic({ input, env, output, manifest });
  if (m.issue) return done('FAULT', 'verify_fault', m.issue);
  const g = generateFor(m.s, TREE_RUN_TREES, manifest);
  if (g.issue) return done('FAULT', 'verify_fault', g.issue);
  const markets = g.paths.map((p) => p.market);

  const rr = readResult(input, job, { s: m.s, paths: g.paths, trees: TREE_RUN_TREES }, 'tree');
  if (rr.issue) return done('FAULT', 'verify_fault', rr.issue);
  manifest.audit.result_sha256 = rr.sha256;
  if (rr.result.fault !== null && rr.result.fault !== undefined) return done('FAULT', 'verify_fault', `stage one names a fault of the house's (${String(rr.result.fault).slice(0, 80)})`);
  const arm = armOf(rr.result.arms.head, markets, 'head', 'tree');
  if (arm.fault) return done('FAULT', 'verify_fault', arm.fault);

  const gr = await gateOf({ input, base, output, gate, files: [], lint: 'all', audit: manifest.audit });
  if (gr.issue) return done('FAULT', 'verify_fault', gr.issue);
  manifest.gate = gr.g;
  if (!gr.g.ok) return done('REJECTED', 'policy_violation', `the static gate refuses the head: ${gr.g.failures.slice(0, 5).join('; ')}${gr.g.failures.length > 5 ? ` and ${gr.g.failures.length - 5} more` : ''}`);

  manifest.run = { head: arm.digest ?? null };
  if (arm.reject) return done('REJECTED', 'wrong_output', arm.reject);
  const k = m.k;
  const figures = armFigures(markets.map((market, p) => simulate(market, arm.books[p])));
  const pass = figures.mean_gross >= k.min_mean_gross && figures.invested_share >= k.min_invested_share;
  manifest.figures = { head: armFiguresOf(figures), floors: { mean_gross: figures.mean_gross, invested_share: figures.invested_share, min_mean_gross: k.min_mean_gross, min_invested_share: k.min_invested_share, pass } };
  const said = `mean gross exposure ${fmt(figures.mean_gross)}, invested on ${fmt(figures.invested_share * 100)}% of the ${figures.hours} scored hours`;
  if (!pass) return done('REJECTED', 'test_failed', `the head is under the floors (${said}; the floors are a mean gross of at least ${k.min_mean_gross} and invested on at least ${fmt(k.min_invested_share * 100)}% of the hours)`);
  return done('ACCEPTED', null, `the head runs deterministically on the contract over the tree run's ${markets.length} paths, over the floors (${said}; Sharpe ${fmt(figures.sharpe)} annualised, no bar), the gate clean`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await asVerifier('verify-tree', () => runVerifyTree({ input: process.env.MAKEFUN_INPUT_DIR ?? '/input', output: outputDir() }));
}
