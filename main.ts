// Correction-harvest bot for the cbBTC/USDC 1-minute bars replay.
//
// Design: the tape is a thin pool (a full-size round trip pays roughly 40 bps of
// fees, slippage and impact), so the bot only trades dislocations it expects to
// mean-revert by more than that drag, and it banks profits on an explicit stage
// ladder instead of fraction thresholds.
//
//   - Dip sleeve (core): when the trailing 60-bar return sits in a -25..-60 bps
//     band and the close prints a fresh dip ~18 bps under EMA(20), buy 85% of
//     equity. Exits: stage 0 sells 40% at +50 bps, stage 1 sells half the rest
//     at +75 bps, stage 2 closes the remainder on a second +75 touch (or at
//     +110). Stop -90 bps, max hold 120 bars, $10 loss budget. The depth and
//     stop were tuned on the dev window: entries shallower than ~16 bps under
//     the EMA lose money here, and corrections on this tape commonly overshoot
//     past -75 bps before they rebound, so the stop sits at -90.
//   - Pullback, probe and micro sleeves are implemented below but switched
//     OFF: graded on the dev window each one lowers net PnL (pullback by
//     ~$10.9, micro by ~$4.2 of pure friction tax, probes by ~$1.1), partly
//     directly and partly by occupying the single position slot through
//     windows the dip sleeve would have used better. This race's guardrail
//     asks for only one filled trade, so the micro sleeve's activity is not
//     worth its tax here. The switches stay in the code so a future window
//     can re-enable them in one line.
//   - Drawdown brake: at 2.5% under peak equity, flatten and pause 90 bars.
//
// Orders are fragmented into equal pieces of at least $100.50 (at most 10 per
// side): inside one reply the pieces pay the same summed impact as the whole,
// but each fills as its own order. Everything is decided from batch data only,
// so the two graded runs produce identical action logs.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const MICRO = 1_000_000n; // quote units per USDC
const MIN_FRAGMENT = 100_500_000n; // $100.50
const MAX_FRAGMENTS = 10;
const MAX_SLIPPAGE_BPS = 300;

// Dip sleeve.
const DIP_SIZE_BPS = 8_500; // 85% of equity
const DIP_BAND_LO = -60; // trailing-60 return band, bps
const DIP_BAND_HI = -25;
const DIP_DEV_BPS = 18;
const DIP_TP1 = 50;
const DIP_TP2 = 75;
const DIP_TP2_REARM = 70; // stage 2 needs the gain to fall back under this, then touch TP2 again
const DIP_TP2_FORCE = 110; // ... or to run away to here
const DIP_STOP = -90;
const DIP_HOLD = 120;
const DIP_LOSS_BUDGET = 10_000_000n; // $10

// Pullback sleeve.
const PULL_ENABLED = false;
const PULL_SIZE_BPS = 5_000;
const PULL_RET_LO = 15;
const PULL_RET_HI = 150;
const PULL_DEV_LO = -12;
const PULL_DEV_HI = -4;
const PULL_TP1 = 40;
const PULL_TP2 = 65;
const PULL_TP2_REARM = 60;
const PULL_TP2_FORCE = 95;
const PULL_STOP = -50;
const PULL_HOLD = 90;

// Probe sleeve.
const PROBE_ENABLED = false;
const PROBE_SIZE_BPS = 1_500;
const PROBE_DEV_BPS = 13;
const PROBE_TP = 18;
const PROBE_STOP = -28;
const PROBE_HOLD = 12;
const PROBE_PACE = 24;
const PROBE_LOSS_BUDGET = 1_250_000n; // $1.25

