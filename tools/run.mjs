// Stage one of a check (DESIGN.md "The check"; the campaign's run_cmd, `node tools/run.mjs`, run in the working tree:
// the staged head with the submission laid over it). It is house code; both strategies are data. It never decides:
// it records what each arm answered, and stage two (tools/verify.mjs) generates the same markets again, recomputes
// every figure from those answers, and judges.
//
//   node tools/run.mjs [--synthetic <dir>] [--head <dir>] [--strategy <dir>] [--out <file>] [--tree]
//                      [--hour-ms <n>] [--load-ms <n>] [--run-ms <n>]
//
// THE MARKETS (tools/synthetic.mjs) are generated here, from the house's hidden input at
// $MAKEFUN_INPUT_DIR/private/synthetic/v<N>/ (the desk's case store: the generator, its prior, the version's key and
// the layout, K paths of W warm-up and N scored hours). Path p is seeded HMAC(key, candidate tree || head tree || p),
// the trees the digests of ./strategy and the head's strategy/; a whole-tree run seeds with TREE_RUN_DIGEST. None of
// it is ever in a strategy's process: the child reads only its strategy directory.
//
// THE ARMS. A check runs two, each twice, one run at a time, in this order: head, head, candidate, candidate.
//   - head       /base/strategy (--head): the staged head, read-only, as the house staged it;
//   - candidate  ./strategy (--strategy): the merged tree's, the submission's files over the head.
// A tree run (--tree, the whole-tree check) runs one arm, `head`, from ./strategy: there the working tree is the tree
// under check. The head's two runs end before any candidate code is loaded, in another process, so nothing a candidate
// does reaches the head's answers.
//
// ONE RUN is one child process, tools/host.mjs (its header: node's permission model reading only the strategy
// directory and host.mjs, no write, child process, worker, addon or WASI; the strategy in a vm context with code
// generation from strings and wasm off; only strings cross), over every path in order: before each, `#path <p>`, on
// which the child makes a fresh context and loads the strategy anew, so paths stay independent. LOCK-STEP: the runner
// writes hour k's JSON (engine.mjs hourAt) as one line, waits for that hour's answer, reads it against the contract
// (engine.mjs readTargets), and only then writes hour k + 1. So no later hour is ever in the child's memory or in a
// pipe it can read.
//
// THE BUDGETS, every one inside the untrusted seat's 900 s wall (validators/command config.ts COMMAND_LIMITS):
//   - load_ms  a path's load: the modules' evaluation and createStrategy() (10 s);
//   - hour_ms  one hour's answer, from its line written to its answer read (2 s);
//   - run_ms   one run, start to last answer of the last path (180 s); four runs at most 720 s.
// The child's vm stops the strategy at load_ms or hour_ms; the runner kills the child (SIGKILL) GRACE_MS past either,
// and at run_ms, whatever the child is doing.
//
// THE BLAME. A run fails on its first of: `load` (a module refused or threw, no createStrategy, or it did not return
// {onBar}), `threw` (onBar threw), `off_shape` (an answer off the contract), `timeout` (load_ms or hour_ms), `budget`
// (run_ms), `crashed` (the process ended early: a kill, its memory, an exit), `protocol` (a line off the protocol), and
// two that are never the strategy's: `setup` (host.mjs found the permission model off or granting more, before any
// strategy code loaded) and `spawn` (the process could not start). An arm whose runs both finished but answered
// differently at some path and hour is `nondeterministic`. A failed or nondeterministic arm's blame is:
//   - `house` for the head arm, and for any arm failing `setup` or `spawn`: stage two answers FAULT verify_fault;
//   - `candidate` for the candidate arm: stage two refuses the submission;
//   - `tree` for a tree run's one arm: the tree's refusal.
// It exits 0 once result.json is written, whatever the arms did (a refusal is stage two's to print, and only a 0 lets
// it run); 1 when result.json cannot be written; 2 on bad arguments.
//
// RESULT ($MAKEFUN_OUTPUT_DIR/result.json, the desk's /output; --out):
//   {schema: makefun/sharpe-climb-run/v2, mode: check | tree, node, budgets: {hour_ms, load_ms, run_ms},
//    synthetic: {version, gen_sha256, prior_sha256, prior_version, layout, candidate_tree, head_tree, paths: [the
//                sha256 of each path's bars, gen.mjs marketDigest], issue},
//    arms: {head, candidate (check only)}, fault: 'verify_fault' | null}
// with each arm
//   {strategy, status: ok | failed | nondeterministic, blame, failure: {kind, path, hour, detail} | null,
//    books: [[[micro-weight per symbol] per scored hour] per path] | null, books_sha256, answers_sha256,
//    runs: [{ok, paths, hours, failure, answers_sha256, books_sha256, max_load_ms, wall_ms, max_hour_ms}, ...]}
// `books` are the quantised answers each scored hour holds (engine.mjs booksOf: the answers after hours W - 1 to
// H - 2 of each path), only on an `ok` arm; books_sha256 is sha256 of JSON.stringify(books), answers_sha256 the same
// of every answer of every hour (what the two runs are held equal on). `synthetic.issue` names why the markets could
// not be made (no arm runs then, and `fault` is verify_fault: they are the house's).

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { booksOf, hourAt, readTargets } from './engine.mjs';
import { MAX_ANSWER_BYTES, PATH_LINE } from './host.mjs';
import { generatePaths, readStageOneSynthetic, syntheticInfo, TREE_RUN_DIGEST, treeDigest, treePairsOf } from './synthetic.mjs';

