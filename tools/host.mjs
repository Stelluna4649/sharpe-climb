// One arm's sandbox: the child process tools/run.mjs starts once per run of a strategy (DESIGN.md "The check", stage
// one). It is house code; the strategy it loads is data, evaluated in a fresh node:vm context. The runner starts it as
//
//   node --permission --allow-fs-read=<strategy dir> --allow-fs-read=<this file> --experimental-vm-modules \
//        tools/host.mjs <strategy dir> <hour ms> <load ms>
//
// and drives it over every path of the check, in order: before each path a control line `#path <p>`, on which this
// process makes a FRESH vm context and loads the strategy into it anew (its modules evaluated again, createStrategy()
// called again), so nothing a strategy keeps, module state included, crosses from one path to the next; then that
// path's hours, one a line.
//
// so the process may read its strategy directory and this file and nothing else, and may not write, start a child
// process or a worker, load an addon or use WASI (node's permission model grants none of those without its flag). It
// checks that before it loads anything, and exits 3 if the model is off or grants more, or if this node lacks the vm
// features below (runtimeIssue).
//
// THE CONTEXT. One vm context, `vm.constants.DONT_CONTEXTIFY` (an ordinary global, no host object behind it), with
// code generation from strings and wasm off, so `eval`, `Function` and every function constructor reached through
// `.constructor` throw EvalError. Its microtasks drain after each evaluation (`microtaskMode: 'afterEvaluate'`), inside
// that evaluation's timeout. Before the strategy runs, the clock, the randomness and the shared memory are taken out of
// its globals: Date, Intl (which formats the current time), Math.random (a thrower: strategy/prng.js is the seeded
// generator), WeakRef and FinalizationRegistry (the collector's timing), SharedArrayBuffer, Atomics, WebAssembly and
// console. A vm context has no process, require, timers or fetch to begin with.
//
// THE MODULES. strategy/index.js and what it imports are vm.SourceTextModules in that context. An import resolves only
// to a `./` or `../` specifier ending in `.js` whose file, links followed, is a regular file inside the strategy
// directory; anything else (a node module, `node:fs`, a path out of the directory, import attributes) refuses the
// load. Every module and script carries an importModuleDynamically that throws a TypeError made inside the context:
// without it node rejects `import()` with an error of this process's realm, whose constructor's constructor is this
// realm's Function, and that one compiles strings.
//
// ONLY STRINGS CROSS. The strategy's objects never reach this realm and this realm's objects never reach the strategy:
//   - stdin is `#path <p>` before each path and then one hour a line, the JSON text of engine.mjs hourAt(market, k);
//     the runner writes hour k + 1 (or the next path's line) only once it has read hour k's answer, so no later hour
//     is in this process, or in a pipe it can read, while one is answered;
//   - each hour is handed in as a string literal compiled into a script, `__makefun.step("<the hour's text>")`, and
//     __makefun (a global const the strategy cannot rebind, made before it runs) parses it with the context's JSON,
//     calls onBar and answers `ok:<the targets' JSON text>` or `error:<why>`, a string;
//   - stdout is one JSON line per message: {"hello": true} once the permission model is checked and before any
//     strategy code loads (a `setup` error is believed only in its place), {"path": p, "ready": true} once a path's
//     createStrategy() returned, {"k": k, "answer": "<targets text>"} an hour (k counted within its path), or
//     {"path": p, "k": k | null, "error": {"kind": ..., "detail": ...}} (kind `setup`, `load` or `timeout` with k
//     null; `threw`, `off_shape`, `timeout` or `protocol` with an hour's k).
//     The runner reads the targets against the contract.
// A strategy that hangs this process anyway (a getter on a thrown value, which is read outside the vm's timeout) is
// killed by the runner's own timer.
//
// Exit codes: 0 after stdin ends, 1 after an error line (the load, or an hour), 2 on bad arguments, 3 when the
// permission model or the runtime is not what the runner asked for (a `setup` error line first).

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