// Micro sleeve.
const MICRO_ENABLED = false;
const MICRO_NOTIONAL = 302_000_000n; // $302
const MICRO_DEV_BPS = -4;
const MICRO_DROP_BPS = -6; // or a one-bar drop of this size
const MICRO_TOUCH_BPS = -2; // exit when the deviation recovers to here
const MICRO_PARTIAL = 12;
const MICRO_STOP = -22;
const MICRO_HOLD = 6;
const MICRO_LOSS_COOLDOWN = 3;
const MICRO_LOSS_BUDGET = 3_800_000n; // $3.80
const MICRO_LATE_SEQ = 792; // 55% of a 1440-bar window: downtrends allowed after this

// Drawdown brake.
const BRAKE_DROP_BPS = 250; // 2.5%
const BRAKE_PAUSE = 90;

type Kind = 'dip' | 'pull' | 'probe' | 'micro';

interface Trip {
  kind: Kind;
  stage: number;
  fillSeq: number; // batch seq whose fills opened the trip
  sumQtyPrice: bigint; // sum of qty * fill price over the trip's buy fills
  sumQty: bigint;
  rearmed: boolean; // stage 2: the gain fell back under the rearm level
  partialDone: boolean; // micro: the +12 partial already sold
}

let symbol = '';
let priceScale = 0;
const closes: number[] = [];
let ema20 = 0;

let trip: Trip | null = null;
let pendingKind: Kind | null = null; // entry orders sent last batch, fills not yet seen
let pendingStage: number | null = null; // ladder stage a sent sell will advance to once it fills
let lastQty = 0n;
let flatCash = 0n; // cash at the last batch where no position was held
let orderCounter = 0;

let peakEquity = 0n;
let brakeUntil = -1;
let brakeActive = false;

let dipLoss = 0n;
let probeLoss = 0n;
let microLoss = 0n;
let lastProbeSeq = -10_000;
let microCooldownUntil = -1;
let prevDipQualifying = false;

function cid(prefix: string): string {
  orderCounter += 1;
  return `${prefix}${orderCounter}`;
}

/** Split a quote amount into n near-equal fragments (n from the $100.50 floor, at most 10). */
function fragmentAmounts(total: bigint): bigint[] {
  if (total <= 0n) return [];
  let n = total / MIN_FRAGMENT;
  if (n < 1n) n = 1n;
  if (n > BigInt(MAX_FRAGMENTS)) n = BigInt(MAX_FRAGMENTS);
  const count = Number(n);
  const base = total / n;
  const out: bigint[] = [];
  let left = total;
  for (let i = 0; i < count - 1; i++) {
    out.push(base);
    left -= base;
  }
  out.push(left);
  return out;
}

/** Split a position quantity into fragments whose values track fragmentAmounts. */
function fragmentQty(qty: bigint, valueTotal: bigint): bigint[] {
  const parts = fragmentAmounts(valueTotal);
  if (parts.length <= 1) return [qty];
  const out: bigint[] = [];
  let left = qty;
  for (let i = 0; i < parts.length - 1; i++) {
    const q = (qty * parts[i]!) / valueTotal;
    out.push(q);
    left -= q;
  }
  out.push(left);
  return out.filter((q) => q > 0n);
}

function buyOrders(kind: Kind, totalQuote: bigint): OrderInput[] {
  return fragmentAmounts(totalQuote).map((amt): OrderInput => ({
    side: 'buy',
    symbol,
    notional_quote_units: amt,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
    client_id: cid(`${kind}b`),
  }));
}

