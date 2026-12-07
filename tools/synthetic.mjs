// The check's synthetic markets, as both stages reach them (DESIGN.md "The markets"). House code; the generator itself
// is the house's and never in this repository: a check is handed it as hidden input from the desk's case store
// (validators/command/README.md "The case store"), stage one at $MAKEFUN_INPUT_DIR/private/synthetic/v<N>/ and stage
// two inside /input/expect.json, and each stage holds it to its sha256 before it runs a line of it.
//
//   stage one   /input/private/synthetic/v<N>/{gen.mjs, prior.json, key, layout.json}, the highest N handed
//   stage two   /input/expect.json  {"synthetic/v<N>": {version, gen, gen_sha256, prior, prior_sha256, key, layout}}
//
// THE TREES. A check's paths are seeded by the strategies it compares: HMAC-SHA256(key, candidate tree || head tree
// || uint32be(p)), each tree the digest of its strategy/ files (treeDigest: sha256 of JSON.stringify of the sorted
// [path, sha256] pairs, every regular file under strategy/, paths from the repository root). Stage one reads both trees
// off its disk (the merged tree's ./strategy and the head's /base/strategy); stage two from the head it is handed and
// the submission's files laid over it, and holds them equal. A whole-tree run compares nothing, so its paths are
// seeded with TREE_RUN_DIGEST in both places: the same paths every run, which a sanity run over the floors may use.

import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SYNTHETIC_DIR = 'synthetic';
export const STRATEGY_DIR = 'strategy';
/** The trees' digest a whole-tree run seeds its paths with (no candidate, no head to tell apart). */
export const TREE_RUN_DIGEST = createHash('sha256').update('sharpe-climb/tree-run/v1', 'utf8').digest('hex');
/** The most strategy files a tree may hold, and paths a layout may ask for. */
export const MAX_TREE_FILES = 2000;
export const MAX_PATHS = 1024;

const SHA_RE = /^[0-9a-f]{64}$/;
const VERSION_DIR_RE = /^v([1-9][0-9]{0,1})$/;
const VERSION_KEY_RE = /^synthetic\/v([1-9][0-9]{0,1})$/;
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const messageOf = (e) => (e instanceof Error ? e.message : String(e));

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** A tree's digest from its [path, sha256] pairs (the header). */
export function treeDigest(pairs) {
  const sorted = pairs.map(([p, s]) => [p, s]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return sha256(Buffer.from(JSON.stringify(sorted), 'utf8'));
}

/**
 * The files of a strategy directory `dir` as [path, sha256] pairs, each path `strategy/<path inside dir>` (`/`-separated,
 * as a submitted path), or {issue}: anything under it that is neither a directory nor a regular file (a link, say), or
 * past MAX_TREE_FILES.
 */
export function treePairsOf(dir) {
  const pairs = [];
  const walk = (rel) => {
    const abs = join(dir, rel.slice(STRATEGY_DIR.length));
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      return rel === STRATEGY_DIR ? `there is no strategy directory at ${dir}` : `${rel} cannot be read`;
    }
    if (st.isDirectory()) {
      for (const name of readdirSync(abs).sort()) {
        const issue = walk(`${rel}/${name}`);
        if (issue !== null) return issue;
      }
      return null;
    }
    if (!st.isFile()) return `${rel} is neither a file nor a directory`;
    if (pairs.length >= MAX_TREE_FILES) return `${STRATEGY_DIR}/ holds more than ${MAX_TREE_FILES} files`;
    pairs.push([rel, sha256(readFileSync(abs))]);
    return null;
  };
  const issue = walk(STRATEGY_DIR);
  return issue === null ? { pairs } : { issue };
}

/** Why `layout` is not a check's layout ({paths, warmup, scored}), or null. */
export function layoutIssue(layout) {
  if (!isObject(layout)) return 'the layout is not an object';
  if (!Number.isSafeInteger(layout.paths) || layout.paths < 2 || layout.paths > MAX_PATHS) return `layout.paths is not a whole number in [2, ${MAX_PATHS}]`;
  if (!Number.isSafeInteger(layout.warmup) || layout.warmup < 1) return 'layout.warmup is not a whole number of hours of 1 or more';
  if (!Number.isSafeInteger(layout.scored) || layout.scored < 2) return 'layout.scored is not a whole number of hours of 2 or more';
  return null;
}

/** Why `gen` is not the generator module this campaign reads (pathSeed, keyBytes, generatePath, marketDigest), or null. */
function generatorIssue(gen) {
  for (const name of ['pathSeed', 'keyBytes', 'generatePath', 'marketDigest', 'priorIssue']) if (typeof gen?.[name] !== 'function') return `the generator exports no ${name}()`;
  return null;
}

