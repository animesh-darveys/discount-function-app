import {
  meetsMinimum,
  minimumFor,
  normalizeVendors,
  numericId,
  offerValue,
} from "../../../shared/models/offerRules.js";

/**
 * @typedef {import("../generated/api").CartLinesDiscountsGenerateRunInput} Input
 * @typedef {import("../generated/api").CartLinesDiscountsGenerateRunResult} FunctionResult
 */

/**
 * Config (discount metafield $app/function-configuration):
 * {
 *   type: "fixed" | "percentage",          // default "fixed"
 *   amounts: { INR: 200, GBP: 20, ... },   // fixed: amount off per currency
 *   percentage: 10,                        // percentage: % off eligible items
 *   appliesTo: "all" | "vendors" | "collections" | "products",
 *   vendors: ["gucci"],                    // appliesTo = vendors
 *   collectionIds: ["gid://shopify/Collection/1"], // appliesTo = collections
 *   productIds: ["gid://shopify/Product/1"],       // appliesTo = products
 *   minSubtotal: { INR: 1000, ... }        // minimum eligible subtotal per currency
 * }
 * Older configs without appliesTo: vendors list if set, otherwise all products.
 *
 * Value, minimum and targeting rules live in shared/models/offerRules.js so the
 * product page and checkout offer lists use exactly the same rules.
 * Dates, usage limits, "once per customer" and customer eligibility are
 * enforced by Shopify before this Function runs.
 *
 * @param {Input} input
 * @returns {FunctionResult}
 */
export function cartLinesDiscountsGenerateRun(input) {
  const NONE = {operations: []};
  const currencyCode = input.cart.cost.subtotalAmount.currencyCode;

  // New key (admin settings UI), falling back to the old key used by
  // discounts created earlier with create-coupon.mjs.
  const configRaw =
    input.discount?.config?.value ?? input.discount?.legacyConfig?.value;
  if (!configRaw) return NONE;

  let config;
  try {
    config = JSON.parse(configRaw);
  } catch {
    return NONE;
  }

  const value = offerValue(config, currencyCode);
  if (!value) return NONE;

  const vendors = normalizeVendors(config.vendors);
  const productIds = new Set((config.productIds || []).map(numericId).filter(Boolean));
  const appliesTo =
    config.appliesTo || (vendors.length ? "vendors" : "all");

  const isEligible = (product) => {
    switch (appliesTo) {
      case "vendors":
        return vendors.includes(String(product?.vendor || "").trim().toLowerCase());
      case "collections":
        return Boolean(product?.inAnyCollection);
      case "products":
        return productIds.has(numericId(product?.id));
      default:
        return true;
    }
  };

  let eligibleSubtotal = 0;
  const excludedCartLineIds = [];
  for (const line of input.cart.lines) {
    if (isEligible(line.merchandise?.product)) {
      eligibleSubtotal += parseFloat(line.cost.subtotalAmount.amount);
    } else {
      excludedCartLineIds.push(line.id);
    }
  }
  if (!meetsMinimum(eligibleSubtotal, minimumFor(config, value, currencyCode))) {
    return NONE;
  }

  return {
    operations: [
      {
        orderDiscountsAdd: {
          selectionStrategy: "FIRST",
          candidates: [
            {
              message: value.percentage
                ? `${value.percentage}% OFF`
                : `${value.amount} ${currencyCode} OFF`,
              targets: [{orderSubtotal: {excludedCartLineIds}}],
              value: value.percentage
                ? {percentage: {value: value.percentage}}
                : {fixedAmount: {amount: value.amount.toFixed(2)}},
            },
          ],
        },
      },
    ],
  };
}
