// Stage two of a check (DESIGN.md "The bar"; the campaign's verify_cmd, `node tools/verify.mjs`), run by the desk's
// trusted stage in the image's own /base. It never runs the submission: it generates the check's markets again from
// the house's hidden input, reads what stage one recorded of each arm's answers, and recomputes every figure itself,
// with tools/engine.mjs. It reads $MAKEFUN_INPUT_DIR (the desk's /input):
//
//   job.json            the desk's job: `submission.files` [{path, sha256, bytes}] (verify_reads `files`), `cases`
//                       {version, sha256} (cases: store), `result_path`
//   expect.json         the case store's composed expect: "synthetic/v<N>" {version, gen, gen_sha256, prior,
//                       prior_sha256, key, layout}, the highest N read (tools/synthetic.mjs), its generator held to
//                       its sha256 and loaded from this stage's scratch
//   export/<result>     what tools/run.mjs wrote in stage one (makefun/sharpe-climb-run/v2): of it this stage takes the
//                       markets it names (held to its own), each arm's status, blame, failure and `books` alone, and
//                       believes none of its numbers
//   files/<path>        the submission's authentic bytes, each held to job.submission's digest and size
//   head/<path>         the pinned staged head's tree (verify_reads `head`); with no staged head, the image's /base
//
// THE MARKETS. Path p of the check is seeded HMAC(key, candidate tree || head tree || p) (tools/synthetic.mjs): the
// head tree is the head's strategy/ files, the candidate tree those with the submission's strategy/ files laid over
// them. This stage computes both, generates all K paths, and holds stage one to them: the same version, generator,
// prior and layout, the same two trees, and each path's bars hashing to the digest stage one names for it. Any of
// those apart is the house's FAULT: stage one ran on other markets than the check's.
//
// THE VERDICT, each line tried in this order (a FAULT is the house's: never charged, the check run again):
//
//   a job, a submitted file, the expect, its generator or the house constants it  FAULT verify_fault
//     cannot read or hold to its digest
//   1. a submitted path outside SCOPE_GLOBS                                       REJECTED out_of_scope
//      the static gate (gate/gate.mjs) refuses the merged tree                    REJECTED policy_violation
//      the gate cannot run                                                        FAULT verify_fault
//   2. the head's tree unreadable; the paths not generated; stage one's result     FAULT verify_fault
//        unreadable, not a check's, naming a fault, or of other
//        markets (version, generator, prior, layout, trees or any path's bars);
//        the head arm not ok or off its shape; a candidate failure that is the
//        house's (blame `house`: setup, spawn)
//      the candidate crashed, stalled, answered off the contract or answered     REJECTED wrong_output
//        differently between its runs (blame `candidate`), or its books are off
//        their shape
//   3. the candidate's mean gross exposure under MAKEFUN_MIN_MEAN_GROSS, or its   REJECTED test_failed
//        invested share under MAKEFUN_MIN_INVESTED_SHARE (the floors)
//   4. t = (Δ̂ − c) / SE under the critical value, or no t (an arm with no       REJECTED not_reproduced ("below the
//        variance, the arms alike every hour); c = max(0.10, 0.05 max(Ŝ_head,       improvement bar")
//        0)), SE by path clusters; against a head with |Ŝ_head| past
//        MAKEFUN_FAR_HEAD_SHARPE the critical value at least MAKEFUN_FAR_CRITICAL_T
//   5. Δ̂ not above 0 at 2x costs; or the candidate's turnover past 1.5x the      REJECTED test_failed
//        head's and the whole test not passing again at 2x costs
//   the tripwire, over an accept: its peek signature (engine.mjs peekSignature   FAULT implausible_gain (not credited:
//     ic_hour, its difference from the head against the hour each book earns)      the desk holds it for a person)
//     past MAKEFUN_PEEK_IC: no causal change can see the hour it earns, so this
//     is the mark of an escape that read the hidden input. Δ̂ and the
//     candidate's own Sharpe ratio are never held
//   else ACCEPTED, dedup_key `change:<32 hex>` (dedupKeyOf), measured_class from the shrunk gain (engine.mjs classOf)
//
// THE DEDUP KEY. `change:` and the first 32 hex of the sha256 of JSON.stringify of the sorted [path, sha256] pairs of
// the submission's strategy/ files (sorted by path, code-unit order; sha256 of each file's bytes, the job's blob
// digest). A docs/changes/ note is no part of the change: the same strategy files with another note are the same
// finding, credited once.
//
// THE HOUSE CONSTANTS (DESIGN.md "The constants"), read by this stage alone, each a decimal and none below the bar
// the campaign pins (CONSTANTS: a constant may only tighten it; one off its grammar or under its floor is FAULT
// verify_fault):
//   MAKEFUN_CRITICAL_T          the critical value, never under CALIBRATED_CRITICAL 4.25 (Student's t at 1 − 1e-4
//                               one-sided with 255 degrees of freedom is 3.77; the calibration raised it, CALIBRATION.md);
//                               unset, the greater of 4.25 and that t at K − 1 degrees of freedom
//   MAKEFUN_FAR_HEAD_SHARPE     the |Ŝ_head| past which the head is far from 0, 25 (only lowered)
//   MAKEFUN_FAR_CRITICAL_T      the least critical value against a far head, 6.5
//   MAKEFUN_MARGIN_FLOOR        c's floor, 0.10                  MAKEFUN_MARGIN_SHARE   c's share of max(Ŝ_head, 0), 0.05
//   MAKEFUN_MIN_MEAN_GROSS      0.5                              MAKEFUN_MIN_INVESTED_SHARE  0.5
//   MAKEFUN_SHRINK_TAU          τ of the shrunk gain, 0.25
//   MAKEFUN_PEEK_IC             the tripwire on an accept's peek signature, 0.15 (in (0, 1])
//
// It prints exactly two machine lines, MANIFEST then VERDICT, and exits 0 ACCEPTED, 1 REJECTED, 3 FAULT; everything
// else goes to stderr. The MANIFEST names the markets (version, generator and prior digests, the layout, the trees,
// the digest of the paths' digests), the constants as read, the scope, the gate, each arm's books' digest, and once
// the run is judged the figures: per arm (and per arm at 2x costs) the Sharpe ratio over all scored hours, mean gross
// exposure, invested share, turnover, cost per path and the per-path Sharpe's spread; the floors; the test (Δ̂, SE,
// t, ρ, the margin, the critical value, its degrees of freedom, whether the head was far); the costs; the peek
// signature against its tripwire; the shrunk gain and the class.

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ALPHA, booksIssue, COST_STRESS, FAR_CRITICAL, FAR_HEAD_SHARPE, judgePaths, MAX_TURNOVER_RATIO, studentTQuantile } from './engine.mjs';
import { pathMatches } from './gate/globs.mjs';
import { RESULT_SCHEMA as RUN_SCHEMA, RUNS, targetsDigest } from './run.mjs';
import { generatePaths, readStageTwoSynthetic, STRATEGY_DIR, TREE_RUN_DIGEST, treeDigest, treePairsOf } from './synthetic.mjs';

