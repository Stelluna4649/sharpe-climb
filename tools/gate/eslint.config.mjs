// The house's ESLint flat config for sharpe-climb's static gate (gate.mjs), from the image's own /base: never a
// contributor's config (an ESLint config is JavaScript, so a submitted one would run contributor code in the trusted
// stage). gate.mjs hands it to ESLint as `overrideConfig` with `overrideConfigFile: true`, so no config file in the
// linted tree is read. Written from campaigns/spec-jq/repo/tools/gate/eslint.config.mjs (option names checked there
// against eslint 10.15.0), its ban list widened to DESIGN.md "The strategy contract":
//
//   every .js file      @eslint/js recommended; inline configuration off (`noInlineConfig`: a directive comment is
//                       ignored and reported, which the gate counts as a failure), an unused disable directive an error,
//                       `complexity` <= 20, `max-lines` <= 300, and no `@ts-*` silencer comment (gate/no-ts-silencer)
//   strategy/**/*.js    the ban list:
//                         - relative imports only (`./` or `../`; dependency-cruiser then holds them inside strategy/):
//                           no node module, no `node:` builtin, no package; no dynamic `import()`, no `import.meta`;
//                         - none of BANNED_GLOBALS, even under `typeof`: ambient authority (process, require,
//                           globalThis), code from text (Function, eval), reflection (Reflect, Proxy), shared memory
//                           and wasm (WebAssembly, SharedArrayBuffer, Atomics), the clock and the collector (Date,
//                           performance, Intl, WeakRef, FinalizationRegistry) and the timers; no node or browser global
//                           is declared, so `no-undef` refuses the rest (console, fetch, Buffer);
//                         - Math.random (BANNED_MEMBERS): strategy/prng.js is the seeded generator;
//                         - none of BANNED_PROPERTIES (`constructor`, `__proto__`, `prototype` and the reflection routes
//                           to a prototype) as a member name, a destructured key or a string;
//                         - no string, template or regular expression literal over 1 KiB of UTF-8 (gate/no-long-literal)
//
// The ban list is a code-quality rule, not a sandbox: it reads the text, so a key built at run time
// (`x['con' + 'structor']`, a name from a table) is out of its reach. The boundary is stage one's (tools/host.mjs: the
// permission model and a vm context with code generation off) and stage two's, which never runs contributor code.

import js from '@eslint/js';

/** Over this many UTF-8 bytes a literal in strategy/ is refused: a blob is no code (and no table of a week's signs). */
export const LITERAL_MAX_BYTES = 1024;
export const COMPLEXITY_MAX = 20;
export const MAX_LINES = 300;

/** The globals strategy/ may not name, even under `typeof` (the header). */
export const BANNED_GLOBALS = [
  'process', 'require', 'module', 'exports', '__dirname', '__filename', 'globalThis', 'global', 'self', 'window',
  'Function', 'eval', 'Reflect', 'Proxy', 'WebAssembly', 'SharedArrayBuffer', 'Atomics', 'Date', 'performance', 'Intl',
  'WeakRef', 'FinalizationRegistry', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval',
  'clearImmediate', 'queueMicrotask', 'Worker', 'SharedWorker', 'fetch', 'XMLHttpRequest', 'Buffer', 'atob', 'btoa',
];

/** The members of an allowed global strategy/ may not reach: randomness. */
export const BANNED_MEMBERS = [{ object: 'Math', property: 'random', message: 'no Math.random: a strategy is deterministic (strategy/prng.js is the seeded generator)' }];

/**
 * The property names strategy/ may not reach: any `constructor` leads to Function (`[].constructor.constructor('…')()`),
 * `prototype` and `__proto__` to the objects that hold one, and the rest are the same routes under other names. Refused
 * as a member name (`x.constructor`), a destructured key (`const { constructor: F } = x`) and any string or
 * expression-free template literal (`x['constructor']`, `` x[`prototype`] ``). A class's own `constructor() {}` is a
 * method definition, none of these.
 */
export const BANNED_PROPERTIES = [
  'constructor', '__proto__', 'prototype', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__',
  'getPrototypeOf', 'setPrototypeOf', 'getOwnPropertyDescriptor', 'getOwnPropertyDescriptors', 'getOwnPropertyNames',
];

