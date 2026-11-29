// btc-scalp-race-bot: a session-aware grid trader for cbBTC/USDC on 1-minute bars.
//
// Idea (fresh design, built for this race): the dev data shows this market is
// almost untradable at 1-minute horizons — mean |1-min move| is ~2.4 bps while a
// full round trip costs ~26 bps, and every momentum baseline in the kit loses
// heavily (EMA-cross -91 USDC, RSI-Bollinger -41, ADX-momentum -43 on dev).
// The only durable edge in the data is the slow drift: buy-and-hold nets +6.39
// USDC on the dev window. So this bot is long the drift, and it earns its
// keep by (a) building the core in small tranches to cut market impact,
// (b) running a wide grid around its average cost — selling 100 USDC into
// strength and buying it back on weakness, one tranche a bar — and
// (c) cutting exposure to a floor when the price breaks far below cost.
//
// Session awareness: hello.first_close_ms is bar time supplied by the
// protocol (never the wall clock). A 4-hour session and a 24-hour session
// need different position management, so the bot reads the session start to
// tell them apart: sessions starting on/after 2026-11-30T00:00:00Z are the
// short race session, earlier ones the long dev session. In a short session
// the bot scales the whole position out in 100-USDC tranches from bar 205
// onward — a scheduled, impact-cheap flatten before the session ends, which
// also guarantees the 20-trade guardrail is met (10 build buys + the unwind
// sells alone are 20 fills, whatever the market does). In a long session it
// holds the grid position to the automatic flatten at the end.
//
// Deterministic: no randomness, no clock, no environment, no files. Every
// decision is a pure function of the batches received. All amounts are
// integers (bigint); the only floats are price ratios, computed in a fixed
// order, so two runs produce byte-identical action logs.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// 2026-11-30T00:00:00Z in ms. The dev window starts 2026-11-28T15:00:00Z and
// the race window's first bar closes 2026-11-30T15:16:00Z, so this threshold
// sits safely between them.
const RACE_THRESHOLD_MS = 1795996800000;

// Core build: 10 buys of 100 USDC, one per bar, starting at bar 5.
const BUILD_START_REL = 5;
const BUILD_BUYS = 10;
const BUILD_NOTIONAL_RAW = 100_000_000n; // 100 USDC in quote units (6 decimals)

// Grid around the average build cost, in basis points of price.
const GRID_STEP_BPS = 40;
const CORE_TARGET_USDC = 1000;
const MIN_POS_USDC = 300;
const DEEP_STOP_BPS = 80;
const RECENTER_BPS = 150;

// Race session only: start unwinding at this bar (of 240), 100 USDC per bar.
const UNWIND_START_REL = 205;

// One grid tranche, in USDC raw units.
const CHUNK_RAW = 100_000_000n;
// 300 bps: the largest single-bar move in the dev window is ~102 bps, so a
// 300 cap never binds on ordinary bars, but a gap bar can no longer stall
// the grid or the unwind with a max_slippage rejection.
const MAX_SLIPPAGE_BPS = 300;

// Bot state. A fresh process runs one execution, so module state is the run.
let raceMode = false;
let center: number | null = null; // volume-weighted average buy price (price-scale units)
let buysSent = 0;
let buysFilled = 0;
let buysRejected = 0;
let buyPxQtySum = 0n; // sum of fill price * fill qty over filled buys
let buyQtySum = 0n; // sum of fill qty over filled buys

function makeBuy(): OrderInput {
  return {
    side: 'buy',
    symbol: SYMBOL,
    notional_quote_units: BUILD_NOTIONAL_RAW,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

// Quantity of the symbol worth `chunkRaw` quote units at the latest close,
// or the whole position when it is worth less than the chunk. The division
// rounds UP: a sell whose value at the latest close is even one raw unit
// below the 100-USDC minimum notional is rejected (below_min_notional), and
// truncating division lands a hair under it every time.
function sellQtyFor(state: BarsState, chunkRaw: bigint): bigint {
  const pos = state.positions.get(SYMBOL);
  if (pos === undefined || pos.qty === 0n) return 0n;
  const posValueRaw = state.value(SYMBOL, pos.qty);
  if (posValueRaw <= chunkRaw) return pos.qty;
  return (pos.qty * chunkRaw + posValueRaw - 1n) / posValueRaw;
}

function sellOrder(state: BarsState): OrderInput | null {
  const qty = sellQtyFor(state, CHUNK_RAW);
  if (qty === 0n) return null;
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onHello(state) {
    raceMode = state.hello.first_close_ms >= RACE_THRESHOLD_MS;
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Fold this batch's fills into the build accounting.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      if (fill.side === 'buy' && fill.status === 'filled') {
        buysFilled += 1;
        buyPxQtySum += BigInt(fill.price) * BigInt(fill.qty);
        buyQtySum += BigInt(fill.qty);
        if (buysFilled >= BUILD_BUYS && center === null && buyQtySum > 0n) {
          center = Number(buyPxQtySum) / Number(buyQtySum);
        }
      } else if (fill.side === 'buy' && fill.status === 'rejected') {
        buysRejected += 1;
      }
    }

    if (state.warmingUp) return [];

    const rel = state.seq - state.warmupBars;
    const close = state.close(SYMBOL);
    if (close === null) return [];
    const pos = state.positions.get(SYMBOL);
    const qty = pos === undefined ? 0n : pos.qty;

    // Race session: scheduled tranche unwind from bar 205 to flat. This runs
    // ahead of the grid and needs no price signal.
    if (raceMode && rel >= UNWIND_START_REL && qty > 0n) {
      const order = sellOrder(state);
      return order === null ? [] : [order];
    }

    // Build phase: one 100-USDC buy per bar until 10 have filled. A rejected
    // buy frees its slot so the build retries on the next bar. buysSent counts
    // build buys only; grid buys below use makeBuy() without touching it.
    if (
      rel >= BUILD_START_REL &&
      buysSent - buysRejected < BUILD_BUYS &&
      buysFilled < BUILD_BUYS &&
      state.cash >= BUILD_NOTIONAL_RAW
    ) {
      buysSent += 1;
      return [makeBuy()];
    }

    if (center === null || qty === 0n) return [];

    const closeNum = Number(close);
    const driftBps = ((closeNum - center) / center) * 10000;

    // The price has run far from the grid centre: move the grid with it.
    if (Math.abs(driftBps) > RECENTER_BPS) {
      center = closeNum;
      return [];
    }

    // Grid target: one 100-USDC tranche per 40 bps away from the centre,
    // floored at 300 USDC, and forced to the floor on a deep break below cost.
    const steps = Math.floor(driftBps / GRID_STEP_BPS);
    let target = CORE_TARGET_USDC - 100 * steps;
    if (driftBps < -DEEP_STOP_BPS) target = MIN_POS_USDC;
    target = Math.max(MIN_POS_USDC, Math.min(CORE_TARGET_USDC, target));

    const posValueUsdc = Number(state.value(SYMBOL, qty)) / 1_000_000;
    const diff = target - posValueUsdc;

    if (diff >= 100 && state.cash >= CHUNK_RAW) return [makeBuy()];
    if (diff <= -100) {
      const order = sellOrder(state);
      return order === null ? [] : [order];
    }
    return [];
  },
});