export const RESULT_SCHEMA = 'makefun/sharpe-climb-run/v2';
export const DEFAULT_BUDGETS = Object.freeze({ hour_ms: 2000, load_ms: 10000, run_ms: 180000 });
/** How long past the child's own vm timeout the runner waits before it kills the child. */
export const GRACE_MS = 1000;
/** Each arm's runs. */
export const RUNS = 2;
/** The child's heap: two of them never run at once, and the seat has 4 GiB. */
export const HOST_HEAP_MB = 1024;
export const HOST = fileURLToPath(new URL('./host.mjs', import.meta.url));
/** The longest stdout line the runner reads from a child: an answer of MAX_ANSWER_BYTES, escaped, and its envelope. */
export const MAX_LINE = 2 * MAX_ANSWER_BYTES + 4096;
/** The first bytes of a child's stderr kept for a crash's detail: node and V8 say why first. */
const STDERR_HEAD = 2048;
const MAX_DETAIL = 1000;
const HOUSE_KINDS = new Set(['setup', 'spawn']);
// The error kinds a child may send in each phase. `setup` is believed only before its first line, the hello it sends
// before any strategy code loads: after that the strategy's code is in the process and could have written it.
const ERROR_KINDS = Object.freeze({ hello: ['setup'], load: ['load', 'timeout'], hour: ['threw', 'off_shape', 'timeout', 'protocol'] });

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const clip = (s) => (s.length > MAX_DETAIL ? `${s.slice(0, MAX_DETAIL)}…` : s);
const ms = (t) => Math.round(t * 10) / 10;

/** sha256 of answers or books: JSON.stringify of the micro-weight arrays. */
export function targetsDigest(targets) {
  return sha256(JSON.stringify(targets));
}

/** The permission flags a strategy's child process starts with: reads of its directory and host.mjs alone. */
export function permissionFlags(strategyDir, host = HOST) {
  return ['--permission', `--allow-fs-read=${strategyDir}`, `--allow-fs-read=${host}`];
}

/** The child's whole argv after the node binary. */
export function hostArgv(strategyDir, budgets = DEFAULT_BUDGETS, host = HOST) {
  return [...permissionFlags(strategyDir, host), '--experimental-vm-modules', '--disable-warning=ExperimentalWarning', `--max-old-space-size=${HOST_HEAP_MB}`, host, strategyDir, String(budgets.hour_ms), String(budgets.load_ms)];
}

/** Every hour's line of one path as the child reads it: engine.mjs hourAt's JSON and a newline. */
export function hourLines(market) {
  return Array.from({ length: market.hours }, (_, k) => `${JSON.stringify(hourAt(market, k))}\n`);
}

/**
 * One run of the strategy at `dir` over every path, in its own child process, in lock-step. `paths` are [{market,
 * lines}] (lines hourLines(market)). Resolves (never rejects) to {ok, paths, hours, failure: {kind, path, hour, detail}
 * | null, answers: [micro-weight arrays per hour] per path | null, answers_sha256, max_load_ms, wall_ms, max_hour_ms}.
 */