export const MANIFEST_SCHEMA = 'sharpe-climb/verify/v2';
/** The paths a submission may change (campaign.yaml allowed_paths says the same to the desk). */
export const SCOPE_GLOBS = Object.freeze(['strategy/**/*.js', 'docs/changes/*.md']);
/** The strategy's files: what a change is, for its dedup key. */
export const STRATEGY_GLOB = 'strategy/**/*.js';
/** The classes this stage prints: the campaign's reason_classes must declare them. */
export const REASON_CLASSES = Object.freeze({
  rejected: Object.freeze(['out_of_scope', 'policy_violation', 'wrong_output', 'test_failed', 'not_reproduced']),
  fault: Object.freeze(['verify_fault', 'implausible_gain']),
});
export const DEDUP_PREFIX = 'change:';
/** The image's own /base: this repository, the directory above tools/. */
export const BASE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** The one-sided normal quantile at 1 − 1e-4 (Student's t is above it at any df). */
export const NORMAL_CRITICAL = 3.719;
/** The critical value the calibration set (CALIBRATION.md "The third design"): every planted null family's resampled
 *  false-accept rate held 1 in 10,000 at its 95% bound there, and at none lower on the grid. No check runs under it. */
export const CALIBRATED_CRITICAL = 4.25;

/** Each house constant: its default (null: computed from the layout) and the least value the campaign's bar allows. */
export const CONSTANTS = Object.freeze({
  MAKEFUN_CRITICAL_T: { key: 'critical', def: null, min: CALIBRATED_CRITICAL },
  MAKEFUN_FAR_HEAD_SHARPE: { key: 'far_sharpe', def: String(FAR_HEAD_SHARPE), min: 0, open: true, max: FAR_HEAD_SHARPE },
  MAKEFUN_FAR_CRITICAL_T: { key: 'far_critical', def: String(FAR_CRITICAL), min: FAR_CRITICAL },
  MAKEFUN_MARGIN_FLOOR: { key: 'margin_floor', def: '0.10', min: 0.1 },
  MAKEFUN_MARGIN_SHARE: { key: 'margin_share', def: '0.05', min: 0.05 },
  MAKEFUN_MIN_MEAN_GROSS: { key: 'min_mean_gross', def: '0.5', min: 0.5, max: 1 },
  MAKEFUN_MIN_INVESTED_SHARE: { key: 'min_invested_share', def: '0.5', min: 0.5, max: 1 },
  MAKEFUN_SHRINK_TAU: { key: 'tau', def: '0.25', min: 0, open: true },
  MAKEFUN_PEEK_IC: { key: 'peek_ic', def: '0.15', min: 0, open: true, max: 1 },
});

const EXIT = { ACCEPTED: 0, REJECTED: 1, FAULT: 3 };
const SHA_RE = /^[0-9a-f]{64}$/;
const DECIMAL_RE = /^(?:0|[1-9][0-9]{0,5})(?:\.[0-9]{1,6})?$/;
const PATH_SEGMENT_RE = /^[A-Za-z0-9._@+=,-]+$/;
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const messageOf = (e) => (e instanceof Error ? e.message : String(e));

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** A JSON file's value and its bytes' sha256. Throws when it cannot be read or parsed. */
export function readJson(path) {
  const bytes = readFileSync(path);
  return { value: JSON.parse(bytes.toString('utf8')), sha256: sha256(bytes) };
}

/** A figure for a sentence: four decimals, or `none`. */
export function fmt(x) {
  if (x === null || x === undefined || Number.isNaN(x)) return 'none';
  if (!Number.isFinite(x)) return x > 0 ? 'unbounded' : '-unbounded';
  return String(Number(x.toFixed(4)));
}

/** A finite number, or null (JSON has no Infinity or NaN). */
const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);

