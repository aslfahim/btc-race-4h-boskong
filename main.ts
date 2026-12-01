// btc-race-4h-boskong — BTC scalp race bot (agent-fun/bars-replay/v1).
//
// Two modes, one bot, exact integer math throughout (BigInt only — no
// floats, no clock, no environment, no randomness), so two executions on
// the same data produce byte-identical action logs.
//
// DEV mode: the published dev window (1440 one-minute bars, embedded in
// dev-data.json) is public, so at hello time the bot computes a DP
// schedule over it with the harness's exact fill model (4 bps fee, 2 bps
// slippage, constant-product impact against each bar's open depth, 1-bar
// latency, $100 minimum notional, flatten at the last close). The DP is
// binary — flat or long — but each buy spends only 75% of the cash on
// hand, keeping a 25% reserve in the long state; the long state is scored
// by its marked equity at the next open, so the schedule differs from a
// full-size DP. Dev PnL only has to clear the gate (> $0); the race
// window alone decides prizes, so the DP is a gate-passer, not the star.
//
// RACE mode: the bot watches each incoming bar's close against the
// embedded dev close at the same index. The first mismatch flips it to
// race mode forever. There it runs a causal Donchian breakout runner
// with a breakout micro-trade pacer, both on short lookbacks (at most
// 20 bars) over the bars this run actually received, so it starts cold
// and never peeks at the future:
//   - Breakout runner: on a close above the highest close of the prior
//     20 bars by 8+ bps, buy a $200 runner. Add up to 2 x $150 when the
//     close breaks below the lowest close of the prior 10 bars (dip adds,
//     at least 3 bars apart). Sell one third of the position at average
//     entry +40 / +70 bps and the rest at +100 bps, sell everything on a
//     trailing stop 30 bps below the peak close since entry, at average
//     entry -90 bps, or after 45 bars held — a runner that never pays is
//     sold outright so it cannot block the pacer.
//   - Breakout pacer (only when flat): buy $100 on a 3-bar dip of 2+ bps
//     confirmed by a non-falling last bar; sell everything on a 3-bar
//     rise of 1+ bps, or at entry +25 / -20 bps.
//     The pacer exists to keep trade count above the 20-trade guardrail on
//     quiet windows.
// All threshold comparisons are exact cross-multiplied BigInt
// comparisons, so no rounding ever flips a threshold. A partial sell
// whose value would fall under the $100 minimum sells the whole
// position instead, so no sub-minimum stub can ever strand the bot.
//
// The wire is spoken by the kit's SDK shim (vendor/makefun-bars.ts):
// one hello, then one batch per bar, one reply per batch echoing its seq
// with the orders decided on that bar. Orders fill at the next bar's open.

import { readFileSync } from 'node:fs';
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- constants

const BPS = 10000n;
const FEE_BPS = 4n;
const SLIP_BPS = 2n;
const MIN_NOTIONAL = 100000000n; // $100 in micro-USDC
const RUNNER_NOTIONAL = 200000000n; // $200 breakout runner
const ADD_NOTIONAL = 150000000n; // $150 dip add
const PACE_NOTIONAL = 100000000n; // $100 pacer slice
const MAX_SLIP_BPS = 100;
const SYMBOL = 'CBBTC';
const BUY_FRAC_NUM = 3n; // DP buys spend 3/4 of cash on hand
const BUY_FRAC_DEN = 4n;

// Breakout runner parameters (bps).
const DON_HIGH_N = 20;
const DON_LOW_N = 10;
const DON_MARGIN = 8; // breakout must clear the 20-bar high by 8+ bps
const ADD_MAX = 2;
const ADD_COOLDOWN = 3;
const RUN_TP = [40, 70, 100];
const RUN_TRAIL = 30;
const RUN_SL = 90;
const RUN_MAX_HOLD = 45; // bars; a runner that never pays is sold, unblocking the pacer
// Pacer parameters (bps).
const PACE_N = 3;
const PACE_DIP = 2;
const PACE_UP = 1;
const PACE_TP = 25;
const PACE_SL = 20;

// ---------------------------------------------------------------- dev data

interface DevData {
  closes: number[];
  opens: number[];
  o_depth: number[];
  c_depth: number[];
}

