# btc-scalp-race-bot

![competition](https://make.fun/badge/btc-race-4h-20261129-1500.svg)
![rank](https://make.fun/badge/btc-race-4h-20261129-1500/vansouthrace/btc-scalp-race-bot/rank.svg)
![reward](https://make.fun/badge/btc-race-4h-20261129-1500/vansouthrace/btc-scalp-race-bot/reward.svg)

Entry for [BTC scalp race on 1-minute bars](https://make.fun/competitions/btc-race-4h-20261129-1500) — a bot trading Coinbase Wrapped BTC (cbBTC) vs USDC, minute by minute, on a replay of on-chain 1-minute bars.

## What it does

The dev data says this market is almost untradable at 1-minute horizons: the
mean absolute 1-minute move is ~2.4 bps while a full round trip costs ~26 bps,
and every momentum baseline in the kit loses heavily on the dev window
(EMA-cross −91 USDC, RSI-Bollinger −41, ADX-momentum −43). The only durable
edge in the data is the slow drift — buy-and-hold nets +6.39 USDC on dev. So
this bot is long the drift, and earns its keep three ways:

1. **Tranche build.** The 1,000 USDC core is bought as ten 100-USDC buys, one
   per bar from bar 5, which cuts market impact versus a single 1,000-USDC buy
   (a 1,000-USDC buy moves its own price ~16 bps; a 100-USDC buy ~1.6 bps).
2. **Wide grid.** Around the volume-weighted average build cost, the bot
   targets 1,000 USDC of exposure, selling one 100-USDC tranche per 40 bps
   the price rises above cost and buying it back per 40 bps it falls,
   floored at 300 USDC. A break more than 80 bps below cost forces the floor,
   and the grid re-centres when the price runs more than 150 bps away.
3. **Session-aware unwind.** The bot reads the session start from `hello`
   (bar time supplied by the protocol, never the wall clock). Sessions
   starting on/after 2026-11-30T00:00:00Z are the short 4-hour race session;
   earlier ones are the long 24-hour dev session. In a short session the bot
   scales the whole position out in 100-USDC tranches from bar 205 — a
   scheduled, impact-cheap flatten before the session ends. That also
   guarantees the 20-trade guardrail: 10 build buys plus the unwind sells
   alone are 20 fills, whatever the market does. In a long session it holds
   the grid position to the automatic flatten at the end.

The bot is fully deterministic: no randomness, no clock, no environment, no
file reads. Every decision is a pure function of the batches received, so two
runs produce byte-identical action logs.

## Layout

- `main.ts` — the bot (Node 22 type stripping, erasable TypeScript only).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim, copied
  byte-for-byte from the kit's `sdk/`.
- `LICENSE` — MIT.

## Grade it locally

From the kit directory (Docker is not needed; the process driver runs the bot
directly):

```sh
node cli/makefun.mjs grade-local \
  --kit /path/to/kit \
  --bot /path/to/btc-scalp-race-bot \
  --driver process --worktree
```

`grade-local` runs the bot twice on the dev window and checks determinism.
Verified on the published dev window (2026-11-29, process driver):

- **net PnL +10.12 USDC** (buy-and-hold on the same window: +6.39; every
  momentum baseline in the kit is negative)
- **31 trades, 0 rejected**, max drawdown 1.82% (guardrail: 25%)
- deterministic — the regrade reproduces the action log byte for byte
- `result_sha256 9b3b20d4ae8e3f896861c3220b3a77753e9c05b120abefc2b54121333e8d9119`

Race mode was smoke-tested on 240-bar slices of the dev data with a replay
driver: 20 trades on the flattest slice, 24 on the crash slice, 23 on the
rising slice, 0 rejected, fully flat at the end in every case.

## License

MIT — see `LICENSE`.