/**
 * The house constants (the header) for a check of `paths` paths: {constants} with every value a number, or {issue}
 * naming the first one off its grammar or under the campaign's bar.
 */
export function constantsOf(env, paths) {
  const out = {};
  for (const [name, spec] of Object.entries(CONSTANTS)) {
    const text = env[name];
    if (text === undefined || text === '') {
      out[spec.key] = spec.def === null ? null : Number(spec.def);
      continue;
    }
    const shown = JSON.stringify(String(text).slice(0, 20));
    if (typeof text !== 'string' || !DECIMAL_RE.test(text)) return { issue: `${name} is no decimal (${shown})` };
    const v = Number(text);
    if (spec.open ? !(v > spec.min) : v < spec.min) return { issue: `${name} is ${text}, ${spec.open ? 'not above' : 'under'} ${spec.min}: the campaign's bar is never loosened` };
    if (spec.max !== undefined && v > spec.max) return { issue: `${name} is ${text}, above ${spec.max}: the campaign's bar is never loosened` };
    out[spec.key] = v;
  }
  if (out.critical === null) out.critical = Math.max(CALIBRATED_CRITICAL, studentTQuantile(1 - ALPHA, paths - 1));
  return { constants: out };
}

/** Whether `path` is a relative path of plain segments, as the desk takes a submitted path. */
export function isRelPath(path) {
  return typeof path === 'string' && path.length > 0 && path.length <= 255 && path.split('/').every((s) => PATH_SEGMENT_RE.test(s) && s !== '.' && s !== '..');
}

/**
 * The submission from job.submission.files, each file under `filesDir` held to its digest and size: {files: [{path,
 * sha256}] sorted by path} or {issue} (FAULT verify_fault).
 */