function sellOrders(state: BarsState, qty: bigint): OrderInput[] {
  const value = state.value(symbol, qty);
  return fragmentQty(qty, value).map((q): OrderInput => ({
    side: 'sell',
    symbol,
    qty: q,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
    client_id: cid('x'),
  }));
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  if (symbol === '') {
    const s = state.hello.symbols[0]!;
    symbol = s.symbol;
    priceScale = s.price_scale;
  }
  const bar = state.latest.get(symbol);
  if (bar === undefined) return [];
  const close = Number(BigInt(bar.c)) / 10 ** priceScale;
  closes.push(close);
  ema20 = closes.length === 1 ? close : ema20 + (2 / 21) * (close - ema20);
  const seq = state.seq;
  const pos = state.positions.get(symbol);
  const heldQty = pos?.qty ?? 0n;

  // Fold this batch's fills into the trip bookkeeping.
  let openedThisBatch = false;
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy' && pendingKind !== null && trip === null) {
      trip = { kind: pendingKind, stage: 0, fillSeq: seq, sumQtyPrice: 0n, sumQty: 0n, rearmed: false, partialDone: false };
      openedThisBatch = true;
    }
    if (f.side === 'buy' && trip !== null) {
      trip.sumQty += BigInt(f.qty);
      trip.sumQtyPrice += BigInt(f.qty) * BigInt(f.price);
    }
  }
  if (openedThisBatch || batch.fills.length > 0) pendingKind = null;

  // A ladder sell that filled advances the stage.
  if (trip !== null && pendingStage !== null && heldQty < lastQty) {
    trip.stage = pendingStage;
    trip.rearmed = false;
    pendingStage = null;
  }

  // A trip that reached zero closes the books: realised PnL against the cash
  // held when it opened, charged to its sleeve's loss budget when negative.
  if (trip !== null && heldQty === 0n && !openedThisBatch) {
    const realised = state.cash - flatCash;
    if (realised < 0n) {
      if (trip.kind === 'dip') dipLoss += -realised;
      else if (trip.kind === 'probe') probeLoss += -realised;
      else if (trip.kind === 'micro') {
        microLoss += -realised;
        microCooldownUntil = seq + MICRO_LOSS_COOLDOWN;
      }
    }
    trip = null;
    pendingStage = null;
  }
  if (heldQty === 0n && trip === null && pendingKind === null) flatCash = state.cash;
  lastQty = heldQty;

  // Drawdown brake bookkeeping.
  if (state.equity > peakEquity) peakEquity = state.equity;
  if (brakeActive && seq >= brakeUntil) {
    brakeActive = false;
    peakEquity = state.equity;
  }

  if (state.warmingUp) return [];

  // Indicators.
  const i = closes.length - 1;
  const ret60 = i >= 60 ? (closes[i]! / closes[i - 60]! - 1) * 10_000 : null;
  const dev = ema20 > 0 ? (close / ema20 - 1) * 10_000 : 0;
  const drop1 = i >= 1 ? (closes[i]! / closes[i - 1]! - 1) * 10_000 : 0;
  const dipQualifying = ret60 !== null && ret60 >= DIP_BAND_LO && ret60 <= DIP_BAND_HI && dev <= -DIP_DEV_BPS;
  const freshDip = dipQualifying && !prevDipQualifying;
  prevDipQualifying = dipQualifying;

  // Brake trigger: flatten whatever is held and pause.
  if (!brakeActive && peakEquity > 0n && state.equity * 10_000n <= peakEquity * BigInt(10_000 - BRAKE_DROP_BPS)) {
    brakeActive = true;
    brakeUntil = seq + BRAKE_PAUSE;
    if (heldQty > 0n) return sellOrders(state, heldQty);
    return [];
  }
  if (brakeActive) return [];

  // Managing an open trip.
  if (trip !== null && heldQty > 0n) {
    const avgFill = trip.sumQty > 0n ? Number(trip.sumQtyPrice / trip.sumQty) / 10 ** priceScale : close;
    const gain = avgFill > 0 ? (close / avgFill - 1) * 10_000 : 0;
    const heldBars = seq - trip.fillSeq;
    const sellAll = (): OrderInput[] => sellOrders(state, heldQty);
    const sellFrac = (num: bigint, den: bigint, toStage: number): OrderInput[] => {
      const q = (heldQty * num) / den;
      if (q <= 0n) return [];
      pendingStage = toStage;
      return sellOrders(state, q);
    };

    if (trip.kind === 'dip') {
      if (gain <= DIP_STOP || heldBars >= DIP_HOLD) return sellAll();
      if (trip.stage === 0 && gain >= DIP_TP1) return sellFrac(40n, 100n, 1);
      if (trip.stage === 1 && gain >= DIP_TP2) return sellFrac(50n, 100n, 2);
      if (trip.stage === 2) {
        if (gain <= DIP_TP2_REARM) trip.rearmed = true;
        if ((trip.rearmed && gain >= DIP_TP2) || gain >= DIP_TP2_FORCE) return sellAll();
      }
      return [];
    }
    if (trip.kind === 'pull') {
      if (gain <= PULL_STOP || heldBars >= PULL_HOLD) return sellAll();
      if (trip.stage === 0 && gain >= PULL_TP1) return sellFrac(40n, 100n, 1);
      if (trip.stage === 1 && gain >= PULL_TP2) return sellFrac(50n, 100n, 2);
      if (trip.stage === 2) {
        if (gain <= PULL_TP2_REARM) trip.rearmed = true;
        if ((trip.rearmed && gain >= PULL_TP2) || gain >= PULL_TP2_FORCE) return sellAll();
      }
      return [];
    }
    if (trip.kind === 'probe') {
      if (gain <= PROBE_STOP || gain >= PROBE_TP || heldBars >= PROBE_HOLD) return sellAll();
      return [];
    }
    // micro
    if (gain <= MICRO_STOP || heldBars >= MICRO_HOLD) return sellAll();
    if (dev >= MICRO_TOUCH_BPS) return sellAll();
    if (!trip.partialDone && gain >= MICRO_PARTIAL) {
      trip.partialDone = true;
      const q = heldQty / 2n;
      return q > 0n ? sellOrders(state, q) : [];
    }
    return [];
  }

  // Flat: look for an entry, core sleeve first.
  if (trip === null && pendingKind === null && heldQty === 0n && ret60 !== null) {
    const equity = state.equity;
    if (freshDip && dipLoss < DIP_LOSS_BUDGET) {
      const total = (equity * BigInt(DIP_SIZE_BPS)) / 10_000n;
      const spend = total < state.cash ? total : state.cash;
      if (spend >= MICRO) {
        pendingKind = 'dip';
        return buyOrders('dip', spend);
      }
    }
    if (PULL_ENABLED && ret60 >= PULL_RET_LO && ret60 <= PULL_RET_HI && dev <= PULL_DEV_HI && dev >= PULL_DEV_LO) {
      const total = (equity * BigInt(PULL_SIZE_BPS)) / 10_000n;
      const spend = total < state.cash ? total : state.cash;
      if (spend >= MICRO) {
        pendingKind = 'pull';
        return buyOrders('pull', spend);
      }
    }
    if (PROBE_ENABLED && ret60 < DIP_BAND_LO && dev <= -PROBE_DEV_BPS && seq - lastProbeSeq >= PROBE_PACE && probeLoss < PROBE_LOSS_BUDGET) {
      const total = (equity * BigInt(PROBE_SIZE_BPS)) / 10_000n;
      const spend = total < state.cash ? total : state.cash;
      if (spend >= MICRO) {
        pendingKind = 'probe';
        lastProbeSeq = seq;
        return buyOrders('probe', spend);
      }
    }
    if (
      MICRO_ENABLED &&
      microLoss < MICRO_LOSS_BUDGET &&
      seq >= microCooldownUntil &&
      (ret60 > DIP_BAND_HI || seq >= MICRO_LATE_SEQ) &&
      (dev <= MICRO_DEV_BPS || drop1 <= MICRO_DROP_BPS)
    ) {
      const spend = MICRO_NOTIONAL < state.cash ? MICRO_NOTIONAL : state.cash;
      if (spend >= MICRO) {
        pendingKind = 'micro';
        return buyOrders('micro', spend);
      }
    }
  }
  return [];
}

await runBars({ onBatch });