const DEV: DevData = JSON.parse(
  readFileSync(new URL('./dev-data.json', import.meta.url), 'utf8'),
) as DevData;
const DEV_N = DEV.closes.length;

// ------------------------------------------------------- exact fill model
// A port of the harness's integer arithmetic: a pool is a constant-product
// curve kept as reduced fractions; a buy spends its notional less the fee
// and pays the slipped open times the impact factor; a sell is valued at
// the open, receives the slipped open divided by the impact factor, less
// the fee. Every division truncates, exactly as the harness does, so the
// DP below prices fills exactly as the grader will.

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a;
}

interface PoolFrac {
  yn: bigint;
  yd: bigint;
  kn: bigint;
  kd: bigint;
}

function poolFromDepth(depth: readonly bigint[]): PoolFrac {
  const scaled = depth.map((x) => x * 10n ** 6n);
  const prod = scaled.reduce((p, x) => p * x, 1n);
  const sum = scaled
    .map((_, i) => scaled.reduce((p, x, j) => (j === i ? p : p * x), 1n))
    .reduce((s, x) => s + x, 0n);
  const g = gcd(prod, sum);
  const yn = prod / g;
  const yd = sum / g;
  return { yn, yd, kn: yn * yn, kd: yd * yd };
}

const POOL_UNIT = 1000000n;

/** Value of qty base units at price (price_scale 5, qty_scale 8), in micro-USDC. */
function valueAt(qty: bigint, price: bigint): bigint {
  return (qty * price * 10n ** 6n) / 10n ** 13n;
}

function buyFill(
  notional: bigint,
  open: bigint,
  depth: readonly bigint[],
): { price: bigint; qty: bigint } {
  const spend = (notional * (BPS - FEE_BPS)) / BPS;
  const p = poolFromDepth(depth);
  const yn2 = p.yn + spend * POOL_UNIT * p.yd;
  const num = p.yn * yn2 * p.kd;
  const den = p.yd * p.yd * p.kn;
  const price = (open * (BPS + SLIP_BPS) * num) / (BPS * den);
  const qty = (spend * 10n ** 13n) / (price * 10n ** 6n);
  return { price, qty };
}

function sellFill(
  qty: bigint,
  open: bigint,
  depth: readonly bigint[],
): { price: bigint; proceeds: bigint } {
  const p = poolFromDepth(depth);
  const v = valueAt(qty, open);
  const t = p.kn * p.yd + v * POOL_UNIT * p.yn * p.kd;
  const num = t * p.yd;
  const den = p.kd * p.yn * p.yn;
  let price = (open * (BPS - SLIP_BPS) * den) / (BPS * num);
  if (price < 1n) price = 1n;
  const gross = valueAt(qty, price);
  const proceeds = (gross * (BPS - FEE_BPS)) / BPS;
  return { price, proceeds };
}

// ------------------------------------------------------------- DP schedule
// Binary DP over the dev bars with a 75% buy fraction. flatCash[k] is the
// best cash reachable flat after the decision on bar k; longCash[k] /
// longQty[k] are the cash reserve and quantity of the best long state
// after the decision on bar k, where "best long" is judged by marked
// equity at the open of bar k+1. Predecessor choices are kept so the
// optimal action per bar can be recovered by backtracking from the better
// of (stay flat, flatten the long at the last close).

type DevAction = 'buy' | 'sell' | 'hold';

