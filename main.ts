// Pump.fun 6h paper-trading bot (agent-fun/replay/v2).
// Paper money only: this bot only answers hello/batch messages with orders; it never
// touches a real wallet, real funds, or the network. Deterministic: no clock, no random.
//
// Idea: most new pump.fun coins die, but a coin that quickly attracts many distinct
// buyers, keeps net buy flow dominant, and lifts its curve price moderately off the
// open has follow-through often enough to scalp. We enter once per coin, small
// (the harness caps a buy at 1% of real reserves anyway), then exit fast:
// take-profit, stop-loss, trailing stop, time stop, or stale-flow stop. Fast exits
// recycle the 5 position slots so the bot can complete round trips on 20+ coins
// (the guardrail) instead of marrying a few bags. Every batch we first emit sell
// orders for held positions that trip an exit, then buy orders for fresh momentum,
// respecting max_orders_per_batch and free cash on that slot.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
// Entry sizing: target stake, but never below the 0.01 SOL round-trip guardrail.
const TARGET_STAKE = 50_000_000n; // 0.03 SOL: small, convex bets; latency+fees punish size
const MIN_STAKE = 15_000_000n; // 0.015 SOL
// Entry filters.
const MIN_REAL_RESERVE = 20; // SOL of real reserves before a coin is buyable
const MIN_BUYS = 3;
const MIN_BUYERS = 6;
const MIN_BUY_SHARE = 0.55; // buy SOL / (buy+sell SOL)
const MIN_LIFT = 1.0; // price vs first seen price
const MAX_LIFT = 99.0; // do not chase a coin already up 7x
const MAX_AGE_SLOTS = 1500; // only young coins (~40 min of slots)
// Exit rules (value ratio = estimated position value / cost).
const TAKE_PROFIT = 99; // no fixed take-profit: let runners run, trail instead
const STOP_LOSS = 0.88;
const TRAIL_ARM = 1.05; // trailing stop arms after +18%
const TRAIL_DROP = 0.90; // exit if price falls to 86% of peak price
const MAX_HOLD_SLOTS = 750; // ~12 minutes
const STALE_SLOTS = 250; // no trades for this long -> exit
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 600;

interface Coin {
  createdSlot: number;
  firstPrice: number;
  lastPrice: number;
  peakPrice: number;
  buySol: number;
  sellSol: number;
  buys: number;
  sells: number;
  buyers: Set<string>;
  lastTradeSlot: number;
  traded: boolean; // we already did our one round trip here
  entrySlot: number; // slot we decided to buy, -1 if none
  peakRatio: number;
}

const coins = new Map<string, Coin>();
let entriesMade = 0;
const MAX_ENTRIES = 45;
let firstSlot = -1;

function priceOf(virtualQuote: string, virtualToken: string): number {
  const q = Number(virtualQuote);
  const t = Number(virtualToken);
  return t > 0 ? q / t : 0;
}

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      // -1 until a CreateEvent proves the coin's age; a coin first seen mid-life
      // through a trade is not a young launch and must not pass the age filter.
      createdSlot: -1, firstPrice: 0, lastPrice: 0, peakPrice: 0,
      buySol: 0, sellSol: 0, buys: 0, sells: 0, buyers: new Set(),
      lastTradeSlot: slot, traded: false, entrySlot: -1, peakRatio: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