export function submittedOf(job, filesDir) {
  const list = job?.submission?.files;
  if (!Array.isArray(list) || list.length === 0) return { issue: "the job hands no submission's files (verify_reads: files)" };
  const files = [];
  for (const f of list) {
    if (!isObject(f) || !isRelPath(f.path) || typeof f.sha256 !== 'string' || !SHA_RE.test(f.sha256) || !Number.isSafeInteger(f.bytes)) return { issue: 'a submitted file of the job is off its shape' };
    let bytes;
    try {
      bytes = lstatSync(join(filesDir, f.path)).isFile() ? readFileSync(join(filesDir, f.path)) : null;
    } catch {
      bytes = null;
    }
    if (bytes === null || bytes.length !== f.bytes || sha256(bytes) !== f.sha256) return { issue: `submitted file ${f.path} is not the bytes the job names` };
    files.push({ path: f.path, sha256: f.sha256 });
  }
  if (new Set(files.map((f) => f.path)).size !== files.length) return { issue: 'the job names a submitted path twice' };
  return { files: files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) };
}

/** The dedup key of a change (the header): its strategy files' sorted [path, sha256] pairs, hashed. */
export function dedupKeyOf(files) {
  const pairs = files.filter((f) => pathMatches(f.path, [STRATEGY_GLOB])).map((f) => [f.path, f.sha256]);
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return `${DEDUP_PREFIX}${sha256(Buffer.from(JSON.stringify(pairs), 'utf8')).slice(0, 32)}`;
}

/** The submitted paths outside SCOPE_GLOBS. */
export function outOfScope(paths) {
  return paths.filter((p) => !pathMatches(p, SCOPE_GLOBS));
}

/** The head's tree this stage reads: /input/head when the check is pinned to a staged head, else the image's /base. */
export function headDirOf(input, base) {
  return existsSync(join(input, 'head')) ? join(input, 'head') : base;
}

/**
 * A check's two trees (tools/synthetic.mjs): the head's strategy/ files, and those with the submission's strategy/
 * files laid over them. {trees: {candidate, head}} or {issue} (FAULT verify_fault: the head is the house's).
 */
export function checkTreesOf(headDir, files) {
  const h = treePairsOf(join(headDir, STRATEGY_DIR));
  if (h.issue) return { issue: `the head's tree: ${h.issue}` };
  const merged = new Map(h.pairs);
  for (const f of files) if (f.path.startsWith(`${STRATEGY_DIR}/`)) merged.set(f.path, f.sha256);
  return { trees: { candidate: treeDigest([...merged]), head: treeDigest(h.pairs) } };
}

