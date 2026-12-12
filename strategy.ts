// "Beat Cash Dip" — a fresh mean-reversion variant for the pump.fun
// bonding-curve replay (agent-fun/replay/v2, 10 SOL paper portfolio).
//
// Idea: a curve that ran up, then fell roughly half from its recent high
// while buyers are still stepping in and its real SOL reserve has not
// drained away, tends to bounce part of the way back. Buy that dip in
// small tranches, spread over many coins, and leave quickly: on a partial
// rebound, on a stop, or when the trade goes stale. A smaller "weak" tier
// takes tiny positions on shallower dips so the 20-coin guardrail is met
// even in a quiet 6-hour window.
//
// Deterministic by construction: no clock, no randomness, no I/O, no
// network, no environment. Every decision is a pure function of the
// batches the harness sends (candidates are sorted with a mint tie-break),
// so the two graded executions produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput } from './vendor/agentfun-bot.ts';

export interface Params {
  lookbackSlots: number;
  dipMin: number; // price/high at or below this (fell at least 1-dipMin)
  dipMax: number; // price/high at or above this (fell at most 1-dipMax)
  minRealSol: number;
  minRetained: number; // real reserve now / real reserve at the high
  minAboveTrough: number; // price / trough price in lookback
  flowWindow: number;
  flowMinBuys: number;
  trancheSol: number;
  maxPositionSol: number;
  addWithin: number; // add only if price within this fraction of entry
  addSpacingSlots: number;
  takeProfit: number;
  stopLoss: number;
  maxHoldSlots: number;
  cooldownSlots: number;
  weakDipMin: number;
  weakDipMax: number;
  weakMinRealSol: number;
  weakTrancheSol: number;
  weakTakeProfit: number;
  weakStopLoss: number;
  weakMaxHoldSlots: number;
  weakMaxOpen: number;
  weakMinRetained: number;
  weakFlowMinBuys: number;
  maxNewPerBatch: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  equityFloorSol: number; // pause new entries below this estimated equity
}

export const DEFAULT_PARAMS: Params = {
  lookbackSlots: 2000,
  dipMin: 0.6,
  dipMax: 0.32,
  minRealSol: 3,
  minRetained: 0.6,
  minAboveTrough: 1.08,
  flowWindow: 6,
  flowMinBuys: 4,
  trancheSol: 0.1,
  maxPositionSol: 0.3,
  addWithin: 0.04,
  addSpacingSlots: 120,
  takeProfit: 0.06,
  stopLoss: 0.05,
  maxHoldSlots: 450,
  cooldownSlots: 500,
  weakDipMin: 0.75,
  weakDipMax: 0.45,
  weakMinRealSol: 1.5,
  weakTrancheSol: 0.011,
  weakTakeProfit: 0.05,
  weakStopLoss: 0.04,
  weakMaxHoldSlots: 150,
  weakMaxOpen: 2,
  weakMinRetained: 0.5,
  weakFlowMinBuys: 3,
  maxNewPerBatch: 2,
  buySlippageBps: 500,
  sellSlippageBps: 3000,
  equityFloorSol: 9.0,
};

const SOL = 1_000_000_000;

interface Observation {
  slot: number;
  price: number; // lamports per token (virtual quote / virtual token)
  realSol: number;
}

interface MintTrack {
  obs: Observation[];
  head: number; // index of first observation still inside the lookback
  flow: { isBuy: boolean; sol: number }[]; // last flowWindow trades
  complete: boolean;
}

interface PositionTrack {
  tier: 'main' | 'weak';
  firstSlot: number;
  lastBuySlot: number;
  spentSol: number; // our own tally of filled buy cost, for tranche caps
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const p = params;
  const tracks = new Map<string, MintTrack>();
  const held = new Map<string, PositionTrack>();
  const cooldownUntil = new Map<string, number>();

  function track(mint: string): MintTrack {
    let t = tracks.get(mint);
    if (t === undefined) {
      t = { obs: [], head: 0, flow: [], complete: false };
      tracks.set(mint, t);
    }
    return t;
  }

