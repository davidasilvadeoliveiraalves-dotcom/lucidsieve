import { estimateMessageTokens } from './tokens.mjs';

// Costs expressed in cache-read token equivalents. Savings include this turn.
export function evaluateEpochCost(saved, affected, penalty, config = {}) {
  const horizon = Number.isFinite(config.expectedTurns) ? Math.max(0, Math.floor(config.expectedTurns)) : 10;
  const margin = Number.isFinite(config.rewriteMargin) ? Math.max(1, config.rewriteMargin) : 1.15;
  const benefit = saved * (1 + horizon);
  const rewrite = Math.max(0, affected - saved) * Math.max(0, penalty - 1);
  return { saved, affected, horizon, margin, benefit, rewrite, profitable: benefit > rewrite * margin };
}

export function adaptiveWindow(config, pressure, baseHot) {
  const trigger = config.compaction?.triggerRatio ?? 0.62;
  const threshold = Math.min(config.pressureBypassRatio ?? 0.45, trigger);
  const pressureBypass = pressure >= threshold;
  const hotTurns = pressureBypass ? 2 : pressure >= threshold * 2 / 3 ? Math.max(2, Math.ceil(baseHot / 2)) : baseHot;
  return { hotTurns, pressureBypass, trigger };
}

// Score each possible suffix once. Earlier candidates can invalidate a long
// stretch of protected messages even when later edits pay for themselves.
export function selectAdaptiveEpoch({
  messages, savings, cachedCount, penalty, config, window, contextLimit, tokensBefore, recallTokens, turnsAhead,
}) {
  const { hotTurns, pressureBypass, trigger } = window;
  let recentTokens = 0;
  for (let i = savings.length; i < messages.length; i++) recentTokens += estimateMessageTokens(messages[i]);
  const headroom = Math.max(0, contextLimit * trigger - tokensBefore);
  const runway = Math.floor(headroom * hotTurns / Math.max(1, recentTokens));
  const cap = Number.isFinite(config.expectedTurns) ? Math.max(0, Math.floor(config.expectedTurns)) : 10;
  const horizon = Math.min(cap, Math.floor(messages.length / 3), runway);
  const forecast = { expectedTurns: horizon, rewriteMargin: config.rewriteMargin };
  const recallCost = recallTokens * penalty;
  const stepDue = turnsAhead >= (config.cacheEpochStep || 4);
  let best = null;
  let affected = 0;
  let cachedSaved = 0;
  let newSaved = 0;
  for (let first = Math.max(cachedCount, savings.length) - 1; first >= 0; first--) {
    if (first < cachedCount) affected += estimateMessageTokens(messages[first]);
    if (!savings[first]) continue;
    if (first < cachedCount) cachedSaved += savings[first];
    else newSaved += savings[first];

    const estimate = evaluateEpochCost(cachedSaved, affected, penalty, forecast);
    const saved = cachedSaved + newSaved;
    const benefit = estimate.benefit + newSaved * (penalty + horizon);
    const net = benefit - estimate.rewrite * estimate.margin - recallCost;
    const due = stepDue || saved >= (config.minEpochSavingsTokens ?? 6000);
    if (!best || pressureBypass || (due !== best.due ? due : net > best.net)) {
      best = { ...estimate, saved, first, benefit, due, net, profitable: net > 0 };
    }
  }
  if (!best) return null;
  let reason = 'profitable';
  if (pressureBypass) reason = 'pressure';
  else if (!best.due) reason = 'batch';
  else if (!best.profitable) reason = best.net + recallCost > 0 ? 'recall-cost' : 'rewrite-cost';
  return { ...best, gate: true, penalty, pressureBypass, hotTurns, recallTokens, recallCost, reason };
}
