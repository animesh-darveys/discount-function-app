// Storefront offers: a copy of "Show on storefront" code discounts, stored as
// app-owned metafields on the app installation so the theme app extension can
// read them in Liquid via `app.metafields.storefront_offers[key]`.
//
// Offer lists (value = { brand, offers: [entry] }):
//   key = sha256(lowercased vendor)  — public offers for that brand
//                                      (Liquid: product.vendor | downcase | sha256)
//   key = "all"                      — public offers for all products
//   key = "cust-<customer id>"       — offers only for that customer
//                                      (Liquid: 'cust-' | append: customer.id)
// Index (one per listed discount, not read by the theme):
//   key = "disc-<discount id>"       — { keys: [...] } lists it currently sits in
//
// Entry: { id, code, amounts, min, title?, message?, startsAt?, endsAt?, personal?, vendors? }
// Discounts limited to customer *segments* are never shown (membership can't be
// checked in Liquid).

import {hasAnyValue, hasUsableTargeting, positiveAmounts} from "./offerRules.js";

export const OFFERS_NAMESPACE = "storefront_offers";
export const ALL_KEY = "all";
const CUSTOMER_PREFIX = "cust-";
const INDEX_PREFIX = "disc-";
// used-<customer id> = { codes: [...] } — once-per-customer codes that customer
// already used (written by trackUsedCodes, hidden for them on storefront/checkout).
const USED_PREFIX = "used-";
// Internal bookkeeping (last orders check, etc.).
const STATE_KEY = "state";

// Copies for the Checkout UI extension (it can only read declared metafields on
// shop / customer, not the app installation):
//   shop     $app.checkout_offers = { offers: [public entries, each with vendors?] }
//   customer $app.checkout_offers = { offers: [that customer's personal entries] }
const CHECKOUT_NAMESPACE = "$app";
const CHECKOUT_KEY = "checkout_offers";

// Discount config metafield (must match the Function + settings extension).
export const CONFIG_NAMESPACE = "$app";
export const CONFIG_KEY = "function-configuration";

/**
 * @typedef {(query: string, variables?: Record<string, unknown>) => Promise<any>} Gql
 * Runs an Admin GraphQL request and resolves with `data` (throws on errors).
 */

export function parseConfig(value) {
  try {
    const c = JSON.parse(value || "{}");
    const vendors = Array.isArray(c.vendors) ? c.vendors : [];
    return {
      type: c.type === "percentage" ? "percentage" : "fixed",
      percentage: Number(c.percentage) || 0,
      appliesTo: ["all", "vendors", "collections", "products"].includes(c.appliesTo)
        ? c.appliesTo
        : vendors.length ? "vendors" : "all",
      collectionIds: Array.isArray(c.collectionIds) ? c.collectionIds : [],
      productIds: Array.isArray(c.productIds) ? c.productIds : [],
      amounts: c.amounts ?? {},
      minSubtotal: c.minSubtotal ?? {},
      vendors,
      showOnStorefront: Boolean(c.showOnStorefront),
      message: typeof c.message === "string" ? c.message : "",
      title: typeof c.title === "string" ? c.title : "",
    };
  } catch {
    return {
      type: "fixed", percentage: 0, appliesTo: "all", collectionIds: [], productIds: [],
      amounts: {}, minSubtotal: {}, vendors: [], showOnStorefront: false, message: "", title: "",
    };
  }
}

