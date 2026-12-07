// The seed's signal: a cross-sectional reversal. Each symbol's return over the lookback, less the cross-sectional
// mean, weighted against its sign: the losers bought and the winners sold, dollar-neutral, the gross exactly 1 before
// rounding. Each weight is rounded toward zero on the 1e-6 grid, so the gross never passes 1.
const GRID = 1000000;

const towardZero = (w) => {
  const q = Math.trunc(w * GRID);
  return q === 0 ? 0 : q / GRID;
};

/** moves: [{ symbol, move }] for the symbols with a fresh return this hour. Target weights by symbol. */
export function reversalTargets(moves) {
  const targets = {};
  if (moves.length < 2) return targets;
  let total = 0;
  for (const m of moves) total += m.move;
  const centre = total / moves.length;
  let spread = 0;
  for (const m of moves) spread += Math.abs(m.move - centre);
  if (!(spread > 0)) return targets;
  for (const m of moves) {
    const w = towardZero(-(m.move - centre) / spread);
    if (w !== 0) targets[m.symbol] = w;
  }
  return targets;
}