/** A comment naming a TypeScript silencer (`@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, any `@ts-` pragma). */
export const TS_SILENCER_RE = /@ts-[a-z]/i;

const noTsSilencer = {
  meta: { type: 'problem', schema: [], messages: { silencer: 'a `@ts-*` comment silences a checker; the gate refuses it' } },
  create(context) {
    return {
      Program() {
        for (const c of context.sourceCode.getAllComments()) {
          if (TS_SILENCER_RE.test(c.value)) context.report({ loc: c.loc, messageId: 'silencer' });
        }
      },
    };
  },
};

const utf8Bytes = (s) => new TextEncoder().encode(s).length;

const noLongLiteral = {
  meta: { type: 'problem', schema: [], messages: { long: 'a literal of {{bytes}} bytes, over the {{max}}-byte cap: a blob is no code' } },
  create(context) {
    const check = (node, text) => {
      const bytes = utf8Bytes(text);
      if (bytes > LITERAL_MAX_BYTES) context.report({ node, messageId: 'long', data: { bytes: String(bytes), max: String(LITERAL_MAX_BYTES) } });
    };
    return {
      Literal(node) {
        if (typeof node.value === 'string') check(node, node.value);
        else if (node.regex) check(node, node.regex.pattern);
      },
      TemplateElement(node) {
        check(node, node.value.raw);
      },
    };
  },
};

/** The relative-import test: a specifier opening `./` or `../`. */
const NOT_RELATIVE = '/^(?!\\.{1,2}\\/)/';
/** A name of BANNED_PROPERTIES, whole (esquery matches a regular expression on strings only). */
const BANNED_PROPERTY = `/^(?:${BANNED_PROPERTIES.join('|')})$/`;
const REFLECTION = 'no constructor or prototype reflection in strategy/ (a constructor reaches Function: code from text)';
const RELATIVE_ONLY = 'only relative imports inside strategy/: no node module, no node: builtin and no package';

export const gatePlugin = { meta: { name: 'sharpe-climb-gate' }, rules: { 'no-ts-silencer': noTsSilencer, 'no-long-literal': noLongLiteral } };

export default [
  { files: ['**/*.js'], ...js.configs.recommended },
  {
    files: ['**/*.js'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: {} },
    linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'error', reportUnusedInlineConfigs: 'error' },
    plugins: { gate: gatePlugin },
    rules: {
      complexity: ['error', COMPLEXITY_MAX],
      'max-lines': ['error', { max: MAX_LINES, skipBlankLines: false, skipComments: false }],
      'gate/no-ts-silencer': 'error',
      'no-undef': ['error', { typeof: true }],
      'no-unused-vars': ['error', { args: 'after-used', argsIgnorePattern: '^_', caughtErrors: 'none' }],
    },
  },
  {
    files: ['strategy/**/*.js'],
    rules: {
      'gate/no-long-literal': 'error',
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      'no-restricted-globals': ['error', ...BANNED_GLOBALS],
      'no-restricted-properties': ['error', ...BANNED_MEMBERS],
      'no-restricted-syntax': [
        'error',
        { selector: 'ImportExpression', message: 'no dynamic import(): every module is a static, relative import inside strategy/' },
        { selector: "MetaProperty[meta.name='import']", message: 'no import.meta: strategy/ reads nothing of its location' },
        { selector: `ImportDeclaration[source.value=${NOT_RELATIVE}]`, message: RELATIVE_ONLY },
        { selector: `ExportAllDeclaration[source.value=${NOT_RELATIVE}]`, message: RELATIVE_ONLY },
        { selector: `ExportNamedDeclaration[source.value=${NOT_RELATIVE}]`, message: RELATIVE_ONLY },
        { selector: `MemberExpression[computed=false][property.name=${BANNED_PROPERTY}]`, message: `${REFLECTION}: a banned member name` },
        { selector: `ObjectPattern > Property[computed=false][key.name=${BANNED_PROPERTY}]`, message: `${REFLECTION}: a banned destructured key` },
        { selector: `Literal[value=${BANNED_PROPERTY}]`, message: `${REFLECTION}: a banned name as a string` },
        { selector: `TemplateLiteral[expressions.length=0][quasis.0.value.cooked=${BANNED_PROPERTY}]`, message: `${REFLECTION}: a banned name as a template` },
      ],
    },
  },
];
