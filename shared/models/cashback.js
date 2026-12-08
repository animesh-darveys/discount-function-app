// Cashback: finds recent orders that were delivered (per the order's own
// "Order Status" / "Order Delivered At" metafields) more than N days ago, and
// turns each into a personal, single-use fixed-amount discount code that uses
// this app's discount Function.
//
// Every rule is re-checked here before a code is created, so a stale or wrong
// tag can never pay cashback on a returned / cancelled / refunded order.

import {CONFIG_NAMESPACE, CONFIG_KEY, syncDiscount} from "./storefrontOffers.js";

export const ELIGIBLE_TAG = "cashback-eligible";
export const ISSUED_TAG = "cashback-issued";

const SETTINGS_NAMESPACE = "cashback";
const SETTINGS_KEY = "settings";

export const DEFAULT_SETTINGS = {
  percent: 5,
  waitDays: 14,
  validityDays: 90,
  codePrefix: "CB",
  title: "Your 5% Cashback",
  message: "Thank you for shopping with us! Enjoy [amount] off your next order.",
  showOnStorefront: true,
  // Let cashback codes be used together with other discounts.
  combineWithOtherDiscounts: true,
  // Order metafields that say the order was delivered (namespace.key).
  statusField: "custom.order_status",
  deliveredValue: "Delivered",
  deliveredAtField: "custom.order_delivered_at",
  // How far back to look (read_orders only sees the last 60 days).
  lookbackDays: 60,
};

function splitField(field) {
  const s = String(field || "").trim();
  const i = s.indexOf(".");
  if (i <= 0 || i === s.length - 1) throw new Error(`Metafield "${s}" must look like namespace.key`);
  return [s.slice(0, i), s.slice(i + 1)];
}

// Currencies without minor units: round cashback to whole numbers.
const ZERO_DECIMAL = new Set(["JPY", "KRW", "VND", "CLP", "ISK", "HUF", "TWD", "UGX", "XAF", "XOF"]);

export function cashbackAmount(subtotal, currency, percent) {
  const raw = (Number(subtotal) * Number(percent)) / 100;
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return ZERO_DECIMAL.has(currency) ? Math.floor(raw) : Math.floor(raw * 100) / 100;
}

export function codeForOrder(orderName, prefix) {
  const clean = String(orderName).replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  const p = String(prefix || "CB").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  return `${p}-${clean}`;
}

// ---------------------------------------------------------------- settings

export async function loadSettings(gql) {
  const data = await gql(
    `#graphql
    query CashbackSettings($ns: String!, $key: String!) {
      currentAppInstallation { metafield(namespace: $ns, key: $key) { value } }
    }`,
    {ns: SETTINGS_NAMESPACE, key: SETTINGS_KEY},
  );
  try {
    return {...DEFAULT_SETTINGS, ...JSON.parse(data.currentAppInstallation.metafield?.value || "{}")};
  } catch {
    return {...DEFAULT_SETTINGS};
  }
}

export async function saveSettings(gql, settings) {
  const {currentAppInstallation} = await gql(`#graphql
    query { currentAppInstallation { id } }`);
  const data = await gql(
    `#graphql
    mutation SaveCashbackSettings($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) { userErrors { message } }
    }`,
    {
      metafields: [
        {
          ownerId: currentAppInstallation.id,
          namespace: SETTINGS_NAMESPACE,
          key: SETTINGS_KEY,
          type: "json",
          value: JSON.stringify(settings),
        },
      ],
    },
  );
  const errs = data.metafieldsSet.userErrors;
  if (errs.length) throw new Error(errs.map((e) => e.message).join("; "));
}

// -------------------------------------------------------------- candidates

/**
 * Recent orders not yet issued, each with a verdict. Orders that aren't marked
 * delivered yet are only counted (in `pending`), not listed.
 * @returns {Promise<Array<{orderId, orderName, customerId, currency, subtotal,
 *   amount, code, ok: boolean, reason?: string}>>}
 */