export function runStrategy(dir, paths, { budgets = DEFAULT_BUDGETS, host = HOST } = {}) {
  const started = performance.now();
  const deadline = started + budgets.run_ms;
  const answers = [];
  let current = [];
  let maxLoadMs = 0;
  let maxHourMs = 0;
  let hoursDone = 0;
  let real;

  function finish(failure) {
    const ok = failure === null;
    return {
      ok,
      paths: answers.length,
      hours: hoursDone,
      failure,
      answers: ok ? answers : null,
      answers_sha256: ok ? targetsDigest(answers) : null,
      max_load_ms: ms(maxLoadMs),
      wall_ms: ms(performance.now() - started),
      max_hour_ms: ms(maxHourMs),
    };
  }

  try {
    real = realpathSync(dir);
  } catch {
    return Promise.resolve(finish({ kind: 'load', path: null, hour: null, detail: `no strategy directory at ${dir}` }));
  }

  return new Promise((resolveRun) => {
    let child;
    try {
      child = spawn(process.execPath, hostArgv(real, budgets, host), { stdio: ['pipe', 'pipe', 'pipe'], env: {} });
    } catch (e) {
      resolveRun(finish({ kind: 'spawn', path: null, hour: null, detail: clip(String(e?.message ?? e)) }));
      return;
    }
    let settled = false;
    let phase = 'hello';
    let p = 0;
    let k = 0;
    let sentAt = 0;
    let timer = null;
    let out = '';
    let err = '';

    const settle = (failure) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      resolveRun(finish(failure));
    };
    const where = () => ({ path: phase === 'hello' ? null : p, hour: phase === 'hour' ? k : null });
    const fail = (kind, detail) => settle({ kind, ...where(), detail: clip(String(detail)) });
    const arm = (budget, kind) => {
      clearTimeout(timer);
      const left = deadline - performance.now();
      const wait = Math.min(budget + GRACE_MS, left);
      const why = wait < budget + GRACE_MS ? 'budget' : kind;
      timer = setTimeout(() => (why === 'budget' ? fail('budget', `the run passed its ${budgets.run_ms} ms budget`) : fail('timeout', phase === 'hour' ? `no answer within ${budgets.hour_ms} ms` : `the strategy did not load within ${budgets.load_ms} ms`)), Math.max(0, wait));
    };
    const sendPath = () => {
      phase = 'load';
      k = 0;
      current = [];
      sentAt = performance.now();
      arm(budgets.load_ms, 'timeout');
      child.stdin.write(`${PATH_LINE}${p}\n`);
    };
    const sendHour = () => {
      phase = 'hour';
      sentAt = performance.now();
      arm(budgets.hour_ms, 'timeout');
      child.stdin.write(paths[p].lines[k]);
    };
    const onLine = (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return fail('protocol', 'a line that is not JSON');
      }
      if (msg === null || typeof msg !== 'object') return fail('protocol', 'a line that is not an object');
      if (msg.error !== undefined) {
        const kind = typeof msg.error?.kind === 'string' ? msg.error.kind : null;
        const detail = typeof msg.error?.detail === 'string' ? msg.error.detail : '';
        if (!ERROR_KINDS[phase]?.includes(kind)) return fail('protocol', `an error ${JSON.stringify(kind)} off the protocol: ${detail}`);
        if (phase !== 'hello' && (msg.path !== p || msg.k !== (phase === 'hour' ? k : null))) return fail('protocol', `an error for path ${msg.path} hour ${msg.k} while ${phase === 'hour' ? `path ${p} hour ${k}` : `path ${p}'s load`} was asked`);
        return fail(kind, detail);
      }
      if (phase === 'hello') {
        if (msg.hello !== true) return fail('protocol', 'the host did not start');
        if (paths.length === 0) return settle(null);
        return sendPath();
      }
      if (phase === 'load') {
        if (msg.ready !== true || msg.path !== p) return fail('protocol', `the strategy did not report path ${p} ready`);
        maxLoadMs = Math.max(maxLoadMs, performance.now() - sentAt);
        return sendHour();
      }
      if (phase !== 'hour' || msg.k !== k || typeof msg.answer !== 'string') return fail('protocol', `an answer off the protocol at path ${p} hour ${k}`);
      maxHourMs = Math.max(maxHourMs, performance.now() - sentAt);
      let value;
      try {
        value = JSON.parse(msg.answer);
      } catch {
        return fail('off_shape', 'the answer is not JSON');
      }
      const read = readTargets(value, paths[p].market.symbols);
      if (read.micro === undefined) return fail('off_shape', read.issue);
      current.push(read.micro);
      hoursDone += 1;
      k += 1;
      // Anything already read past this answer was written before the next line was: off the lock-step.
      if (out.length > 0) return fail('protocol', `output before path ${p} hour ${k} was written`);
      if (k < paths[p].lines.length) return sendHour();
      answers.push(current);
      p += 1;
      if (p === paths.length) return settle(null);
      return sendPath();
    };

    child.on('error', (e) => {
      if (phase === 'hello' && !settled) settle({ kind: 'spawn', path: null, hour: null, detail: clip(String(e?.message ?? e)) });
      else fail('crashed', String(e?.message ?? e));
    });
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (err.length < STDERR_HEAD) err = (err + chunk).slice(0, STDERR_HEAD);
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (settled) return;
      out += chunk;
      let nl;
      while (!settled && (nl = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, nl);
        out = out.slice(nl + 1);
        onLine(line);
      }
      if (!settled && out.length > MAX_LINE) fail('protocol', `a line past ${MAX_LINE} bytes`);
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      const how = signal ? `was killed by ${signal}` : `exited ${code}`;
      const said = err.trim() ? `: ${err.trim()}` : '';
      // Before its hello no strategy code has run: a node that refuses the flags, say, is the house's.
      if (phase === 'hello') fail('setup', `the host process ${how} before it started${said}`);
      else fail('crashed', `the strategy's process ${how}${said}`);
    });
    arm(budgets.load_ms, 'timeout');
  });
}