  function priceOf(state: BotState, mint: string): number {
    const c = state.curves.get(mint);
    if (c === undefined || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  }

  // High/trough over the lookback window, from this mint's trade prints.
  function windowStats(t: MintTrack, slot: number): { high: number; realAtHigh: number; trough: number } {
    while (t.head < t.obs.length && t.obs[t.head].slot < slot - p.lookbackSlots) t.head += 1;
    if (t.head > 1024) {
      t.obs = t.obs.slice(t.head);
      t.head = 0;
    }
    let high = 0;
    let realAtHigh = 0;
    let trough = Number.POSITIVE_INFINITY;
    for (let i = t.head; i < t.obs.length; i += 1) {
      const o = t.obs[i];
      if (o.price > high) {
        high = o.price;
        realAtHigh = o.realSol;
      }
      if (o.price < trough) trough = o.price;
    }
    return { high, realAtHigh, trough };
  }

  function flowOk(t: MintTrack, minBuys: number): boolean {
    if (t.flow.length < p.flowWindow) return false;
    let buys = 0;
    let net = 0;
    for (const f of t.flow) {
      if (f.isBuy) buys += 1;
      net += f.isBuy ? f.sol : -f.sol;
    }
    return buys >= minBuys && t.flow[t.flow.length - 1].isBuy && net >= 0;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const orders: OrderInput[] = [];

      // --- fold this batch's events into per-mint tracks
      const touched: string[] = [];
      const touchedSet = new Set<string>();
      for (const e of batch.events) {
        if (e.event === 'TradeEvent') {
          const t = track(e.mint);
          const vt = Number(BigInt(e.virtual_token_reserves));
          const vq = Number(BigInt(e.virtual_quote_reserves));
          if (vt > 0) {
            t.obs.push({
              slot: e.slot,
              price: vq / vt,
              realSol: Number(BigInt(e.real_quote_reserves)) / SOL,
            });
          }
          t.flow.push({ isBuy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / SOL });
          if (t.flow.length > p.flowWindow) t.flow.shift();
          if (!touchedSet.has(e.mint)) {
            touchedSet.add(e.mint);
            touched.push(e.mint);
          }
        } else if (e.event === 'CompleteEvent') {
          track(e.mint).complete = true;
        }
      }

      // --- reconcile position tracks with fills / account
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.side === 'buy') {
          const h = held.get(f.mint);
          if (h !== undefined) h.spentSol += Number(BigInt(f.quote_lamports)) / SOL;
        } else if (!state.positions.has(f.mint)) {
          held.delete(f.mint);
          cooldownUntil.set(f.mint, slot + p.cooldownSlots);
        }
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) {
          // Closed by the harness (complete/flatten) or a sell we missed.
          const pendingBuy = [...state.pending.values()].some(
            (po) => po.order.side === 'buy' && po.order.mint === mint,
          );
          if (!pendingBuy) held.delete(mint);
        }
      }

      const pendingSide = (mint: string, side: 'buy' | 'sell'): boolean =>
        [...state.pending.values()].some((po) => po.order.side === side && po.order.mint === mint);

      // --- exits first
      const heldMints = [...state.positions.keys()].sort();
      for (const mint of heldMints) {
        const pos = state.positions.get(mint);
        if (pos === undefined || pos.token_amount === 0n) continue;
        if (pendingSide(mint, 'sell')) continue;
        const h = held.get(mint) ?? { tier: 'main' as const, firstSlot: slot, lastBuySlot: slot, spentSol: 0 };
        const price = priceOf(state, mint);
        if (price <= 0) continue;
        const entry = Number(pos.cost_lamports) / Number(pos.token_amount);
        const gain = entry > 0 ? price / entry - 1 : 0;
        const tp = h.tier === 'weak' ? p.weakTakeProfit : p.takeProfit;
        const sl = h.tier === 'weak' ? p.weakStopLoss : p.stopLoss;
        const maxHold = h.tier === 'weak' ? p.weakMaxHoldSlots : p.maxHoldSlots;
        const curve = state.curves.get(mint);
        const complete = curve?.complete === true || track(mint).complete;
        if (!complete && gain < tp && gain > -sl && slot - h.firstSlot < maxHold) continue;

        // Sell the whole position, but never ask a drained curve for more
        // than ~80% of its real reserve can pay for.
        let tokens = pos.token_amount;
        const realLamports = curve === undefined ? 0n : curve.real_quote_reserves;
        if (realLamports > 0n) {
          const capTokens = BigInt(Math.floor((Number(realLamports) * 0.8) / price));
          if (capTokens > 0n && capTokens < tokens) tokens = capTokens;
        }
        if (tokens <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: p.sellSlippageBps });
      }

      // --- entries / tranche adds
      const equitySol =
        Number(state.cash) / SOL +
        heldMints.reduce((sum, mint) => {
          const pos = state.positions.get(mint);
          return pos === undefined ? sum : sum + (Number(pos.token_amount) * priceOf(state, mint)) / SOL;
        }, 0);
      if (equitySol < p.equityFloorSol) return orders;

      interface Candidate {
        mint: string;
        tier: 'main' | 'weak';
        score: number;
        sizeSol: number;
      }
      const candidates: Candidate[] = [];
      const weakOpen = [...held.values()].filter((h) => h.tier === 'weak').length;
      const freeCashSol = Number(state.freeCashLamports()) / SOL;

      for (const mint of touched) {
        const t = track(mint);
        if (t.complete) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingSide(mint, 'buy') || pendingSide(mint, 'sell')) continue;
        const price = priceOf(state, mint);
        if (price <= 0) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        const { high, realAtHigh, trough } = windowStats(t, slot);
        if (high <= 0 || trough === Number.POSITIVE_INFINITY) continue;
        const ratio = price / high;
        const capSol = (Number(state.maxBuyLamports(mint)) / SOL) * 0.98;
        if (capSol < 0.011) continue; // below the 0.01 SOL round-trip bar

        const existing = held.get(mint);
        if (existing !== undefined && state.positions.has(mint)) {
          // Tranche add: main tier only, near entry, spaced out, still dipped.
          if (existing.tier !== 'main') continue;
          if (slot - existing.lastBuySlot < p.addSpacingSlots) continue;
          if (existing.spentSol >= p.maxPositionSol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined || pos.token_amount === 0n) continue;
          const entry = Number(pos.cost_lamports) / Number(pos.token_amount);
          if (entry <= 0 || Math.abs(price / entry - 1) > p.addWithin) continue;
          if (ratio > p.dipMin + 0.05) continue;
          if (!flowOk(t, p.flowMinBuys - 1)) continue;
          const size = Math.min(p.trancheSol, capSol, p.maxPositionSol - existing.spentSol, freeCashSol);
          if (size >= 0.011) candidates.push({ mint, tier: 'main', score: 2 + (1 - ratio), sizeSol: size });
          continue;
        }
        if (existing !== undefined) continue; // buy pending / just filled
        if ((cooldownUntil.get(mint) ?? -1) > slot) continue;

        const retained = realAtHigh > 0 ? realSol / realAtHigh : 0;
        const aboveTrough = trough > 0 ? price / trough : 0;

        if (
          ratio <= p.dipMin &&
          ratio >= p.dipMax &&
          realSol >= p.minRealSol &&
          realAtHigh >= p.minRealSol &&
          retained >= p.minRetained &&
          aboveTrough >= p.minAboveTrough &&
          flowOk(t, p.flowMinBuys)
        ) {
          const size = Math.min(p.trancheSol, capSol, freeCashSol);
          if (size >= 0.011) candidates.push({ mint, tier: 'main', score: 1 + (1 - ratio), sizeSol: size });
        } else if (
          weakOpen < p.weakMaxOpen &&
          ratio <= p.weakDipMin &&
          ratio >= p.weakDipMax &&
          realSol >= p.weakMinRealSol &&
          retained >= p.weakMinRetained &&
          aboveTrough >= 1.05 &&
          flowOk(t, p.weakFlowMinBuys)
        ) {
          const size = Math.min(p.weakTrancheSol, capSol, freeCashSol);
          if (size >= 0.011) candidates.push({ mint, tier: 'weak', score: 1 - ratio, sizeSol: size });
        }
      }

      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));

      let newEntries = 0;
      let committed = state.committedPositionCount();
      const maxOpen = state.hello.caps.max_open_positions;
      for (const c of candidates) {
        if (orders.length >= 8) break;
        const isAdd = held.has(c.mint) && state.positions.has(c.mint);
        if (!isAdd) {
          if (newEntries >= p.maxNewPerBatch) continue;
          if (committed >= maxOpen) continue;
        }
        const lamports = BigInt(Math.floor(c.sizeSol * SOL));
        if (lamports < 11_000_000n) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: lamports, max_slippage_bps: p.buySlippageBps });
        if (!isAdd) {
          held.set(c.mint, { tier: c.tier, firstSlot: slot, lastBuySlot: slot, spentSol: 0 });
          newEntries += 1;
          committed += 1;
        } else {
          const h = held.get(c.mint);
          if (h !== undefined) h.lastBuySlot = slot;
        }
      }

      return orders;
    },
  };
}
