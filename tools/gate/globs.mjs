// The path globs of the campaign's scope (verify.mjs SCOPE_GLOBS), read by the grammar the desk reads them by: plain
// segments, `*` and `?` within one segment, `**` as a whole segment (any number of segments, none included), every
// match anchored over the whole relative path. No I/O.

const SEGMENT_RE = /^(?:\*\*|[A-Za-z0-9_.*?@+=,-]+)$/;

/** Whether `glob` is a glob of this grammar: plain segments, no leading `/`, no `.` or `..`, no dot-file. */
export function isGlob(glob) {
  if (typeof glob !== 'string' || glob.length === 0 || glob.length > 255) return false;
  return glob.split('/').every((s) => SEGMENT_RE.test(s) && s !== '.' && s !== '..' && !s.startsWith('.'));
}

// `glob`'s anchored regular expression source, as text so dependency-cruiser can take it. A `**` segment is `(?:.*/)?`
// inside a glob and `.+` at its end: the desk's `(?:[^/]+/)*` and `(?:[^/]+(?:/[^/]+)*)` nest a quantifier, which
// dependency-cruiser refuses as an unsafe expression, and the two forms differ only on an empty segment, which no
// relative path holds (a path is checked before it is matched).
export function globSource(glob) {
  const parts = glob.split('/').map((seg) => {
    if (seg === '**') return null;
    return seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
  });
  let re = '';
  parts.forEach((p, i) => {
    const last = i === parts.length - 1;
    if (p === null) re += last ? '.+' : '(?:.*/)?';
    else re += last ? p : `${p}/`;
  });
  return `^${re}$`;
}

/** `glob` as an anchored RegExp over a whole relative path. */
export function globRegExp(glob) {
  return new RegExp(globSource(glob));
}

/** Whether `path` matches one of `globs`. */
export function pathMatches(path, globs) {
  return globs.some((g) => globRegExp(g).test(path));
}