/** The first [path, hour] two runs' answers differ at, or null. */
export function firstDifference(a, b) {
  for (let p = 0; p < Math.max(a.length, b.length); p++) {
    const x = a[p] ?? [];
    const y = b[p] ?? [];
    for (let k = 0; k < Math.max(x.length, y.length); k++) if (JSON.stringify(x[k]) !== JSON.stringify(y[k])) return [p, k];
  }
  return null;
}

/**
 * An arm from its runs (see the header): ok when every run finished and all answered alike; else failed (the first
 * failed run's failure) or nondeterministic (the first path and hour the runs differ at). `blame` is whose a failure
 * is; `paths` the runs' paths, for the books.
 */
export function armOf(strategy, runs, blame, paths) {
  const summary = runs.map(({ answers, ...rest }) => rest);
  const failed = runs.find((r) => !r.ok);
  if (failed) {
    return { strategy, status: 'failed', blame: HOUSE_KINDS.has(failed.failure.kind) ? 'house' : blame, failure: failed.failure, books: null, books_sha256: null, answers_sha256: null, runs: summary };
  }
  const other = runs.find((r) => r.answers_sha256 !== runs[0].answers_sha256);
  if (other) {
    const [p, k] = firstDifference(runs[0].answers, other.answers) ?? [null, null];
    return { strategy, status: 'nondeterministic', blame, failure: { kind: 'nondeterministic', path: p, hour: k, detail: `its runs answer differently at path ${p}, hour ${k}` }, books: null, books_sha256: null, answers_sha256: null, runs: summary };
  }
  const books = runs[0].answers.map((a, i) => booksOf(paths[i].market, a));
  const booksSha = targetsDigest(books);
  for (const s of summary) s.books_sha256 = booksSha;
  return { strategy, status: 'ok', blame: null, failure: null, books, books_sha256: booksSha, answers_sha256: runs[0].answers_sha256, runs: summary };
}

/** Run one arm RUNS times, one run after the other. */
export async function runArm(dir, paths, blame, options = {}) {
  const runs = [];
  for (let r = 0; r < RUNS; r++) runs.push(await runStrategy(dir, paths, options));
  return armOf(dir, runs, blame, paths);
}

/** The trees' digests of a check (./strategy and the head's), or of a tree run: {trees} or {issue}. */
export function treesOf({ head, strategy, tree }) {
  if (tree) return { trees: { candidate: TREE_RUN_DIGEST, head: TREE_RUN_DIGEST } };
  const c = treePairsOf(strategy);
  if (c.issue) return { issue: `the merged tree: ${c.issue}` };
  const h = treePairsOf(head);
  if (h.issue) return { issue: `the head: ${h.issue}` };
  return { trees: { candidate: treeDigest(c.pairs), head: treeDigest(h.pairs) } };
}