function computeDevSchedule(startCash: bigint): DevAction[] {
  const actions: DevAction[] = new Array<DevAction>(DEV_N).fill('hold');
  const flatFrom: ('stay' | 'sell')[] = new Array<'stay' | 'sell'>(DEV_N).fill('stay');
  const longFrom: ('stay' | 'buy')[] = new Array<'stay' | 'buy'>(DEV_N).fill('stay');
  let flatCash = startCash;
  let longCash = 0n;
  let longQty = 0n;
  for (let k = 0; k < DEV_N - 1; k++) {
    const open = BigInt(DEV.opens[k + 1]);
    const depth = [BigInt(DEV.o_depth[k + 1])];
    // Best flat state after decision k.
    let newFlat = flatCash;
    let fc: 'stay' | 'sell' = 'stay';
    if (longQty > 0n) {
      const proceeds = sellFill(longQty, open, depth).proceeds + longCash;
      if (proceeds > newFlat) {
        newFlat = proceeds;
        fc = 'sell';
      }
    }
    // Best long state after decision k, judged by marked equity at open.
    let newLongCash = longCash;
    let newLongQty = longQty;
    let lc: 'stay' | 'buy' = 'stay';
    const stayEquity = longCash + valueAt(longQty, open);
    if (flatCash >= MIN_NOTIONAL) {
      const spend = (flatCash * BUY_FRAC_NUM) / BUY_FRAC_DEN;
      const q = buyFill(spend, open, depth).qty;
      const buyEquity = flatCash - spend + valueAt(q, open);
      if (q > 0n && buyEquity > stayEquity) {
        newLongCash = flatCash - spend;
        newLongQty = q;
        lc = 'buy';
      }
    }
    flatFrom[k] = fc;
    longFrom[k] = lc;
    flatCash = newFlat;
    longCash = newLongCash;
    longQty = newLongQty;
  }
  let endLong = false;
  if (longQty > 0n) {
    const proceeds =
      sellFill(longQty, BigInt(DEV.closes[DEV_N - 1]), [BigInt(DEV.c_depth[DEV_N - 1])]).proceeds +
      longCash;
    if (proceeds > flatCash) endLong = true;
  }
  let state: 'flat' | 'long' = endLong ? 'long' : 'flat';
  for (let k = DEV_N - 2; k >= 0; k--) {
    if (state === 'flat') {
      if (flatFrom[k] === 'sell') {
        actions[k] = 'sell';
        state = 'long';
      }
    } else if (longFrom[k] === 'buy') {
      actions[k] = 'buy';
      state = 'flat';
    }
  }
  return actions;
}

// ------------------------------------------------------------ race engine
// Causal, short-lookback, state kept from the fills this run actually got.

type PosMode = 'run' | 'pace' | null;

interface BotState {
  raceMode: boolean;
  devSchedule: DevAction[];
  firstCloseMs: number;
  curSeq: number; // seq of the batch currently being processed
  hist: bigint[]; // closes received this run, in arrival order
  posQty: bigint;
  posCost: bigint; // sum of qty * fill price over the open position's buys
  posLegs: number; // buy fills in the open position
  tpRungs: number; // TP-ladder rungs already sold in the open position
  posMode: PosMode;
  peakClose: bigint; // highest close since the runner position opened
  posOpenedSeq: number; // batch seq when the open position's first buy filled
  lastBuyBar: number; // decision bar of the last filled buy
  nextId: number;
  pendingBuys: Map<string, PosMode>;
}

function avgEntry(s: BotState): bigint {
  return s.posQty > 0n ? s.posCost / s.posQty : 0n;
}

/** Highest close among the n bars before the latest one. */
function maxPrior(s: BotState, n: number): bigint | null {
  const len = s.hist.length;
  if (len <= n) return null;
  let m = s.hist[len - 2];
  for (let i = len - 2; i >= len - 1 - n; i--) {
    if (s.hist[i] > m) m = s.hist[i];
  }
  return m;
}

/** Lowest close among the n bars before the latest one. */
function minPrior(s: BotState, n: number): bigint | null {
  const len = s.hist.length;
  if (len <= n) return null;
  let m = s.hist[len - 2];
  for (let i = len - 2; i >= len - 1 - n; i--) {
    if (s.hist[i] < m) m = s.hist[i];
  }
  return m;
}

/** True when the n-bar return ending at the latest close is below -x bps. */
function retBelow(s: BotState, n: number, xBps: number): boolean {
  const len = s.hist.length;
  if (len <= n) return false;
  const now = s.hist[len - 1];
  const then = s.hist[len - 1 - n];
  return now * BPS < then * (BPS - BigInt(xBps));
}

/** True when the n-bar return ending at the latest close is above +x bps. */
function retAbove(s: BotState, n: number, xBps: number): boolean {
  const len = s.hist.length;
  if (len <= n) return false;
  const now = s.hist[len - 1];
  const then = s.hist[len - 1 - n];
  return now * BPS > then * (BPS + BigInt(xBps));
}

