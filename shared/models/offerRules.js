// Offer eligibility rules shared by every place that shows or applies an offer:
//   - the discount Function (what actually gets applied at checkout),
//   - the storefront sync (what gets listed for the product page and checkout),
//   - the checkout UI extension (which listed offers to show for this cart).
// The product page block (Liquid) can't import this; it relies on the sync
// only listing usable offers and repeats the simple per-product checks.
//
// Keep this file dependency-free: it's bundled into the Function's WASM.

/** Numeric part of an id: gid, plain number, or numeric string. */
export function numericId(raw) {
  const m = String(raw ?? "").match(/(\d+)\s*$/);
  return m ? m[1] : null;
}

/** Lowercased, trimmed, non-empty brand names. */
export function normalizeVendors(vendors) {
  return (Array.isArray(vendors) ? vendors : [])
    .map((v) => String(v).trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Positive amounts only, as numbers. Works on both shapes: a Function config
 * (`amounts` / `minSubtotal`) and a listed offer (`amounts` / `min`).
 */
export function positiveAmounts(byCurrency) {
  const out = {};
  for (const [cur, v] of Object.entries(byCurrency || {})) {
    const n = Number(v);
    if (n > 0) out[cur] = n;
  }
  return out;
}

/** True when the rules describe a percentage discount. */
function isPercentage(rules) {
  // Function config has `type`; listed offers only carry `percentage` when it is one.
  return rules.type ? rules.type === "percentage" : rules.percentage != null;
}

/**
 * The discount's value in `currency`: { percentage } or { amount }, or null when
 * it can't be applied in that currency (missing / zero amount, bad percentage).
 */
export function offerValue(rules, currency) {
  if (isPercentage(rules)) {
    const percentage = Number(rules.percentage);
    return percentage > 0 && percentage <= 100 ? {percentage} : null;
  }
  const amount = Number(rules.amounts?.[currency]);
  return amount > 0 ? {amount} : null;
}

/** True if the discount has a usable value in at least one currency. */
export function hasAnyValue(rules) {
  if (isPercentage(rules)) return offerValue(rules, null) !== null;
  return Object.keys(positiveAmounts(rules.amounts)).length > 0;
}

/**
 * Minimum eligible subtotal needed in `currency`. A fixed amount defaults its
 * minimum to the amount itself (the discount never exceeds the eligible items);
 * a percentage has no default minimum.
 */
export function minimumFor(rules, value, currency) {
  const min = Number((rules.minSubtotal ?? rules.min)?.[currency]);
  if (min > 0) return min;
  return value?.amount ?? 0;
}

/** Eligible subtotal reaches the minimum (and there is something eligible). */
export function meetsMinimum(eligibleSubtotal, minimum) {
  return eligibleSubtotal > 0 && eligibleSubtotal >= minimum;
}

/** Within startsAt / endsAt (ISO strings; either may be missing). */
export function isActiveAt(offer, now = Date.now()) {
  if (offer.startsAt && Date.parse(offer.startsAt) > now) return false;
  if (offer.endsAt && Date.parse(offer.endsAt) <= now) return false;
  return true;
}

/**
 * True when a discount's product targeting can match something. A discount set
 * to specific brands / collections / products with an empty list never applies,
 * so it must not be shown either.
 */
export function hasUsableTargeting(config) {
  switch (config.appliesTo) {
    case "vendors":
      return normalizeVendors(config.vendors).length > 0;
    case "collections":
      return (config.collectionIds || []).some((id) => numericId(id));
    case "products":
      return (config.productIds || []).some((id) => numericId(id));
    default:
      return true;
  }
}
