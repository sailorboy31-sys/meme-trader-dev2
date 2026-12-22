import { computeTwap, type TwapSample } from './prices.ts';

export class TwapBook {
  windowMs: number;
  samples = new Map<string, TwapSample[]>();
  constructor(windowMs = 60_000) { this.windowMs = windowMs; }
  push(mint: string, usd: number, t = Date.now()) {
    const rows = this.samples.get(mint) || [];
    rows.push({ t, usd });
    const cut = t - this.windowMs * 2;
    this.samples.set(mint, rows.filter(s => s.t >= cut).slice(-240));
  }
  twap(mint: string, now = Date.now()): number | null {
    return computeTwap(this.samples.get(mint) || [], now, this.windowMs);
  }
}