/** A synthetic version's parts held together: {synthetic} or {issue}. */
async function checked({ version, source, genSha, prior, priorSha, key, layout, genPath }) {
  if (sha256(Buffer.from(source, 'utf8')) !== genSha) return { issue: `synthetic v${version}: gen.mjs does not hash to its gen_sha256` };
  const li = layoutIssue(layout);
  if (li !== null) return { issue: `synthetic v${version}: ${li}` };
  let gen;
  try {
    gen = await import(pathToFileURL(genPath).href);
  } catch (e) {
    return { issue: `synthetic v${version}: the generator does not load: ${messageOf(e)}` };
  }
  const gi = generatorIssue(gen);
  if (gi !== null) return { issue: `synthetic v${version}: ${gi}` };
  const pi = gen.priorIssue(prior);
  if (pi !== null) return { issue: `synthetic v${version}: ${pi}` };
  let keyBuf;
  try {
    keyBuf = gen.keyBytes(key);
  } catch (e) {
    return { issue: `synthetic v${version}: ${messageOf(e)}` };
  }
  return { synthetic: { version, gen, gen_sha256: genSha, prior, prior_sha256: priorSha, key: keyBuf, layout } };
}

/** Stage one's synthetic inputs: the highest v<N> under `dir` (the desk's /input/private/synthetic). {synthetic} or {issue}. */
export async function readStageOneSynthetic(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return { issue: `no ${dir}: the check was handed no synthetic markets (cases: store)` };
  }
  const versions = names.map((n) => VERSION_DIR_RE.exec(n)).filter((m) => m !== null).map((m) => Number(m[1]));
  if (versions.length === 0) return { issue: `${dir} holds no v<N> directory` };
  const version = Math.max(...versions);
  const at = join(dir, `v${version}`);
  let source;
  let priorBytes;
  let key;
  let layoutText;
  try {
    source = readFileSync(join(at, 'gen.mjs'), 'utf8');
    priorBytes = readFileSync(join(at, 'prior.json'));
    key = readFileSync(join(at, 'key'), 'utf8');
    layoutText = readFileSync(join(at, 'layout.json'), 'utf8');
  } catch (e) {
    return { issue: `synthetic v${version}: a file is missing: ${messageOf(e)}` };
  }
  let prior;
  let layout;
  try {
    prior = JSON.parse(priorBytes.toString('utf8'));
    layout = JSON.parse(layoutText);
  } catch {
    return { issue: `synthetic v${version}: prior.json or layout.json is not JSON` };
  }
  return checked({ version, source, genSha: sha256(Buffer.from(source, 'utf8')), prior, priorSha: sha256(priorBytes), key, layout, genPath: join(at, 'gen.mjs') });
}

/**
 * Stage two's synthetic inputs: the highest `synthetic/v<N>` key of the expect (/input/expect.json's value), its
 * generator written under `scratch` as gen-<sha256>.mjs and loaded from there. {synthetic} or {issue}.
 */
export async function readStageTwoSynthetic(expect, scratch) {
  if (!isObject(expect)) return { issue: 'the expect is not an object' };
  const versions = Object.keys(expect).map((k) => VERSION_KEY_RE.exec(k)).filter((m) => m !== null).map((m) => Number(m[1]));
  if (versions.length === 0) return { issue: 'the expect names no synthetic/v<N>: the check was handed no synthetic markets (cases: store)' };
  const version = Math.max(...versions);
  const e = expect[`synthetic/v${version}`];
  if (!isObject(e) || e.version !== version || typeof e.gen !== 'string' || typeof e.gen_sha256 !== 'string' || !SHA_RE.test(e.gen_sha256) || !isObject(e.prior) || typeof e.prior_sha256 !== 'string' || typeof e.key !== 'string' || !isObject(e.layout)) {
    return { issue: `the expect's synthetic/v${version} is off its shape` };
  }
  if (sha256(Buffer.from(e.gen, 'utf8')) !== e.gen_sha256) return { issue: `synthetic v${version}: the expect's generator does not hash to its gen_sha256` };
  mkdirSync(scratch, { recursive: true });
  const genPath = join(scratch, `gen-${e.gen_sha256}.mjs`);
  writeFileSync(genPath, e.gen);
  return checked({ version, source: e.gen, genSha: e.gen_sha256, prior: e.prior, priorSha: e.prior_sha256, key: e.key, layout: e.layout, genPath });
}

/** What a result names of the synthetic markets it ran on (the trees, the version, the digests, and each path's bars). */
export function syntheticInfo(s, trees, digests) {
  return { version: s.version, gen_sha256: s.gen_sha256, prior_sha256: s.prior_sha256, prior_version: s.prior.version, layout: s.layout, candidate_tree: trees.candidate, head_tree: trees.head, paths: digests, issue: null };
}

/**
 * Every path of a check, generated: [{market, digest}] in path order. `trees` {candidate, head} the trees' digests
 * (TREE_RUN_DIGEST both, on a tree run).
 */
export function generatePaths(s, trees) {
  const out = [];
  for (let p = 0; p < s.layout.paths; p++) {
    const seed = s.gen.pathSeed(s.key, trees.candidate, trees.head, p);
    const { market } = s.gen.generatePath(seed, s.prior, { warmup: s.layout.warmup, scored: s.layout.scored });
    out.push({ market, digest: s.gen.marketDigest(market) });
  }
  return out;
}