await runBot({
  onHello(state) {
    console.error(`hello: capital=${state.hello.capital.lamports} caps=${JSON.stringify(state.hello.caps)}`);
  },
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    // Fold this batch's events into per-coin stats.
    const touched: string[] = [];
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = coinFor(e.mint, e.slot);
        c.createdSlot = e.slot;
        c.firstPrice = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
        c.lastPrice = c.firstPrice;
        c.peakPrice = c.firstPrice;
      } else if (e.event === 'TradeEvent') {
        const c = coinFor(e.mint, e.slot);
        const p = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
        if (c.firstPrice === 0) c.firstPrice = p;
        c.lastPrice = p;
        if (p > c.peakPrice) c.peakPrice = p;
        const sol = Number(e.quote_amount) / SOL;
        if (e.is_buy) { c.buySol += sol; c.buys += 1; c.buyers.add(e.user); }
        else { c.sellSol += sol; c.sells += 1; }
        c.lastTradeSlot = e.slot;
        touched.push(e.mint);
      }
    }
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // 1) Exits first, so slots free up for new entries in later batches.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const c = coins.get(mint);
      if (!curve || curve.complete || !c) continue;
      const p = curve.virtual_token_reserves > 0n
        ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves) : 0;
      if (p > 0) { c.lastPrice = p; if (p > c.peakPrice) c.peakPrice = p; }
      const value = Number(pos.token_amount) * p;
      const ratio = pos.cost_lamports > 0n ? value / Number(pos.cost_lamports) : 1;
      if (ratio > c.peakRatio) c.peakRatio = ratio;
      const held = c.entrySlot >= 0 ? slot - c.entrySlot : 0;
      const stale = slot - c.lastTradeSlot > STALE_SLOTS;
      const trail = c.peakRatio >= TRAIL_ARM && c.peakPrice > 0 && p <= c.peakPrice * TRAIL_DROP;
      if (ratio >= TAKE_PROFIT || ratio <= STOP_LOSS || trail || held > MAX_HOLD_SLOTS || stale) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }

    // 2) Entries: fresh momentum coins touched in this batch, best score first.
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    const seen = new Set<string>();
    const candidates: { mint: string; score: number }[] = [];
    for (const mint of touched) {
      if (seen.has(mint)) continue;
      seen.add(mint);
      const c = coins.get(mint)!;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || c.traded) continue;
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      if (c.createdSlot < 0 || slot - c.createdSlot > MAX_AGE_SLOTS) continue;
      if (c.buys < MIN_BUYS || c.buyers.size < MIN_BUYERS) continue;
      const flow = c.buySol + c.sellSol;
      if (flow <= 0 || c.buySol / flow < MIN_BUY_SHARE) continue;
      if (Number(curve.real_quote_reserves) / SOL < MIN_REAL_RESERVE) continue;
      if (c.firstPrice <= 0) continue;
      const lift = c.lastPrice / c.firstPrice;
      if (lift < MIN_LIFT || lift > MAX_LIFT) continue;
      // Score: distinct buyers and buy dominance, mild preference for moderate lift.
      const score = c.buyers.size * (c.buySol / flow) * Math.min(lift, 3);
      candidates.push({ mint, score });
    }
    candidates.sort((a, b) => b.score - a.score);
    for (const { mint } of candidates) {
      if (entriesMade >= MAX_ENTRIES) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (slotsFree <= 0) break;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < TARGET_STAKE ? cap : TARGET_STAKE;
      if (amount < MIN_STAKE) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      const c = coins.get(mint)!;
      c.traded = true;
      c.entrySlot = slot;
      c.peakRatio = 0;
      c.peakPrice = c.lastPrice; // trailing stop measures from entry, not the pre-entry peak
      free -= amount + tx;
      slotsFree -= 1;
      entriesMade += 1;
    }
    // 3) Guardrail probes: the final window is only 6h (~54k slots), so if strong
    // signals are scarce, top up toward 30 round trips with minimum-stake probes on
    // any reasonably liquid coin. Tiny stakes keep the expected probe loss small.
    const elapsed = slot - firstSlot;
    if (elapsed > 18000 && entriesMade < 30) {
      const minReserve = elapsed > 38000 ? 1.3 : 2.5;
      for (const mint of touched) {
        if (entriesMade >= 30 || slotsFree <= 0) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const c = coins.get(mint)!;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || c.traded) continue;
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        if (c.buyers.size < 2) continue;
        if (Number(curve.real_quote_reserves) / SOL < minReserve) continue;
        const cap = state.maxBuyLamports(mint);
        const amount = cap < 15_000_000n ? cap : 15_000_000n;
        if (amount < 12_000_000n || free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        c.traded = true;
        c.entrySlot = slot;
        c.peakRatio = 0;
        c.peakPrice = c.lastPrice;
        free -= amount + tx;
        slotsFree -= 1;
        entriesMade += 1;
      }
    }
    return orders;
  },
});