export async function findCandidates(gql, settings) {
  const out = [];
  const pending = {notDelivered: 0, windowOpen: 0};
  const dayMs = 24 * 60 * 60 * 1000;
  const cutoff = Date.now() - Number(settings.waitDays) * dayMs;
  const since = new Date(Date.now() - Number(settings.lookbackDays || 60) * dayMs)
    .toISOString()
    .slice(0, 10);
  const [statusNs, statusKey] = splitField(settings.statusField);
  const [atNs, atKey] = splitField(settings.deliveredAtField);
  const wanted = String(settings.deliveredValue || "").trim().toLowerCase();
  let after = null;

  do {
    const data = await gql(
      `#graphql
      query CashbackOrders($q: String!, $after: String, $sNs: String!, $sKey: String!, $aNs: String!, $aKey: String!) {
        orders(first: 50, after: $after, query: $q, sortKey: CREATED_AT) {
          nodes {
            id
            name
            test
            cancelledAt
            displayFinancialStatus
            returnStatus
            customer { id }
            currentSubtotalPriceSet { presentmentMoney { amount currencyCode } }
            status: metafield(namespace: $sNs, key: $sKey) { value }
            deliveredAt: metafield(namespace: $aNs, key: $aKey) { value }
          }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      {
        q: `created_at:>='${since}' AND NOT tag:'${ISSUED_TAG}'`,
        after,
        sNs: statusNs,
        sKey: statusKey,
        aNs: atNs,
        aKey: atKey,
      },
    );

    for (const o of data.orders.nodes) {
      const money = o.currentSubtotalPriceSet?.presentmentMoney;
      const currency = money?.currencyCode;
      const amount = cashbackAmount(money?.amount, currency, settings.percent);
      const delivered = String(o.status?.value ?? "").trim().toLowerCase() === wanted;
      const deliveredAt = Date.parse(o.deliveredAt?.value ?? "") || 0;

      // Not delivered yet, or still inside the return window: just count it.
      if (!delivered) {
        pending.notDelivered++;
        continue;
      }
      if (deliveredAt && deliveredAt > cutoff) {
        pending.windowOpen++;
        continue;
      }

      let reason = null;
      if (!o.customer?.id) reason = "No customer on order";
      else if (o.cancelledAt) reason = "Order cancelled";
      else if (o.returnStatus && o.returnStatus !== "NO_RETURN") reason = `Return: ${o.returnStatus}`;
      else if (["REFUNDED", "VOIDED", "PENDING", "AUTHORIZED", "EXPIRED"].includes(o.displayFinancialStatus))
        reason = `Payment: ${o.displayFinancialStatus}`;
      else if (!deliveredAt) reason = "Marked Delivered but no delivered date";
      else if (amount <= 0) reason = "Cashback amount is 0";

      out.push({
        orderId: o.id,
        orderName: o.name,
        test: o.test,
        customerId: o.customer?.id,
        currency,
        subtotal: money?.amount,
        amount,
        code: codeForOrder(o.name, settings.codePrefix),
        deliveredAt: o.deliveredAt?.value,
        ok: !reason,
        reason,
      });
    }
    after = data.orders.pageInfo.hasNextPage ? data.orders.pageInfo.endCursor : null;
  } while (after);

  return {candidates: out, pending};
}

// ------------------------------------------------------------------- issue

let cachedFunctionId = null;
async function discountFunctionId(gql) {
  if (cachedFunctionId) return cachedFunctionId;
  const data = await gql(`#graphql
    query { shopifyFunctions(first: 25) { nodes { id title apiType } } }`);
  const nodes = data.shopifyFunctions.nodes;
  const fn = nodes.find((n) => /discount/i.test(n.apiType || "")) ?? nodes[0];
  if (!fn) throw new Error("This app's discount Function was not found. Deploy the app first.");
  cachedFunctionId = fn.id;
  return fn.id;
}

async function tagOrder(gql, orderId, tags) {
  const data = await gql(
    `#graphql
    mutation TagOrder($id: ID!, $tags: [String!]!) {
      tagsAdd(id: $id, tags: $tags) { userErrors { message } }
    }`,
    {id: orderId, tags},
  );
  const errs = data.tagsAdd.userErrors;
  if (errs.length) throw new Error(errs.map((e) => e.message).join("; "));
}

/**
 * Create the cashback code for one candidate and tag the order.
 * Safe to retry: if the code already exists, the order is just tagged.
 */
export async function issueCashback(gql, c, settings) {
  if (!c.ok) throw new Error(c.reason || "Not eligible");

  const existing = await gql(
    `#graphql
    query ExistingCode($code: String!) { codeDiscountNodeByCode(code: $code) { id } }`,
    {code: c.code},
  );

  const config = {
    amounts: {[c.currency]: c.amount},
    vendors: [],
    minSubtotal: {},
    showOnStorefront: Boolean(settings.showOnStorefront),
    title: settings.title || "",
    message: settings.message || "",
    cashbackForOrder: c.orderName,
  };

  let discountId = existing.codeDiscountNodeByCode?.id;
  if (!discountId) {
    const startsAt = new Date();
    const endsAt = Number(settings.validityDays) > 0
      ? new Date(startsAt.getTime() + Number(settings.validityDays) * 24 * 60 * 60 * 1000)
      : null;

    const data = await gql(
      `#graphql
      mutation CreateCashback($discount: DiscountCodeAppInput!) {
        discountCodeAppCreate(codeAppDiscount: $discount) {
          codeAppDiscount { discountId }
          userErrors { field message }
        }
      }`,
      {
        discount: {
          title: `Cashback ${c.orderName}`,
          code: c.code,
          functionId: await discountFunctionId(gql),
          startsAt: startsAt.toISOString(),
          ...(endsAt ? {endsAt: endsAt.toISOString()} : {}),
          usageLimit: 1,
          appliesOncePerCustomer: true,
          discountClasses: ["ORDER"],
          ...(settings.combineWithOtherDiscounts !== false
            ? {combinesWith: {orderDiscounts: true, productDiscounts: true, shippingDiscounts: true}}
            : {}),
          context: {customers: {add: [c.customerId]}},
          metafields: [
            {
              namespace: CONFIG_NAMESPACE,
              key: CONFIG_KEY,
              type: "json",
              value: JSON.stringify(config),
            },
          ],
        },
      },
    );
    const res = data.discountCodeAppCreate;
    if (res.userErrors.length) throw new Error(res.userErrors.map((e) => e.message).join("; "));
    discountId = res.codeAppDiscount.discountId;
  }

  // Tag first so the order is never paid twice, then show it on the storefront.
  await tagOrder(gql, c.orderId, [ISSUED_TAG, `cashback:${c.code}`]);
  let storefrontWarning = null;
  if (settings.showOnStorefront) {
    try {
      await syncDiscount(gql, discountId, config);
    } catch (e) {
      storefrontWarning = String(e.message || e);
    }
  }
  return {discountId, code: c.code, storefrontWarning};
}
