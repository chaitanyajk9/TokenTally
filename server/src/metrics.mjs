/**
 * Token arithmetic with the same semantics as the extension.
 *
 * The single rule that matters: `null` means "Claude Code never reported this
 * metric", which is NOT the same as zero. If the server coerced null to 0 it
 * would turn "unknown" into "no usage" and quietly misreport a developer's
 * activity, so the distinction is preserved end to end — through arithmetic,
 * through SQLite (as a real NULL) and into the dashboard (as an em dash).
 */

export const TOKEN_FIELDS = [
  'inputTokens',
  'outputTokens',
  'cacheCreationInputTokens',
  'cacheReadInputTokens',
  'thinkingTokens',
];

/** Adds two metrics, treating null as "no contribution" rather than zero. */
export function addMetric(a, b) {
  if (a === null || a === undefined) return b ?? null;
  if (b === null || b === undefined) return a;
  return a + b;
}

/** Sums a column across rows, yielding null when nothing was ever reported. */
export function sumMetric(values) {
  let total = null;
  for (const value of values) total = addMetric(total, value);
  return total;
}

/** Normalises an inbound totals object to our five numeric fields. */
export function normaliseTotals(totals) {
  const out = {};
  for (const field of TOKEN_FIELDS) {
    const value = totals?.[field];
    out[field] = typeof value === 'number' && Number.isFinite(value) ? value : null;
  }
  return out;
}

export function emptyTotals() {
  return Object.fromEntries(TOKEN_FIELDS.map((f) => [f, null]));
}

export function addTotals(a, b) {
  const out = {};
  for (const field of TOKEN_FIELDS) out[field] = addMetric(a?.[field], b?.[field]);
  return out;
}

/**
 * Combined token figure.
 *
 * Deliberately excludes thinking tokens: they are a subset of output tokens, so
 * including them would count the same tokens twice. Also note this figure has
 * no billing meaning, because cache reads and fresh input are priced
 * differently; it exists only for spotting trends.
 */
export function grandTotal(totals) {
  return sumMetric([
    totals?.inputTokens,
    totals?.outputTokens,
    totals?.cacheCreationInputTokens,
    totals?.cacheReadInputTokens,
  ]);
}
