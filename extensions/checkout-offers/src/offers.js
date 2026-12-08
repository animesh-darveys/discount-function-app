// Which listed offers to show at checkout for the current cart. Pure, so it can
// be tested without the checkout runtime. Uses the same rules as the discount
// Function (shared/models/offerRules.js): an offer is shown only if the
// Function would apply it to this cart (or it is already applied).
import {
  isActiveAt,
  meetsMinimum,
  minimumFor,
  normalizeVendors,
  numericId,
  offerValue,
} from '../../../shared/models/offerRules.js';

export function parseOffers(value) {
  try {
    const offers = JSON.parse(value || '{}').offers;
    return Array.isArray(offers) ? offers : [];
  } catch {
    return [];
  }
}

/** Once-per-customer codes this customer already used (customer metafield). */
export function usedCodesOf(entries) {
  const used = new Set();
  for (const e of entries.filter((x) => x.target.type === 'customer')) {
    try {
      for (const c of JSON.parse(e.metafield.value || '{}').used || []) {
        used.add(String(c).toUpperCase());
      }
    } catch {}
  }
  return used;
}

/** Cart lines the offer's product targeting covers (same as the Function). */
function eligibleLinesFor(offer, lines) {
  const vendors = normalizeVendors(offer.vendors);
  // Product ids (products, or collections expanded by the sync). A missing list
  // means "no product restriction" (or a collection too large to expand).
  const productIds = Array.isArray(offer.products) ? offer.products.map(String) : null;
  return lines.filter((l) => {
    const product = l.merchandise?.product;
    if (vendors.length && !vendors.includes(String(product?.vendor || '').trim().toLowerCase())) {
      return false;
    }
    if (productIds && !productIds.includes(numericId(product?.id))) return false;
    return true;
  });
}

/**
 * @param {{entries: any[], lines: any[], currency: string, appliedCodes: string[], now?: number}} args
 *   entries: useAppMetafields() result; lines: useCartLines().
 * @returns offers to show, applied first, then personal, then biggest saving.
 */
export function selectCheckoutOffers({entries, lines, currency, appliedCodes, now = Date.now()}) {
  const applied = new Set(appliedCodes.map((c) => String(c).toUpperCase()));
  const used = usedCodesOf(entries);
  const seen = new Set();
  const offers = [];

  // Personal (customer metafield) first, then public (shop metafield). De-dupe by code.
  for (const type of ['customer', 'shop']) {
    for (const e of entries.filter((x) => x.target.type === type)) {
      for (const o of parseOffers(e.metafield.value)) {
        const code = String(o.code || '').toUpperCase();
        if (!code || seen.has(code) || used.has(code)) continue;
        const value = offerValue(o, currency);
        if (!value || !isActiveAt(o, now)) continue;

        const eligibleLines = eligibleLinesFor(o, lines);
        const eligible = eligibleLines.reduce(
          (sum, l) => sum + Number(l.cost?.totalAmount?.amount || 0),
          0,
        );
        const isApplied = applied.has(code);
        // Only offers this cart qualifies for (an applied one stays visible:
        // its own discount may already have lowered the line totals).
        if (!isApplied && !meetsMinimum(eligible, minimumFor(o, value, currency))) continue;

        seen.add(code);
        offers.push({
          ...o,
          code,
          pct: value.percentage || 0,
          amount: value.amount || 0,
          rawMin: Number(o.min?.[currency]) || 0,
          eligible,
          applied: isApplied,
          personal: type === 'customer' || Boolean(o.personal),
        });
      }
    }
  }

  const saving = (o) => (o.pct > 0 ? (o.eligible * o.pct) / 100 : o.amount);
  return offers.sort(
    (a, b) => b.applied - a.applied || b.personal - a.personal || saving(b) - saving(a),
  );
}