/** The most bytes of one answer's JSON text: eight symbols' weights need about 200. */
export const MAX_ANSWER_BYTES = 65536;
/** The most modules a strategy loads, and the most bytes of source in all. */
export const MAX_MODULES = 256;
export const MAX_SOURCE_BYTES = 16 * 1024 * 1024;
/** The longest error detail sent back. */
export const MAX_DETAIL = 1000;
/** The capabilities the permission model must deny (process.permission.has scopes). */
export const DENIED_SCOPES = Object.freeze(['fs.write', 'child', 'worker', 'addon', 'wasi']);

const BOOT = '<makefun boot>';

// Made in the context before any strategy code: the globals cut, Math.random a thrower, Error.prepareStackTrace held
// undefined, and __makefun, whose start() and step() answer strings only.
const HARDEN = `
'use strict';
for (const name of ['Date', 'Intl', 'WeakRef', 'FinalizationRegistry', 'SharedArrayBuffer', 'Atomics', 'WebAssembly', 'console']) delete globalThis[name];
Object.defineProperty(Math, 'random', { value: function random() { throw new TypeError('Math.random is not available to a strategy: use strategy/prng.js'); }, writable: false, configurable: false });
Object.defineProperty(Error, 'prepareStackTrace', { value: undefined, writable: false, configurable: false });
Object.defineProperty(globalThis, 'Error', { value: Error, writable: false, configurable: false });
const __makefun = (() => {
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const text = String;
  const why = (e) => {
    try {
      return text(e !== null && typeof e === 'object' && 'message' in e ? (e.name ? e.name + ': ' : '') + e.message : e);
    } catch {
      return 'an unprintable value was thrown';
    }
  };
  let strategy = null;
  let failed = null;
  return Object.freeze({
    start(ns) {
      try {
        const create = ns.createStrategy;
        if (typeof create !== 'function') throw new TypeError('strategy/index.js does not export createStrategy()');
        const s = create();
        if (s === null || typeof s !== 'object' || typeof s.onBar !== 'function') throw new TypeError('createStrategy() did not return { onBar(hour) }');
        strategy = s;
      } catch (e) {
        failed = why(e);
      }
    },
    status() {
      return failed !== null ? 'error:' + failed : strategy !== null ? 'ok:' : 'pending';
    },
    step(hour) {
      try {
        const out = stringify(strategy.onBar(parse(hour)));
        return typeof out === 'string' ? 'ok:' + out : 'error:the answer is not a JSON value';
      } catch (e) {
        return 'thrown:' + why(e);
      }
    },
    describe(e) {
      return why(e);
    },
  });
})();
`;

const clip = (s) => (s.length > MAX_DETAIL ? `${s.slice(0, MAX_DETAIL)}…` : s);

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function fail(path, k, kind, detail) {
  process.stdout.write(`${JSON.stringify({ path, k, error: { kind, detail: clip(String(detail)) } })}\n`, () => process.exit(1));
}

/** Why the permission model is not the runner's, or null: it must be on and deny every DENIED_SCOPES capability. */
export function permissionIssue(perm = process.permission) {
  if (perm === undefined || typeof perm.has !== 'function') return 'the permission model is off';
  const granted = DENIED_SCOPES.filter((scope) => perm.has(scope));
  return granted.length === 0 ? null : `the permission model grants ${granted.join(', ')}`;
}

/**
 * Why this node cannot host a strategy, or null: it needs vm.constants.DONT_CONTEXTIFY (node 22.8; without it a
 * context's global is backed by an object of this realm, and `this.constructor.constructor` reaches this realm's
 * Function) and vm.SourceTextModule (--experimental-vm-modules).
 */
export function runtimeIssue(v = vm) {
  if (typeof v.constants?.DONT_CONTEXTIFY !== 'symbol') return 'this node has no vm.constants.DONT_CONTEXTIFY (node 22.8 or later is needed)';
  if (typeof v.SourceTextModule !== 'function') return 'vm.SourceTextModule is off (--experimental-vm-modules)';
  return null;
}

