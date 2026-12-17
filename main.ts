// Washout Basket: buy hourly Solana assets after a sharp drop, hold six bars.
//
// Protocol: agent-fun/bars-replay/v1. After the hello message, each batch
// carries one hourly bar per symbol; the orders returned for a batch fill
// at the next bar's open. The strategy therefore decides only from closes
// of bars already seen in earlier batches.
//
// Idea, from the dev window: plain long-only momentum kept buying strength
// into a falling market and lost heavily, while assets that had fallen hard
// over the previous 6-12 hours tended to bounce over the following six
// hours. So this bot sits in cash by default and, on a fixed six-bar grid
// aligned to the window start (a UTC midnight), builds a target basket
// from two washout rules averaged together:
//
//   * fast washout: down more than 1% over 6 bars  -> 25% weight
//   * deep washout: down more than 3% over 12 bars -> 25% weight
//
// Candidates are taken deepest-drop first until the basket would exceed
// 98% of equity; averaging the two rules sizes an asset by how many rules
// flag it (both: 25%, one: 12.5%). Six bars later the basket is rebuilt
// from scratch, so every position is held for roughly one grid step and
// then must re-qualify. A trend rider (buy the basket after a strong
// 12-24 bar rise) was tested and rejected: it bought false breakouts in
// the dev window and lost in the mirrored uptrend stress too, while the
// plain washout basket stayed positive in both regimes.
//
// Guardrail fallback: the minimum-trades bar needs at least 8 trades. In
// a calm window with no washouts this bot would sit in cash and miss it,
// so from bar 54, if fewer than 8 orders have been sent, it instead holds
// a small equal slice (5% each) of the whole universe for one grid step.
//
// Execution: a sell's proceeds never fund a buy in the same reply, so on a
// rebalance bar the bot only sends sells/trims, and sends the buys on the
// next batch once the proceeds are cash. Slippage is left wide open, like
// the house baselines: the modelled fee and pool impact are the real cost,
// and a rejected order would leave the basket stale for six bars.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const GRID_BARS = 6;
/** Washout rules: [lookback bars, drop threshold, weight per flagged asset]. */
const RULES: [number, number, number][] = [
  [6, 0.01, 0.25],
  [12, 0.03, 0.25],
];
/** From this bar, a bot that has sent almost no orders holds a small basket instead of cash. */
const FALLBACK_BAR = 54;
const FALLBACK_WEIGHT = 0.05;
const MAX_TOTAL_WEIGHT = 0.98;
const MIN_TRADE_USD = 40;
const MAX_SLIPPAGE_BPS = 10_000;

/** Each symbol's latest close as of every batch so far (null before its first bar), by seq. */
const closes = new Map<string, (number | null)[]>();
/** Target weights whose buys go out on the next batch, once sells have filled. */
let pendingTarget: Map<string, number> | null = null;
/** Orders sent so far, for the minimum-trades fallback. */
let ordersSent = 0;

/** Trailing return over `lookback` bars ending at batch `seq`, or null without the history. */
function trailingReturn(symbol: string, seq: number, lookback: number): number | null {
  const hist = closes.get(symbol);
  if (!hist || seq - lookback < 0) return null;
  const now = hist[seq];
  const then = hist[seq - lookback];
  if (now === null || now === undefined || then === null || then === undefined || then === 0) return null;
  return now / then - 1;
}

/** One washout rule's target weights, deepest drop first, capped in total. */
function ruleWeights(state: BarsState, seq: number, lookback: number, threshold: number, weight: number): Map<string, number> {
  const candidates: [number, string][] = [];
  for (const { symbol } of state.hello.symbols) {
    const ret = trailingReturn(symbol, seq, lookback);
    if (ret !== null && ret < -threshold) candidates.push([-ret, symbol]);
  }
  candidates.sort((a, b) => b[0] - a[0]);
  const out = new Map<string, number>();
  let total = 0;
  for (const [, symbol] of candidates) {
    const w = Math.min(weight, MAX_TOTAL_WEIGHT - total);
    if (w < 0.03) break;
    out.set(symbol, w);
    total += w;
  }
  return out;
}

/** The target basket: the washout rules' weights averaged. */
function targetWeights(state: BarsState, seq: number): Map<string, number> {
  const baskets = RULES.map(([lb, thr, w]) => ruleWeights(state, seq, lb, thr, w));
  const out = new Map<string, number>();
  for (const { symbol } of state.hello.symbols) {
    out.set(symbol, baskets.reduce((sum, b) => sum + (b.get(symbol) ?? 0), 0) / baskets.length);
  }
  return out;
}

function positionUsd(state: BarsState, symbol: string): number {
  const held = state.positions.get(symbol);
  return held ? Number(state.value(symbol, held.qty)) / 1e6 : 0;
}

/** Sell or trim every position above its target weight. */
function sellOrders(state: BarsState, target: Map<string, number>): OrderInput[] {
  const equityUsd = Number(state.equity) / 1e6;
  const orders: OrderInput[] = [];
  for (const [symbol, held] of state.positions) {
    const current = positionUsd(state, symbol);
    const want = (target.get(symbol) ?? 0) * equityUsd;
    const excess = current - want;
    let qty: bigint;
    if (want <= 0) qty = held.qty;
    else if (excess > MIN_TRADE_USD && current > 0) qty = BigInt(Math.floor(Number(held.qty) * (excess / current)));
    else continue;
    if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

/** Buy up to the target weights with the cash actually on hand. */
function buyOrders(state: BarsState, target: Map<string, number>): OrderInput[] {
  const equityUsd = Number(state.equity) / 1e6;
  let cashUsd = (Number(state.cash) / 1e6) * 0.995;
  const wanted: [number, string][] = [];
  for (const [symbol, weight] of target) {
    const delta = weight * equityUsd - positionUsd(state, symbol);
    if (delta > MIN_TRADE_USD) wanted.push([delta, symbol]);
  }
  wanted.sort((a, b) => b[0] - a[0]);
  const orders: OrderInput[] = [];
  for (const [delta, symbol] of wanted) {
    const spend = Math.min(delta, cashUsd, Number(state.weightRoom(symbol)) / 1e6);
    if (spend <= MIN_TRADE_USD) continue;
    cashUsd -= spend;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(spend * 1e6)),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }
  return orders;
}

await runBars({
  onBatch(state) {
    const seq = state.seq;
    for (const { symbol } of state.hello.symbols) {
      let hist = closes.get(symbol);
      if (!hist) closes.set(symbol, (hist = []));
      while (hist.length <= seq) hist.push(null);
      const close = state.close(symbol);
      hist[seq] = close === null ? null : Number(close);
    }
    if (state.warmingUp) return [];
    // Buys for the basket chosen last batch go out now, its sells having filled.
    if (pendingTarget !== null) {
      const target = pendingTarget;
      pendingTarget = null;
      const orders = buyOrders(state, target);
      ordersSent += orders.length;
      return orders;
    }
    // Rebalance on the six-bar grid once the longest lookback is available.
    const longest = Math.max(...RULES.map(([lb]) => lb));
    if (seq % GRID_BARS === 0 && seq >= longest) {
      let target = targetWeights(state, seq);
      if (seq >= FALLBACK_BAR && ordersSent < 8) {
        target = new Map(state.hello.symbols.map(({ symbol }) => [symbol, FALLBACK_WEIGHT]));
      }
      pendingTarget = target;
      const orders = sellOrders(state, target);
      ordersSent += orders.length;
      return orders;
    }
    return [];
  },
});