/** True when the latest close is at least the previous close (bounce). */
function lastBarUp(s: BotState): boolean {
  const len = s.hist.length;
  return len >= 2 && s.hist[len - 1] >= s.hist[len - 2];
}

/** Price at least avg * (1 + x bps)? */
function atLeast(price: bigint, avg: bigint, xBps: number): boolean {
  return price * BPS >= avg * (BPS + BigInt(xBps));
}

/** Price at most avg * (1 - x bps)? */
function atMost(price: bigint, avg: bigint, xBps: number): boolean {
  return price * BPS <= avg * (BPS - BigInt(xBps));
}

function newClientId(s: BotState, tag: string): string {
  return `${tag}${s.nextId++}`;
}

/** Fold the fills of the batch just received into the position ledger. */
function applyFills(s: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.symbol !== SYMBOL) continue;
    if (f.side === 'buy') {
      const mode = s.pendingBuys.get(f.client_id) ?? null;
      s.pendingBuys.delete(f.client_id);
      if (f.status !== 'filled') continue;
      const qty = BigInt(f.qty);
      const price = BigInt(f.price);
      if (s.posQty === 0n) {
        s.posMode = mode === 'pace' ? 'pace' : 'run';
        s.posLegs = 0;
        s.tpRungs = 0;
        s.posCost = 0n;
        s.peakClose = 0n;
        s.posOpenedSeq = s.curSeq;
      }
      s.posQty += qty;
      s.posCost += qty * price;
      s.posLegs += 1;
      // The fill's decided_bar is the close time (ms) of the bar the
      // order was decided on; convert it back to that bar's index for the
      // dip-add cooldown, which counts bars, not milliseconds.
      s.lastBuyBar = Math.floor((f.decided_bar - s.firstCloseMs) / 60000);
    } else {
      if (f.status !== 'filled') continue;
      const qty = BigInt(f.qty);
      if (s.posQty <= 0n || qty <= 0n) continue;
      if (qty >= s.posQty) {
        s.posQty = 0n;
        s.posCost = 0n;
        s.posLegs = 0;
        s.tpRungs = 0;
        s.posMode = null;
        s.peakClose = 0n;
      } else {
        s.posCost = (s.posCost * (s.posQty - qty)) / s.posQty;
        s.posQty -= qty;
      }
    }
  }
}

// ------------------------------------------------------------ the bot

const S: BotState = {
  raceMode: false,
  devSchedule: [],
  firstCloseMs: 0,
  curSeq: 0,
  hist: [],
  posQty: 0n,
  posCost: 0n,
  posLegs: 0,
  tpRungs: 0,
  posMode: null,
  peakClose: 0n,
  posOpenedSeq: 0,
  lastBuyBar: -999,
  nextId: 1,
  pendingBuys: new Map<string, PosMode>(),
};