function inside(root, file) {
  const rel = relative(root, file);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/** Each module's source by its real path, read once for every path's fresh context. */
const sources = new Map();

/** The vm context and its modules for the strategy at `root` (a real path): { context, load(), describe(e) }. */
function sandbox(root) {
  const context = vm.createContext(vm.constants.DONT_CONTEXTIFY, { name: 'strategy', codeGeneration: { strings: false, wasm: false }, microtaskMode: 'afterEvaluate' });
  const refusal = vm.runInContext("(() => { const E = TypeError; return () => new E('import() is not available to a strategy'); })()", context);
  const importModuleDynamically = () => {
    throw refusal();
  };
  vm.runInContext(HARDEN, context, { filename: BOOT, importModuleDynamically });
  const modules = new Map();
  let bytes = 0;
  const moduleAt = (file) => {
    const known = modules.get(file);
    if (known) return known;
    if (modules.size >= MAX_MODULES) throw new Error(`the strategy loads more than ${MAX_MODULES} modules`);
    let source = sources.get(file);
    if (source === undefined) {
      source = readFileSync(file, 'utf8');
      sources.set(file, source);
    }
    bytes += Buffer.byteLength(source);
    if (bytes > MAX_SOURCE_BYTES) throw new Error(`the strategy's sources pass ${MAX_SOURCE_BYTES} bytes`);
    const m = new vm.SourceTextModule(source, { context, identifier: file, importModuleDynamically });
    modules.set(file, m);
    return m;
  };
  const linker = (specifier, referrer, extra) => {
    const attributes = extra?.attributes ?? extra?.assert ?? {};
    if (Object.keys(attributes).length > 0) throw new Error(`import ${JSON.stringify(specifier)}: import attributes are not allowed`);
    if (!/^\.\.?\//.test(specifier) || !specifier.endsWith('.js')) throw new Error(`import ${JSON.stringify(specifier)}: a strategy imports only ./ or ../ paths to .js files within strategy/`);
    const from = referrer.identifier === BOOT ? root : dirname(referrer.identifier);
    const file = resolve(from, specifier);
    const outside = new Error(`import ${JSON.stringify(specifier)}: the file is outside strategy/`);
    if (!inside(root, file)) throw outside;
    let real;
    try {
      real = realpathSync(file);
    } catch (e) {
      // A link whose target is out of the directory: the permission model refuses even to resolve it.
      if (e?.code === 'ERR_ACCESS_DENIED') throw outside;
      throw new Error(`import ${JSON.stringify(specifier)}: no such file in strategy/`);
    }
    if (!inside(root, real)) throw outside;
    if (!statSync(real).isFile()) throw new Error(`import ${JSON.stringify(specifier)}: not a regular file`);
    return moduleAt(real);
  };
  const describe = vm.runInContext('(e) => __makefun.describe(e)', context, { importModuleDynamically });
  const boot = new vm.SourceTextModule("import * as strategy from './index.js';\n__makefun.start(strategy);\n", { context, identifier: BOOT, importModuleDynamically });
  return {
    context,
    importModuleDynamically,
    describe: (e) => {
      try {
        const s = describe(e);
        return typeof s === 'string' ? s : 'an unprintable value was thrown';
      } catch {
        return 'an unprintable value was thrown';
      }
    },
    // The evaluation's promise is never awaited: under afterEvaluate it settles only once the context's queue drains
    // again (and a top-level await keeps the boot module pending past evaluate()). So the boot's own word is polled,
    // each turn of this loop draining the context inside what is left of the load's timeout.
    async load(loadMs) {
      await boot.link(linker);
      const deadline = Date.now() + loadMs;
      boot.evaluate({ timeout: loadMs }).catch(() => {});
      for (;;) {
        if (boot.status === 'errored') throw boot.error;
        const left = deadline - Date.now();
        if (left <= 0) throw new Error('Script execution timed out: the strategy did not finish loading (a top-level await that never settles)');
        const status = vm.runInContext('__makefun.status()', context, { timeout: left, importModuleDynamically });
        if (status !== 'pending') return status;
        await new Promise((r) => setImmediate(r));
      }
    },
  };
}

const TIMEOUT = /Script execution timed out/;
/** The control line that starts a path: `#path <p>`. */
export const PATH_LINE = '#path ';

async function main(argv) {
  const [dirArg, hourArg, loadArg] = argv;
  const hourMs = Number(hourArg);
  const loadMs = Number(loadArg);
  if (typeof dirArg !== 'string' || !(Number.isSafeInteger(hourMs) && hourMs > 0) || !(Number.isSafeInteger(loadMs) && loadMs > 0)) {
    process.stderr.write('usage: node tools/host.mjs <strategy dir> <hour ms> <load ms>\n');
    process.exit(2);
  }
  const issue = permissionIssue() ?? runtimeIssue();
  if (issue !== null) {
    process.stdout.write(`${JSON.stringify({ k: null, error: { kind: 'setup', detail: issue } })}\n`, () => process.exit(3));
    return;
  }
  send({ hello: true });
  let root;
  try {
    root = realpathSync(dirArg);
  } catch {
    fail(null, null, 'load', `no strategy directory at ${dirArg}`);
    return;
  }
  if (!statSync(join(root, '.')).isDirectory()) {
    fail(null, null, 'load', `${dirArg} is not a directory`);
    return;
  }
  let box = null;
  let path = null;
  let k = 0;
  let pending = '';
  let done = false;
  let busy = false;
  const answer = (line) => {
    let out;
    try {
      out = new vm.Script(`__makefun.step(${JSON.stringify(line)})`, { filename: `path-${path}-hour-${k}`, importModuleDynamically: box.importModuleDynamically }).runInContext(box.context, { timeout: hourMs });
    } catch (e) {
      const detail = box.describe(e);
      return { error: { kind: TIMEOUT.test(detail) ? 'timeout' : 'threw', detail } };
    }
    if (typeof out !== 'string') return { error: { kind: 'protocol', detail: 'the step answered no string' } };
    if (out.startsWith('ok:')) {
      const text = out.slice(3);
      if (Buffer.byteLength(text) > MAX_ANSWER_BYTES) return { error: { kind: 'off_shape', detail: `the answer passes ${MAX_ANSWER_BYTES} bytes` } };
      return { answer: text };
    }
    if (out.startsWith('thrown:')) return { error: { kind: 'threw', detail: out.slice(7) } };
    return { error: { kind: 'off_shape', detail: out.startsWith('error:') ? out.slice(6) : 'the step answered off its protocol' } };
  };
  // A path's line: a fresh context, the strategy loaded into it anew. Its load is asynchronous (the boot module's
  // evaluation is polled), so the lines after it wait in `pending` until it is ready; the runner sends none anyway.
  const startPath = async (p) => {
    busy = true;
    path = p;
    k = 0;
    box = sandbox(root);
    let status;
    try {
      status = await box.load(loadMs);
    } catch (e) {
      const detail = box.describe(e);
      done = true;
      fail(p, null, TIMEOUT.test(detail) ? 'timeout' : 'load', detail);
      return;
    }
    if (typeof status !== 'string' || !status.startsWith('ok:')) {
      done = true;
      fail(p, null, 'load', typeof status === 'string' ? status.slice('error:'.length) : 'the strategy did not start');
      return;
    }
    send({ path: p, ready: true });
    busy = false;
    drain();
  };
  const drain = () => {
    let nl;
    while (!done && !busy && (nl = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, nl);
      pending = pending.slice(nl + 1);
      if (line.startsWith(PATH_LINE)) {
        const p = Number(line.slice(PATH_LINE.length));
        if (!Number.isSafeInteger(p) || p < 0) {
          done = true;
          fail(path, null, 'protocol', 'a path line off the protocol');
          return;
        }
        startPath(p);
        return;
      }
      if (box === null) {
        done = true;
        fail(null, null, 'protocol', 'an hour before any path');
        return;
      }
      const got = answer(line);
      if (got.error) {
        done = true;
        fail(path, k, got.error.kind, got.error.detail);
        process.stdin.pause();
        return;
      }
      send({ k, answer: got.answer });
      k += 1;
    }
  };
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    if (done) return;
    pending += chunk;
    drain();
  });
  process.stdin.on('end', () => {
    if (!busy) done = true;
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