/**
 * Stage one: make the markets, run the arms, and the result (see the header). options {synthetic, head, strategy,
 * tree, budgets, host}: synthetic the hidden input's directory, head and strategy the arms' strategy/ directories.
 */
export async function runStageOne({ synthetic: syntheticDir, head, strategy, tree = false, budgets = DEFAULT_BUDGETS, host = HOST }) {
  const result = { schema: RESULT_SCHEMA, mode: tree ? 'tree' : 'check', node: process.version, budgets: { ...budgets }, synthetic: null, arms: {}, fault: null };
  const houseFault = (issue) => {
    result.synthetic = { issue };
    result.fault = 'verify_fault';
    return result;
  };
  const s = await readStageOneSynthetic(syntheticDir);
  if (s.issue !== undefined) return houseFault(s.issue);
  const t = treesOf({ head, strategy, tree });
  if (t.issue !== undefined) return houseFault(t.issue);
  let generated;
  try {
    generated = generatePaths(s.synthetic, t.trees);
  } catch (e) {
    return houseFault(`the generator failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  result.synthetic = syntheticInfo(s.synthetic, t.trees, generated.map((g) => g.digest));
  const paths = generated.map((g) => ({ market: g.market, lines: hourLines(g.market) }));
  const options = { budgets, host };
  if (tree) {
    result.arms.head = await runArm(strategy, paths, 'tree', options);
    return result;
  }
  result.arms.head = await runArm(head, paths, 'house', options);
  result.arms.candidate = await runArm(strategy, paths, 'candidate', options);
  if (result.arms.head.status !== 'ok' || result.arms.candidate.blame === 'house') result.fault = 'verify_fault';
  return result;
}

/** Write result.json whole: a temporary beside it, then a rename, so a reader never sees half of one. */
export function writeResult(file, result) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.${process.pid}.result.tmp`);
  writeFileSync(tmp, `${JSON.stringify(result)}\n`);
  renameSync(tmp, file);
}

const FLAGS = { '--synthetic': 'synthetic', '--head': 'head', '--strategy': 'strategy', '--out': 'out', '--hour-ms': 'hour_ms', '--load-ms': 'load_ms', '--run-ms': 'run_ms' };

/** The command line read: the run's options, or {usage} naming what is off. Defaults read the desk's mounts. */
export function parseArgs(argv, env = process.env) {
  const input = env.MAKEFUN_INPUT_DIR || '/input';
  const output = env.MAKEFUN_OUTPUT_DIR || '/output';
  const opts = { synthetic: join(input, 'private', 'synthetic'), head: '/base/strategy', strategy: 'strategy', out: join(output, 'result.json'), tree: false, budgets: { ...DEFAULT_BUDGETS } };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--tree') {
      opts.tree = true;
      continue;
    }
    const key = FLAGS[a];
    const value = argv[i + 1];
    if (key === undefined || value === undefined) return { usage: `unknown or incomplete argument ${JSON.stringify(a)}` };
    i += 1;
    if (key.endsWith('_ms')) {
      const n = Number(value);
      if (!Number.isSafeInteger(n) || n <= 0) return { usage: `${a} is not a whole number of ms above 0` };
      opts.budgets[key] = n;
    } else {
      opts[key] = value;
    }
  }
  for (const key of ['synthetic', 'head', 'strategy', 'out']) opts[key] = resolve(opts[key]);
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.usage) {
    process.stderr.write(`run.mjs: ${opts.usage}\nusage: node tools/run.mjs [--synthetic <dir>] [--head <dir>] [--strategy <dir>] [--out <file>] [--tree] [--hour-ms <n>] [--load-ms <n>] [--run-ms <n>]\n`);
    process.exit(2);
  }
  const result = await runStageOne(opts);
  try {
    writeResult(opts.out, result);
  } catch (e) {
    process.stderr.write(`run.mjs: result.json could not be written: ${e.message}\n`);
    process.exit(1);
  }
  const said = Object.entries(result.arms).map(([name, a]) => `${name} ${a.status}${a.failure ? ` (${a.failure.kind}${a.failure.path === null ? '' : ` at path ${a.failure.path}`}${a.failure.hour === null ? '' : ` hour ${a.failure.hour}`})` : ''}`);
  process.stdout.write(`sharpe-climb run: ${result.synthetic.issue ? `the markets: ${result.synthetic.issue}` : said.join(', ')}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