export async function vendorKey(vendor) {
  const bytes = new TextEncoder().encode(String(vendor).toLowerCase());
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Numeric part of any id (gid, plain number, or object holding one). */
export function discountNumber(raw) {
  const v = raw && typeof raw === "object" ? raw.id ?? raw.value : raw;
  const m = String(v ?? "").match(/(\d+)\s*$/);
  return m ? m[1] : null;
}

/** True for internal index metafields (not offer lists). */
export function isIndexKey(key) {
  return key.startsWith(INDEX_PREFIX) || key.startsWith(USED_PREFIX) || key === STATE_KEY;
}

function cleanVendors(config) {
  // Vendors only matter when the discount targets brands (older configs have no appliesTo).
  if (config.appliesTo && config.appliesTo !== "vendors") return [];
  return (config.vendors || []).map((v) => String(v).trim()).filter(Boolean);
}

const numericIds = (ids) => (ids || []).map(discountNumber).filter(Boolean).map(Number);

// Collections are expanded to product ids for the checkout (which can't see
// collection membership). Above this many products the checkout shows the
// offer without filtering by cart contents.
const MAX_EXPANDED_PRODUCTS = 1000;

async function productsInCollections(gql, collectionIds) {
  const out = new Set();
  for (const id of collectionIds) {
    let after = null;
    do {
      const data = await gql(
        `#graphql
        query CollectionProducts($id: ID!, $after: String) {
          collection(id: $id) {
            products(first: 250, after: $after) {
              nodes { id }
              pageInfo { hasNextPage endCursor }
            }
          }
        }`,
        {id, after},
      );
      const page = data.collection?.products;
      if (!page) break;
      for (const n of page.nodes) out.add(Number(discountNumber(n.id)));
      if (out.size > MAX_EXPANDED_PRODUCTS) return null;
      after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    } while (after);
  }
  return [...out];
}

/** Public brand/"all" keys for a config (used for legacy cleanup too). */
async function publicKeysFor(config) {
  const vendors = cleanVendors(config);
  if (vendors.length === 0) return [{key: ALL_KEY, label: "All products"}];
  const out = [];
  for (const brand of vendors) out.push({key: await vendorKey(brand), label: brand});
  return out;
}

/** Who the discount is for, from its eligibility ("context"). */
function audienceOf(discount) {
  const ctx = discount?.context;
  switch (ctx?.__typename) {
    case "DiscountCustomers":
      return {
        type: "customers",
        ids: (ctx.customers || []).map((c) => discountNumber(c.id)).filter(Boolean),
      };
    case "DiscountCustomerSegments":
      return {type: "segments"};
    default:
      return {type: "everyone"};
  }
}

/**
 * Only list offers the discount Function would actually apply to some cart:
 * active, not used up, with a usable value and non-empty product targeting
 * (same rules as the Function, from offerRules.js).
 */
export function isListable(discount, config, now = Date.now()) {
  return (
    discount?.__typename === "DiscountCodeApp" &&
    discount.status !== "EXPIRED" &&
    !(discount.endsAt && Date.parse(discount.endsAt) <= now) &&
    !(discount.usageLimit && discount.asyncUsageCount >= discount.usageLimit) &&
    config.showOnStorefront &&
    hasAnyValue(config) &&
    hasUsableTargeting(config) &&
    Boolean(discount.codes?.nodes?.[0]?.code)
  );
}

/** Where a discount should be listed, and the entry to list. */
async function placementFor(gql, id, discount, config) {
  if (!isListable(discount, config)) return {targets: [], entry: null};

  const isPercentage = config.type === "percentage";
  const entry = {
    id,
    code: discount.codes.nodes[0].code,
    amounts: isPercentage ? {} : positiveAmounts(config.amounts),
    min: positiveAmounts(config.minSubtotal),
  };
  if (isPercentage) entry.percentage = Number(config.percentage);
  // Single use for this customer: hidden for them once they've ordered with it.
  if (discount.appliesOncePerCustomer || discount.usageLimit === 1) entry.once = true;

  // Product / collection targeting (theme checks these; checkout uses products).
  if (config.appliesTo === "products") {
    entry.products = numericIds(config.productIds);
  } else if (config.appliesTo === "collections") {
    entry.collections = numericIds(config.collectionIds);
    const expanded = await productsInCollections(gql, config.collectionIds || []);
    if (expanded) entry.products = expanded;
  }
  if (config.title) entry.title = config.title;
  if (config.message) entry.message = config.message;
  if (discount.startsAt) entry.startsAt = discount.startsAt;
  if (discount.endsAt) entry.endsAt = discount.endsAt;

  const audience = audienceOf(discount);
  if (audience.type === "segments") return {targets: [], entry: null};
  if (audience.type === "customers") {
    entry.personal = true;
    const vendors = cleanVendors(config).map((v) => v.toLowerCase());
    if (vendors.length) entry.vendors = vendors;
    return {
      entry,
      targets: audience.ids.map((n) => ({key: CUSTOMER_PREFIX + n, label: `Customer ${n}`})),
    };
  }
  const vendors = cleanVendors(config).map((v) => v.toLowerCase());
  return {
    entry,
    targets: await publicKeysFor(config),
    checkoutEntry: vendors.length ? {...entry, vendors} : entry,
  };
}

const DISCOUNT_FIELDS = `
  __typename
  ... on DiscountCodeApp {
    status
    startsAt
    endsAt
    codes(first: 1) { nodes { code } }
    usageLimit
    asyncUsageCount
    appliesOncePerCustomer
    context {
      __typename
      ... on DiscountCustomers { customers { id } }
      ... on DiscountCustomerSegments { segments { id } }
    }
  }
`;

async function getInstallationId(gql) {
  const data = await gql(`#graphql
    query { currentAppInstallation { id } }`);
  return data.currentAppInstallation.id;
}

async function writeMetafields(gql, ownerId, sets, deletes) {
  for (let i = 0; i < sets.length; i += 25) {
    const data = await gql(
      `#graphql
      mutation SetOffers($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) {
          userErrors { field message }
        }
      }`,
      {
        metafields: sets.slice(i, i + 25).map(({key, value}) => ({
          ownerId,
          namespace: OFFERS_NAMESPACE,
          key,
          type: "json",
          value: JSON.stringify(value),
        })),
      },
    );
    throwOnUserErrors(data.metafieldsSet.userErrors);
  }
  for (let i = 0; i < deletes.length; i += 25) {
    const data = await gql(
      `#graphql
      mutation DeleteOffers($metafields: [MetafieldIdentifierInput!]!) {
        metafieldsDelete(metafields: $metafields) {
          userErrors { field message }
        }
      }`,
      {
        metafields: deletes.slice(i, i + 25).map((key) => ({
          ownerId,
          namespace: OFFERS_NAMESPACE,
          key,
        })),
      },
    );
    throwOnUserErrors(data.metafieldsDelete.userErrors);
  }
}

/** metafieldsSet / metafieldsDelete for arbitrary owners, 25 per request. */
async function setMany(gql, items) {
  for (let i = 0; i < items.length; i += 25) {
    const data = await gql(
      `#graphql
      mutation SetMany($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) { userErrors { field message } }
      }`,
      {
        metafields: items.slice(i, i + 25).map(({ownerId, namespace, key, value}) => ({
          ownerId, namespace, key, type: "json", value: JSON.stringify(value),
        })),
      },
    );
    throwOnUserErrors(data.metafieldsSet.userErrors);
  }
}

async function deleteMany(gql, items) {
  for (let i = 0; i < items.length; i += 25) {
    const data = await gql(
      `#graphql
      mutation DeleteMany($metafields: [MetafieldIdentifierInput!]!) {
        metafieldsDelete(metafields: $metafields) { userErrors { field message } }
      }`,
      {metafields: items.slice(i, i + 25)},
    );
    throwOnUserErrors(data.metafieldsDelete.userErrors);
  }
}


const customerNumOf = (key) =>
  key.startsWith(CUSTOMER_PREFIX)
    ? key.slice(CUSTOMER_PREFIX.length)
    : key.startsWith(USED_PREFIX)
      ? key.slice(USED_PREFIX.length)
      : null;

/**
 * Write each customer's checkout copy { offers, used } from the app's
 * cust-<n> (personal offers) and used-<n> (used codes) lists.
 */
async function writeCustomerCopies(gql, customerNums) {
  const nums = [...new Set(customerNums)].filter(Boolean);
  for (let i = 0; i < nums.length; i += 40) {
    const batch = nums.slice(i, i + 40);
    const aliases = batch
      .map(
        (n, j) =>
          `o${j}: metafield(namespace: "${OFFERS_NAMESPACE}", key: "${CUSTOMER_PREFIX}${n}") { value }
           u${j}: metafield(namespace: "${OFFERS_NAMESPACE}", key: "${USED_PREFIX}${n}") { value }`,
      )
      .join("\n");
    const res = await gql(`#graphql
      query { currentAppInstallation { ${aliases} } }`);
    const sets = [];
    const deletes = [];
    batch.forEach((n, j) => {
      const offers = parseJson(res.currentAppInstallation[`o${j}`]?.value)?.offers ?? [];
      const used = parseJson(res.currentAppInstallation[`u${j}`]?.value)?.codes ?? [];
      const target = {ownerId: `gid://shopify/Customer/${n}`, namespace: CHECKOUT_NAMESPACE, key: CHECKOUT_KEY};
      if (offers.length || used.length) sets.push({...target, value: {offers, used}});
      else deletes.push(target);
    });
    await setMany(gql, sets);
    await deleteMany(gql, deletes);
  }
}

/** Replace this discount's entry in the shop's public checkout list. */
async function updateShopList(gql, num, publicEntry) {
  const data = await gql(
    `#graphql
    query ShopCheckoutOffers($ns: String!, $key: String!) {
      shop { id metafield(namespace: $ns, key: $key) { value } }
    }`,
    {ns: CHECKOUT_NAMESPACE, key: CHECKOUT_KEY},
  );
  const raw = data.shop.metafield?.value ?? null;
  const offers = (parseJson(raw)?.offers ?? []).filter((o) => discountNumber(o.id) !== num);
  if (publicEntry) offers.push(publicEntry);
  const next = {offers};
  if (JSON.stringify(next) !== raw) {
    await setMany(gql, [{ownerId: data.shop.id, namespace: CHECKOUT_NAMESPACE, key: CHECKOUT_KEY, value: next}]);
  }
}

function throwOnUserErrors(userErrors) {
  if (userErrors?.length) {
    throw new Error(userErrors.map((e) => e.message).join("; "));
  }
}

function parseJson(raw) {
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/** All storefront metafields currently stored: [{ key, value }] (incl. index keys). */
export async function listStorefrontOffers(gql) {
  const out = [];
  let after = null;
  do {
    const data = await gql(
      `#graphql
      query StorefrontOffers($ns: String!, $after: String) {
        currentAppInstallation {
          metafields(first: 100, namespace: $ns, after: $after) {
            nodes { key value }
            pageInfo { hasNextPage endCursor }
          }
        }
      }`,
      {ns: OFFERS_NAMESPACE, after},
    );
    const page = data.currentAppInstallation.metafields;
    for (const n of page.nodes) {
      out.push({key: n.key, value: parseJson(n.value) ?? {brand: n.key, offers: []}});
    }
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return out;
}

/**
 * Update the storefront lists for a single discount (used by the discount
 * settings UI). `previousConfig` (config before this edit) is only needed to
 * clean up listings made before the per-discount index existed.
 */
export async function syncDiscount(gql, rawDiscountId, config, previousConfig = config) {
  // The admin may hand us a plain number or another gid form; normalise it.
  const num = discountNumber(rawDiscountId);
  if (!num) throw new Error(`Unrecognised discount id: ${JSON.stringify(rawDiscountId)}`);
  const indexKey = INDEX_PREFIX + num;

  const data = await gql(
    `#graphql
    query OfferDiscount($id: ID!, $ns: String!, $indexKey: String!) {
      currentAppInstallation {
        id
        index: metafield(namespace: $ns, key: $indexKey) { value }
      }
      discountNode(id: $id) { id discount { ${DISCOUNT_FIELDS} } }
    }`,
    {id: `gid://shopify/DiscountNode/${num}`, ns: OFFERS_NAMESPACE, indexKey},
  );
  const ownerId = data.currentAppInstallation.id;
  const discount = data.discountNode?.discount;
  // Use the canonical id (same form the full rebuild stores).
  const discountId = data.discountNode?.id ?? `gid://shopify/DiscountCodeNode/${num}`;
  const indexRaw = data.currentAppInstallation.index?.value;
  const previousKeys = parseJson(indexRaw)?.keys ?? [];

  const {targets, entry, checkoutEntry} = await placementFor(gql, discountId, discount, config);
  const targetKeys = new Set(targets.map((t) => t.key));

  const labels = new Map();
  for (const k of previousKeys) labels.set(k, k);
  for (const t of await publicKeysFor(previousConfig)) labels.set(t.key, t.label);
  for (const t of targets) labels.set(t.key, t.label);

  // Read every affected list in one request using aliases.
  const keys = [...labels.keys()];
  const current = {};
  if (keys.length) {
    const aliases = keys
      .map((k, i) => `m${i}: metafield(namespace: "${OFFERS_NAMESPACE}", key: ${JSON.stringify(k)}) { value }`)
      .join("\n");
    const res = await gql(`#graphql
      query { currentAppInstallation { ${aliases} } }`);
    keys.forEach((k, i) => (current[k] = res.currentAppInstallation[`m${i}`]?.value ?? null));
  }

  const sets = [];
  const deletes = [];
  for (const key of keys) {
    const raw = current[key];
    const value = parseJson(raw);
    const offers = (value?.offers ?? []).filter((o) => discountNumber(o.id) !== num);
    if (targetKeys.has(key)) offers.push(entry);

    if (offers.length === 0) {
      if (raw) deletes.push(key);
    } else {
      const label = value?.brand && value.brand !== key ? value.brand : labels.get(key);
      const next = {brand: label, offers};
      if (JSON.stringify(next) !== raw) sets.push({key, value: next});
    }
  }

  if (targetKeys.size) {
    const nextIndex = {keys: [...targetKeys]};
    if (JSON.stringify(nextIndex) !== indexRaw) sets.push({key: indexKey, value: nextIndex});
  } else if (indexRaw) {
    deletes.push(indexKey);
  }

  await writeMetafields(gql, ownerId, sets, deletes);

  // Checkout copies.
  await writeCustomerCopies(gql, [...sets.map((x) => x.key), ...deletes].map(customerNumOf));
  const isPublic = targetKeys.size > 0 && !entry.personal;
  await updateShopList(gql, num, isPublic ? checkoutEntry : null);

  return {
    listed: targetKeys.size > 0,
    personal: Boolean(entry?.personal),
    // Shopify only blocks reuse when one of these is set.
    singleUse: Boolean(discount?.appliesOncePerCustomer || discount?.usageLimit === 1),
    segments: audienceOf(discount).type === "segments",
    code: entry?.code,
  };
}

/**
 * Rebuild everything from all discounts (used by the app home "Sync now"
 * button). Also removes deleted / expired / hidden discounts.
 */
export async function rebuildStorefrontOffers(gql, onProgress = () => {}, {allCustomers = true} = {}) {
  const ownerId = await getInstallationId(gql);
  const groups = new Map(); // key -> { brand, offers }
  const indexes = new Map(); // disc-<n> -> { keys }
  const publicCheckout = []; // shop list for checkout
  let scanned = 0;
  let listed = 0;
  let personal = 0;
  let after = null;

  do {
    const data = await gql(
      `#graphql
      query AllDiscounts($after: String) {
        discountNodes(first: 50, after: $after) {
          nodes {
            id
            metafield(namespace: "${CONFIG_NAMESPACE}", key: "${CONFIG_KEY}") { value }
            discount { ${DISCOUNT_FIELDS} }
          }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      {after},
    );
    const page = data.discountNodes;
    for (const node of page.nodes) {
      scanned++;
      if (!node.metafield?.value) continue;
      const config = parseConfig(node.metafield.value);
      const {targets, entry, checkoutEntry} = await placementFor(gql, node.id, node.discount, config);
      if (!targets.length) continue;
      listed++;
      if (entry.personal) personal++;
      else publicCheckout.push(checkoutEntry);
      for (const {key, label} of targets) {
        if (!groups.has(key)) groups.set(key, {brand: label, offers: []});
        groups.get(key).offers.push(entry);
      }
      indexes.set(INDEX_PREFIX + discountNumber(node.id), {keys: targets.map((t) => t.key)});
    }
    onProgress({scanned, listed});
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);

  const wanted = new Map([...groups, ...indexes]);
  const existing = await listStorefrontOffers(gql);
  const existingByKey = new Map(existing.map((e) => [e.key, JSON.stringify(e.value)]));
  const sets = [...wanted]
    .filter(([key, value]) => existingByKey.get(key) !== JSON.stringify(value))
    .map(([key, value]) => ({key, value}));
  // used-<n> and state are maintained separately (trackUsedCodes), never pruned here.
  const deletes = existing
    .map((e) => e.key)
    .filter((k) => !wanted.has(k) && !k.startsWith(USED_PREFIX) && k !== STATE_KEY);

  await writeMetafields(gql, ownerId, sets, deletes);

  // Checkout copies. "Sync now" rewrites every customer (fills in customers
  // from before this feature); scheduled runs only touch changed ones.
  const customerKeys = allCustomers
    ? [...groups.keys(), ...existing.map((e) => e.key)]
    : [...sets.map((x) => x.key), ...deletes];
  await writeCustomerCopies(gql, customerKeys.map(customerNumOf));

  const shop = await gql(
    `#graphql
    query ShopCheckoutOffers($ns: String!, $key: String!) {
      shop { id metafield(namespace: $ns, key: $key) { value } }
    }`,
    {ns: CHECKOUT_NAMESPACE, key: CHECKOUT_KEY},
  );
  const shopNext = {offers: publicCheckout};
  if (JSON.stringify(shopNext) !== (shop.shop.metafield?.value ?? null)) {
    await setMany(gql, [
      {ownerId: shop.shop.id, namespace: CHECKOUT_NAMESPACE, key: CHECKOUT_KEY, value: shopNext},
    ]);
  }

  return {
    scanned,
    listed,
    personal,
    groups: groups.size,
    updated: sets.filter((s) => !isIndexKey(s.key)).length,
    removed: deletes.filter((k) => !isIndexKey(k)).length,
  };
}

/**
 * Find orders since the last check that used a once-per-customer code from the
 * offer lists, and remember the code as "used" for that customer so it's
 * hidden for them on the product page and at checkout.
 */
export async function trackUsedCodes(gql, {defaultLookbackDays = 60} = {}) {
  const ownerId = await getInstallationId(gql);
  const runStartedAt = new Date();
  const all = await listStorefrontOffers(gql);
  const state = all.find((e) => e.key === STATE_KEY)?.value ?? {};

  const onceCodes = new Set();
  for (const e of all) {
    if (isIndexKey(e.key)) continue;
    for (const o of e.value.offers ?? []) if (o.once) onceCodes.add(String(o.code).toUpperCase());
  }

  // Re-check a few minutes of overlap so no order slips between runs.
  const since = state.ordersCheckedAt
    ? new Date(Date.parse(state.ordersCheckedAt) - 10 * 60 * 1000)
    : new Date(Date.now() - defaultLookbackDays * 24 * 60 * 60 * 1000);

  const used = new Map(); // customer num -> Set(codes)
  let ordersChecked = 0;
  if (onceCodes.size) {
    let after = null;
    do {
      const data = await gql(
        `#graphql
        query UsedCodeOrders($q: String!, $after: String) {
          orders(first: 100, after: $after, query: $q) {
            nodes { cancelledAt discountCodes customer { id } }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        {q: `created_at:>='${since.toISOString()}'`, after},
      );
      for (const o of data.orders.nodes) {
        ordersChecked++;
        const n = discountNumber(o.customer?.id);
        if (!n || o.cancelledAt) continue;
        for (const code of o.discountCodes || []) {
          const c = String(code).toUpperCase();
          if (!onceCodes.has(c)) continue;
          if (!used.has(n)) used.set(n, new Set());
          used.get(n).add(c);
        }
      }
      after = data.orders.pageInfo.hasNextPage ? data.orders.pageInfo.endCursor : null;
    } while (after);
  }

  // Merge into used-<n> lists.
  const existingUsed = new Map(
    all.filter((e) => e.key.startsWith(USED_PREFIX)).map((e) => [e.key, e.value.codes ?? []]),
  );
  const sets = [];
  for (const [n, codes] of used) {
    const key = USED_PREFIX + n;
    const before = existingUsed.get(key) ?? [];
    const merged = [...new Set([...before, ...codes])];
    if (merged.length !== before.length) sets.push({key, value: {codes: merged}});
  }
  sets.push({key: STATE_KEY, value: {...state, ordersCheckedAt: runStartedAt.toISOString()}});

  await writeMetafields(gql, ownerId, sets, []);
  const changed = sets.filter((x) => x.key.startsWith(USED_PREFIX));
  await writeCustomerCopies(gql, changed.map((x) => customerNumOf(x.key)));
  return {ordersChecked, customersUpdated: changed.length, onceCodes: onceCodes.size};
}

/** Wrap a raw GraphQL executor with error handling and throttle retries. */
export function makeGql(execute) {
  return async function gql(query, variables) {
    for (let attempt = 0; ; attempt++) {
      const res = await execute(query, variables);
      const throttled = res?.errors?.some((e) => e.extensions?.code === "THROTTLED");
      if (throttled && attempt < 5) {
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        continue;
      }
      if (res?.errors?.length) {
        throw new Error([...new Set(res.errors.map((e) => e.message))].join("; "));
      }
      return res.data;
    }
  };
}