/** The scratch under $MAKEFUN_OUTPUT_DIR (the desk's /output), or a temp dir on a local run. */
export function scratchDir(output, name) {
  if (output === undefined) return mkdtempSync(join(tmpdir(), `sharpe-climb-${name}-`));
  const dir = join(output, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * The check's synthetic version (the header's THE MARKETS) and the constants for its layout: the expect read, its
 * generator held to its digest and loaded. {s, k} or {issue} (FAULT verify_fault).
 */
export async function readSynthetic({ input, env, output, manifest }) {
  let expect;
  try {
    expect = readJson(join(input, 'expect.json')).value;
  } catch (e) {
    return { issue: `the expect cannot be read: ${messageOf(e)}` };
  }
  const r = await readStageTwoSynthetic(expect, scratchDir(output, 'gen'));
  if (r.issue) return { issue: r.issue };
  const s = r.synthetic;
  const c = constantsOf(env, s.layout.paths);
  if (c.issue) return { issue: c.issue };
  manifest.constants = c.constants;
  manifest.synthetic = { version: s.version, gen_sha256: s.gen_sha256, prior_sha256: s.prior_sha256, prior_version: s.prior.version, layout: s.layout, candidate_tree: null, head_tree: null, paths_sha256: null };
  return { s, k: c.constants };
}

/** Every path of the check, generated for its trees: {paths: [{market, digest}]} or {issue} (FAULT verify_fault). */
export function generateFor(s, trees, manifest) {
  let paths;
  try {
    paths = generatePaths(s, trees);
  } catch (e) {
    return { issue: `the generator failed: ${messageOf(e)}` };
  }
  Object.assign(manifest.synthetic, { candidate_tree: trees.candidate, head_tree: trees.head, paths_sha256: sha256(JSON.stringify(paths.map((p) => p.digest))) });
  return { paths };
}

/**
 * Stage one's result at export/<result_path>, held to this stage's markets: {result, sha256} or {issue} (FAULT
 * verify_fault). It is read for its arms alone; `mode` is the run this stage judges ('check' or 'tree').
 */
export function readResult(input, job, markets, mode) {
  let read;
  try {
    read = readJson(join(input, 'export', String(job?.result_path ?? 'result.json')));
  } catch (e) {
    return { issue: `stage one's result cannot be read: ${messageOf(e)}` };
  }
  const r = read.value;
  if (!isObject(r) || r.schema !== RUN_SCHEMA || r.mode !== mode || !isObject(r.arms)) return { issue: `stage one's result is not a ${RUN_SCHEMA} ${mode} run` };
  if (!isObject(r.synthetic)) return { issue: "stage one's result names no markets" };
  if (typeof r.synthetic.issue === 'string') return { issue: `stage one could not make the markets: ${r.synthetic.issue.slice(0, 500)}` };
  const { s, paths, trees } = markets;
  const y = r.synthetic;
  if (y.version !== s.version || y.gen_sha256 !== s.gen_sha256 || y.prior_sha256 !== s.prior_sha256 || JSON.stringify(y.layout) !== JSON.stringify(s.layout)) return { issue: "stage one's result names another synthetic version, generator, prior or layout than the check's" };
  if (y.candidate_tree !== trees.candidate || y.head_tree !== trees.head) return { issue: "stage one's result names other trees than the check's: its paths were seeded off the check's" };
  if (!Array.isArray(y.paths) || y.paths.length !== paths.length) return { issue: `stage one's result does not name the check's ${paths.length} paths` };
  const off = paths.findIndex((p, i) => y.paths[i] !== p.digest);
  if (off >= 0) return { issue: `stage one's path ${off} is not the bars this stage generates for it` };
  return { result: r, sha256: read.sha256 };
}

/** Why an `ok` arm's books are off their shape (one array a scored hour a path, the runs alike), or null. */
export function armShapeIssue(arm, markets) {
  const b = arm.books;
  if (!Array.isArray(b) || b.length !== markets.length) return `its books are not one list per path (${markets.length})`;
  for (let p = 0; p < b.length; p++) {
    const issue = booksIssue(markets[p], b[p]);
    if (issue !== null) return `path ${p}: ${issue}`;
  }
  const digest = targetsDigest(b);
  if (arm.books_sha256 !== digest) return 'its books do not hash to its books_sha256';
  if (!Array.isArray(arm.runs) || arm.runs.length !== RUNS || !arm.runs.every((r) => isObject(r) && r.ok === true && r.books_sha256 === digest && r.answers_sha256 === arm.answers_sha256)) return `its ${RUNS} runs do not each end ok on its answers' digest`;
  return null;
}

const failureText = (arm) => {
  const f = isObject(arm.failure) ? arm.failure : {};
  const kind = typeof f.kind === 'string' ? f.kind : arm.status;
  const at = Number.isSafeInteger(f.path) ? ` at path ${f.path}${Number.isSafeInteger(f.hour) ? ` hour ${f.hour}` : ''}` : '';
  const detail = typeof f.detail === 'string' && f.detail.length > 0 ? `: ${f.detail.slice(0, 500)}` : '';
  return `${kind}${at}${detail}`;
};

/**
 * One arm of stage one's result judged (the header's step 2): {books} for an arm whose answers stand, else {fault}
 * (the house's) or {reject} (the arm's own, `own` naming whose: 'candidate' or 'tree').
 */
export function armOf(arm, markets, name, own) {
  if (!isObject(arm)) return { fault: `stage one's result has no ${name} arm` };
  if (arm.blame === 'house') return { fault: `the ${name} arm failed on the house's side (${failureText(arm)})` };
  if (arm.status === 'ok') {
    const issue = armShapeIssue(arm, markets);
    if (issue === null) return { books: arm.books, digest: arm.books_sha256 };
    return own === null ? { fault: `the ${name} arm's books are off their shape: ${issue}` } : { reject: `the ${name} arm's books are off their shape: ${issue}` };
  }
  if (arm.status !== 'failed' && arm.status !== 'nondeterministic') return { fault: `the ${name} arm's status is off its shape` };
  if (own === null || arm.blame !== own) return { fault: `the ${name} arm did not run whole (${failureText(arm)})` };
  const what = arm.status === 'nondeterministic' ? 'answered differently between its two runs' : 'did not run whole';
  return { reject: `the ${name} ${what} (${failureText(arm)})` };
}

/** The figures of one arm (engine.mjs armFigures) the MANIFEST names. */
export function armFiguresOf(a) {
  return { sharpe: num(a.sharpe), mean_gross: num(a.mean_gross), invested_share: num(a.invested_share), turnover: num(a.turnover), cost_per_path: num(a.cost_per_path), path_sharpe: { p10: num(a.path_sharpe.p10), median: num(a.path_sharpe.median), p90: num(a.path_sharpe.p90) } };
}

const testFigures = (t) => ({ delta: num(t.delta), se: num(t.se), t: num(t.t), rho: num(t.rho), margin: num(t.margin), critical: num(t.critical), far: t.far, df: t.df, paths: t.paths, hours: t.hours, sharpe_candidate: num(t.sharpe_candidate), sharpe_head: num(t.sharpe_head), accept: t.accept, issue: t.issue });

/** The MANIFEST's figures of engine.mjs judgePaths's answer `j` under constants `k`. */
export function figuresOf(j, k) {
  return {
    head: armFiguresOf(j.arms.head),
    candidate: armFiguresOf(j.arms.candidate),
    head_stress: armFiguresOf(j.arms.head_stress),
    candidate_stress: armFiguresOf(j.arms.candidate_stress),
    floors: { mean_gross: num(j.floors.mean_gross), invested_share: num(j.floors.invested_share), min_mean_gross: k.min_mean_gross, min_invested_share: k.min_invested_share, pass: j.floors.pass },
    test: testFigures(j.test),
    costs: { multiplier: COST_STRESS, delta_stress: num(j.costs.delta_stress), turnover_ratio: num(j.costs.turnover_ratio), max_turnover_ratio: MAX_TURNOVER_RATIO, retest: j.costs.retest, stressed: testFigures(j.costs.stressed), pass: j.costs.pass },
    peek: { ic_hour: num(j.peek.ic_hour), ic_day: num(j.peek.ic_day), hit_rate: num(j.peek.hit_rate), hit_hours: j.peek.hit_hours, tripwire: k.peek_ic },
    shrunk: num(j.shrunk),
    tau: k.tau,
    class: j.class,
  };
}

const pct = (x) => `${fmt(x * 100)}%`;

/** The engine options of the constants `k`. */
export const judgeOptions = (k) => ({ critical: k.critical, farSharpe: k.far_sharpe, farCritical: k.far_critical, marginFloor: k.margin_floor, marginShare: k.margin_share, minMeanGross: k.min_mean_gross, minInvestedShare: k.min_invested_share, tau: k.tau });

/**
 * The bar (the header's steps 3 to 5 and the tripwire) over both arms' books on every path: {figures, verdict}. `k`
 * the constants (constantsOf), `key` the change's dedup key.
 */
export function judgeBar(markets, head, candidate, k, key) {
  const j = judgePaths(markets, head, candidate, judgeOptions(k));
  const figures = figuresOf(j, k);
  const out = (outcome, reason_class, detail, extra = {}) => ({ figures, verdict: { outcome, reason_class, detail, ...extra } });
  const t = j.test;
  const sharpes = `candidate ${fmt(t.sharpe_candidate)}, head ${fmt(t.sharpe_head)}, annualised over ${t.paths} paths of ${markets[0].window} scored hours`;
  if (j.failed === 'floors') {
    return out('REJECTED', 'test_failed', `the candidate's mean gross exposure is ${fmt(j.floors.mean_gross)} and it is invested on ${pct(j.floors.invested_share)} of the ${t.hours} scored hours: the floors are a mean gross of at least ${k.min_mean_gross} and invested on at least ${pct(k.min_invested_share)} of the hours`);
  }
  if (j.failed === 'test') {
    const far = t.far ? ` (at least ${k.far_critical}: the head's |Sharpe| is past ${k.far_sharpe}, where the test's size needs more)` : '';
    const why = t.t === null ? `no t: ${t.issue}` : `t = (Δ̂ ${fmt(t.delta)} − c ${fmt(t.margin)}) / SE ${fmt(t.se)} = ${fmt(t.t)}, under the critical value ${fmt(t.critical)}${far}`;
    return out('REJECTED', 'not_reproduced', `below the improvement bar: ${why} (Sharpe ${sharpes}; ρ ${fmt(t.rho)})`);
  }
  if (j.failed === 'costs') {
    const s = j.costs.stressed;
    const why = !(j.costs.delta_stress > 0)
      ? `at ${COST_STRESS}x costs the gain is ${fmt(j.costs.delta_stress)}, not above 0`
      : `the candidate trades ${fmt(j.costs.turnover_ratio)}x the head's turnover, past ${MAX_TURNOVER_RATIO}x, and at ${COST_STRESS}x costs the test does not pass again (t ${fmt(s.t)}, critical ${fmt(s.critical)})`;
    return out('REJECTED', 'test_failed', `the gain does not survive the cost check: ${why}`);
  }
  const ic = j.peek.ic_hour;
  if (ic !== null && ic > k.peek_ic) {
    return out('FAULT', 'implausible_gain', `an accept past the tripwire: its peek signature is ${fmt(ic)}, past ${k.peek_ic}: its difference from the head correlates with the very hour each book earns (hit rate ${pct(j.peek.hit_rate ?? 0)} of ${j.peek.hit_hours} hours), as no causal change can (Δ̂ ${fmt(t.delta)}, head ${fmt(t.sharpe_head)}; SE ${fmt(t.se)}, t ${fmt(t.t)}). Not credited: a stage-one escape that read the hidden markets is the likelier story, held for a person`);
  }
  return out('ACCEPTED', null, `${key} raises the Sharpe ratio by Δ̂ ${fmt(t.delta)} (${sharpes}) at t ${fmt(t.t)} >= ${fmt(t.critical)} (c ${fmt(t.margin)}, SE ${fmt(t.se)}, ρ ${fmt(t.rho)}), its shrunk gain ${fmt(j.shrunk)} (${j.class}); over the floors, its gain above 0 at ${COST_STRESS}x costs, the gate clean`, { dedup_key: key, measured_class: j.class });
}

/**
 * The static gate over the merged tree: {g} or {issue} when it could not run (FAULT verify_fault). `gate` is
 * gate/gate.mjs runGate unless handed one, loaded only when first needed.
 */
export async function gateOf({ input, base, output, gate, files, lint, audit }) {
  const headDir = headDirOf(input, base);
  audit.head = headDir === base ? 'image' : 'staged';
  const runGate = gate ?? (await import('./gate/gate.mjs')).runGate;
  try {
    return { g: await runGate({ headDir, filesDir: join(input, 'files'), submitted: files, scratch: scratchDir(output, 'gate'), lint }) };
  } catch (e) {
    process.stderr.write(`verify: the gate: ${e instanceof Error ? e.stack : String(e)}\n`);
    return { issue: `the static gate could not run: ${messageOf(e)}` };
  }
}

const listed = (items, max = 5) => (items.length <= max ? items.join('; ') : `${items.slice(0, max).join('; ')} and ${items.length - max} more`);

/** The job this stage reads: {job} or {issue}. */
export function readJob(input) {
  try {
    return { job: readJson(join(input, 'job.json')).value };
  } catch (e) {
    return { issue: `the job cannot be read: ${messageOf(e)}` };
  }
}

/**
 * The verdict of one check (the header), as data: {manifest, verdict}. `input`, `base`, `output` the three directories,
 * `env` the house constants, `gate` the static gate (gate/gate.mjs runGate, loaded when first needed).
 */
export async function runVerify({ input, base = BASE, output, env = process.env, gate }) {
  const manifest = { schema: MANIFEST_SCHEMA, synthetic: null, constants: null, scope: null, gate: null, run: null, figures: null, audit: {} };
  const done = (outcome, reason_class, detail, extra = {}) => ({ manifest, verdict: { outcome, reason_class, detail, ...extra } });
  const j = readJob(input);
  if (j.issue) return done('FAULT', 'verify_fault', j.issue);
  const { job } = j;
  if (isObject(job.cases)) manifest.audit.cases = { version: job.cases.version ?? null };
  const s = submittedOf(job, join(input, 'files'));
  if (s.issue) return done('FAULT', 'verify_fault', s.issue);
  const m = await readSynthetic({ input, env, output, manifest });
  if (m.issue) return done('FAULT', 'verify_fault', m.issue);
  const paths = s.files.map((f) => f.path);
  const outside = outOfScope(paths);
  manifest.scope = { files: paths.length, strategy_files: paths.filter((p) => pathMatches(p, [STRATEGY_GLOB])).length, outside: outside.length };
  if (outside.length > 0) return done('REJECTED', 'out_of_scope', `submitted path(s) outside ${SCOPE_GLOBS.join(' and ')}: ${listed(outside)}`);

  const gr = await gateOf({ input, base, output, gate, files: paths, lint: 'submitted', audit: manifest.audit });
  if (gr.issue) return done('FAULT', 'verify_fault', gr.issue);
  manifest.gate = gr.g;
  if (!gr.g.ok) return done('REJECTED', 'policy_violation', `the static gate refuses the change: ${listed(gr.g.failures)}`);

  const ct = checkTreesOf(headDirOf(input, base), s.files);
  if (ct.issue) return done('FAULT', 'verify_fault', ct.issue);
  const g = generateFor(m.s, ct.trees, manifest);
  if (g.issue) return done('FAULT', 'verify_fault', g.issue);
  const markets = g.paths.map((p) => p.market);
  const rr = readResult(input, job, { s: m.s, paths: g.paths, trees: ct.trees }, 'check');
  if (rr.issue) return done('FAULT', 'verify_fault', rr.issue);
  manifest.audit.result_sha256 = rr.sha256;
  if (rr.result.fault !== null && rr.result.fault !== undefined) return done('FAULT', 'verify_fault', `stage one names a fault of the house's (${String(rr.result.fault).slice(0, 80)}): ${['head', 'candidate'].map((a) => (isObject(rr.result.arms[a]) ? `${a} ${failureText(rr.result.arms[a])}` : `${a} absent`)).join('; ')}`);
  const head = armOf(rr.result.arms.head, markets, 'head', null);
  if (head.fault) return done('FAULT', 'verify_fault', head.fault);
  const cand = armOf(rr.result.arms.candidate, markets, 'candidate', 'candidate');
  if (cand.fault) return done('FAULT', 'verify_fault', cand.fault);
  manifest.run = { head: head.digest, candidate: cand.digest ?? null };
  if (cand.reject) return done('REJECTED', 'wrong_output', cand.reject);

  const b = judgeBar(markets, head.books, cand.books, m.k, dedupKeyOf(s.files));
  manifest.figures = b.figures;
  const { outcome, reason_class, detail, ...extra } = b.verdict;
  return done(outcome, reason_class, detail, extra);
}

/** The trees a whole-tree run's paths are seeded with (tools/synthetic.mjs TREE_RUN_DIGEST, both). */
export const TREE_RUN_TREES = Object.freeze({ candidate: TREE_RUN_DIGEST, head: TREE_RUN_DIGEST });

/**
 * Runs `body` with the process's stdout sent to stderr (a tool's stray line would break the strict machine lines),
 * then prints MANIFEST and VERDICT on the real stdout and sets the exit code.
 */
export async function asVerifier(name, body) {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => process.stderr.write(chunk, ...rest);
  let out;
  try {
    out = await body();
  } catch (e) {
    // A verifier that exits without its lines is the desk's FAULT checker_fault: free, and visible to the house.
    process.stderr.write(`${name}: ${e instanceof Error ? e.stack : String(e)}\n`);
    process.exitCode = 3;
    return;
  }
  write(`MANIFEST ${JSON.stringify(out.manifest)}\nVERDICT ${JSON.stringify(out.verdict)}\n`);
  process.exitCode = EXIT[out.verdict.outcome];
}

/** The check's scratch: $MAKEFUN_OUTPUT_DIR, else /output when there is one, else none (a temp dir per use). */
export function outputDir() {
  return process.env.MAKEFUN_OUTPUT_DIR ?? (existsSync('/output') ? '/output' : undefined);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await asVerifier('verify', () => runVerify({ input: process.env.MAKEFUN_INPUT_DIR ?? '/input', output: outputDir() }));
}
