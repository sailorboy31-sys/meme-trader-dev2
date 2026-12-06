// Same rules as scripts/track-core.cjs on the box (kept identical on purpose).
// The test MEME pool price follows a live token's PERCENT moves from an anchor taken when tracking starts:
//   poolTarget = anchorPoolUsd * liveUsd / anchorLiveUsd
export const LO = 1e-4, HI = 1;     // sanity range for the posted pool price (USD per test MEME)
export const MAX_STEP = 0.05;       // at most +-5% per post; big moves are caught up over the next posts
export const POST_THRESHOLD = 0.0025; // post only when the price moved by more than 0.25%
export const SPIKE = 0.5;           // a single reading >50% away from the last accepted one must be confirmed
export const STALE_MS = 20000;      // feed older than this is "stale": hold the last price
export function makeFilter(init) {
  let last = init ?? null, cand = null;
  return {
    reset(v) { last = v; cand = null; },
    accept(v) {
      if (!(v > 0) || !Number.isFinite(v)) return null;
      if (last == null) { last = v; return v; }
      if (Math.abs(v / last - 1) <= SPIKE) { last = v; cand = null; return v; }
      if (cand != null && Math.abs(v / cand - 1) <= 0.1) { last = v; cand = null; return v; }
      cand = v; return null;
    },
    get last() { return last; },
  };
}
export function rawTarget({ anchorPoolUsd, anchorLiveUsd, liveUsd }) { return Math.min(HI, Math.max(LO, anchorPoolUsd * liveUsd / anchorLiveUsd)); }
export function nextPost({ anchorPoolUsd, anchorLiveUsd, liveUsd, lastPostedUsd }) {
  const raw = rawTarget({ anchorPoolUsd, anchorLiveUsd, liveUsd });
  const next = Math.min(lastPostedUsd * (1 + MAX_STEP), Math.max(lastPostedUsd * (1 - MAX_STEP), raw));
  return { raw, next, post: Math.abs(next / lastPostedUsd - 1) > POST_THRESHOLD, catchingUp: Math.abs(raw / next - 1) > 1e-9 };
}
