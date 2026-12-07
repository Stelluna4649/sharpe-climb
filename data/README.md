# data/: the public sample paths

`samples/` holds 32 synthetic market paths for backtesting with `tools/backtest.mjs`. Each is drawn by the house's
market generator, the same one a check's paths come from, from a **public** prior with **public** seeds (the label
in each file). A check's paths come from a hidden prior with seeds only the house can compute, and share none of
these: the samples are for learning the process, and memorising them buys nothing.

Each sample is one path of 168 warm-up hours, then 336 scored hours, of all eight symbols (a check's paths run the same
warm-up and then 504 scored hours).

## Layout

One JSON file a path, `samples/sample-<NN>.json`:

- `schema`: `sharpe-climb/sample/v1`;
- `prior`: the public prior's version, `label`: the sample's public seed label;
- `start`: the instant the first hour opens (ISO 8601 UTC with milliseconds); hour k closes at start + (k + 1) h;
- `warmup` and `window`: the warm-up's and the scored hours' counts;
- `symbols`: one entry per symbol, in order, each `{symbol, venue, price_scale, hops}`, `hops` the pools its open
  depth is read from (a SOL-quoted symbol's own pool, then `SOL`, the SOL/USDC pool);
- `pools`: each pool's depth per hour in whole USDC, `{o: [...], c: [...]}`, at the open and the close;
- `bars`: each symbol's `{o, h, l, c}`, one integer per hour at its `price_scale` (USDC per whole unit is the integer
  over 10^price_scale), and `filled`, the hours carried from the previous close (such an hour repeats that close and
  that depth).

`tools/engine.mjs` `marketOfSample` reads one into the engine's market, and the hour a strategy sees is exactly what
the check would hand it on that path.