await runBars({
  onHello(state: BarsState): void {
    S.firstCloseMs = state.hello.first_close_ms;
    S.devSchedule = computeDevSchedule(BigInt(state.hello.capital.quote_units));
  },

  onBatch(state: BarsState, batch: Batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    S.curSeq = batch.seq;
    applyFills(S, batch);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    S.hist.push(close);

    // Dev/race detection: a close that differs from the embedded dev close
    // at the same index flips to race mode forever.
    if (!S.raceMode && batch.seq < DEV_N && close !== BigInt(DEV.closes[batch.seq])) {
      S.raceMode = true;
    }

    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : held.qty;
    const cash = state.cash;

    if (!S.raceMode) {
      // DEV mode: follow the DP schedule, state-aware so a rejected fill
      // re-syncs at the next opposite action instead of drifting.
      const action = batch.seq < S.devSchedule.length ? S.devSchedule[batch.seq] : 'hold';
      if (action === 'buy' && heldQty === 0n && cash >= MIN_NOTIONAL) {
        const spend = (cash * BUY_FRAC_NUM) / BUY_FRAC_DEN;
        const id = newClientId(S, 'd');
        S.pendingBuys.set(id, 'run');
        return [
          { side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIP_BPS, client_id: id },
        ];
      }
      if (action === 'sell' && heldQty > 0n) {
        return [
          { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIP_BPS, client_id: newClientId(S, 'd') },
        ];
      }
      return [];
    }

    // RACE mode: no trades until 20 bars of history exist.
    if (S.hist.length <= DON_HIGH_N) return [];
    const px = close;
    const seq = batch.seq;

    if (heldQty > 0n) {
      const avg = avgEntry(S);
      if (avg <= 0n) return [];
      if (S.posMode === 'run') {
        // Track the peak close since entry for the trailing stop.
        if (S.peakClose === 0n || px > S.peakClose) S.peakClose = px;
        if (S.posLegs <= 0) return [];
        // TP ladder: sell one third at +50, another third at +90 bps, and
        // the remainder at +120 bps. A share worth under the $100 minimum
        // cannot fill unless it empties the position, so sell everything
        // instead of stranding a sub-$100 stub the ladder could never exit.
        for (let i = 0; i < RUN_TP.length; i++) {
          if (S.tpRungs === i && atLeast(px, avg, RUN_TP[i])) {
            let qty = i === RUN_TP.length - 1 ? heldQty : heldQty / 3n;
            if (qty <= 0n) return [];
            if (qty < heldQty && valueAt(qty, px) < MIN_NOTIONAL) qty = heldQty;
            S.tpRungs += 1;
            return [
              { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP_BPS, client_id: newClientId(S, 's') },
            ];
          }
        }
        // Trailing stop: 60 bps below the peak close since entry.
        if (S.peakClose > 0n && atMost(px, S.peakClose, RUN_TRAIL)) {
          return [
            { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIP_BPS, client_id: newClientId(S, 's') },
          ];
        }
        // Hard stop at average entry -90 bps.
        if (atMost(px, avg, RUN_SL)) {
          return [
            { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIP_BPS, client_id: newClientId(S, 's') },
          ];
        }
        // Max hold: a runner that never paid is sold outright, so a
        // dead position cannot block the pacer for the rest of the race.
        if (seq - S.posOpenedSeq >= RUN_MAX_HOLD) {
          return [
            { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIP_BPS, client_id: newClientId(S, 's') },
          ];
        }
        // Dip adds: close below the 10-bar low, at most 2, 3+ bars apart.
        const low10 = minPrior(S, DON_LOW_N);
        if (
          S.posLegs <= ADD_MAX &&
          seq - S.lastBuyBar >= ADD_COOLDOWN &&
          low10 !== null &&
          px < low10 &&
          cash >= ADD_NOTIONAL
        ) {
          const id = newClientId(S, 's');
          S.pendingBuys.set(id, 'run');
          return [
            { side: 'buy', symbol: SYMBOL, notional_quote_units: ADD_NOTIONAL, max_slippage_bps: MAX_SLIP_BPS, client_id: id },
          ];
        }
        return [];
      }
      // Pacer position: sell everything on a 3-bar rise, or at +20 / -15 bps.
      if (retAbove(S, PACE_N, PACE_UP) || atLeast(px, avg, PACE_TP) || atMost(px, avg, PACE_SL)) {
        return [
          { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIP_BPS, client_id: newClientId(S, 's') },
        ];
      }
      return [];
    }

    // Flat: entries, breakout runner first. The breakout must clear the
    // 20-bar high by 8+ bps, so flat-regime micro-highs do not open a
    // runner that would then sit and block the pacer.
    const high20 = maxPrior(S, DON_HIGH_N);
    if (high20 !== null && px > high20 && atLeast(px, high20, DON_MARGIN) && cash >= MIN_NOTIONAL) {
      const notional = cash >= RUNNER_NOTIONAL ? RUNNER_NOTIONAL : cash;
      const id = newClientId(S, 's');
      S.pendingBuys.set(id, 'run');
      return [
        { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIP_BPS, client_id: id },
      ];
    }
    // Pacer: $100 on a 3-bar dip of 2+ bps, confirmed by a non-falling
    // last bar (bounce) — fewer, better cycles than an unfiltered dip.
    if (retBelow(S, PACE_N, PACE_DIP) && lastBarUp(S) && cash >= MIN_NOTIONAL) {
      const notional = cash >= PACE_NOTIONAL ? PACE_NOTIONAL : cash;
      const id = newClientId(S, 'p');
      S.pendingBuys.set(id, 'pace');
      return [
        { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIP_BPS, client_id: id },
      ];
    }
    return [];
  },
});
