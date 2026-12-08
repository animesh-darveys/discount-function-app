// In-memory stand-in for the Admin GraphQL API, covering the queries and
// mutations shared/models/storefrontOffers.js sends. Lets the sync run end to
// end and exposes the metafields it writes (what the PDP and checkout read).

export function fakeShop({discounts = [], orders = [], collections = {}} = {}) {
  const app = new Map(); // storefront_offers/<key> on the app installation -> JSON string
  let shopCheckout = null; // shop $app.checkout_offers
  const customerCheckout = new Map(); // customer num -> $app.checkout_offers JSON string
  const state = {discounts, orders, collections};

  const num = (gid) => String(gid).match(/(\d+)$/)[1];
  const nodeFor = (d) => ({
    id: d.id,
    metafield: {value: JSON.stringify(d.config)},
    discount: d.discount,
  });
  const aliasRe = /(\w+): metafield\(namespace: "[^"]+", key: "([^"]+)"\)/g;

  async function gql(query, vars = {}) {
    if (query.includes("mutation SetOffers")) {
      for (const m of vars.metafields) app.set(m.key, m.value);
      return {metafieldsSet: {userErrors: []}};
    }
    if (query.includes("mutation DeleteOffers")) {
      for (const m of vars.metafields) app.delete(m.key);
      return {metafieldsDelete: {userErrors: []}};
    }
    if (query.includes("mutation SetMany")) {
      for (const m of vars.metafields) {
        if (m.ownerId.includes("/Customer/")) customerCheckout.set(num(m.ownerId), m.value);
        else shopCheckout = m.value;
      }
      return {metafieldsSet: {userErrors: []}};
    }
    if (query.includes("mutation DeleteMany")) {
      for (const m of vars.metafields) {
        if (m.ownerId.includes("/Customer/")) customerCheckout.delete(num(m.ownerId));
        else shopCheckout = null;
      }
      return {metafieldsDelete: {userErrors: []}};
    }
    if (query.includes("query OfferDiscount")) {
      const d = state.discounts.find((x) => num(x.id) === num(vars.id));
      return {
        currentAppInstallation: {
          id: "gid://shopify/AppInstallation/1",
          index: app.has(vars.indexKey) ? {value: app.get(vars.indexKey)} : null,
        },
        discountNode: d ? {id: d.id, discount: d.discount} : null,
      };
    }
    if (query.includes("discountNodes(")) {
      return {
        discountNodes: {
          nodes: state.discounts.map(nodeFor),
          pageInfo: {hasNextPage: false, endCursor: null},
        },
      };
    }
    if (query.includes("metafields(first: 100")) {
      return {
        currentAppInstallation: {
          metafields: {
            nodes: [...app].map(([key, value]) => ({key, value})),
            pageInfo: {hasNextPage: false, endCursor: null},
          },
        },
      };
    }
    if (query.includes("ShopCheckoutOffers")) {
      return {shop: {id: "gid://shopify/Shop/1", metafield: shopCheckout ? {value: shopCheckout} : null}};
    }
    if (query.includes("UsedCodeOrders")) {
      return {orders: {nodes: state.orders, pageInfo: {hasNextPage: false, endCursor: null}}};
    }
    if (query.includes("CollectionProducts")) {
      const ids = state.collections[vars.id] ?? [];
      return {
        collection: {
          products: {
            nodes: ids.map((n) => ({id: `gid://shopify/Product/${n}`})),
            pageInfo: {hasNextPage: false, endCursor: null},
          },
        },
      };
    }
    if (query.includes("currentAppInstallation { id }")) {
      return {currentAppInstallation: {id: "gid://shopify/AppInstallation/1"}};
    }
    if (query.includes("metafield(namespace:")) {
      // Aliased batch read: { m0: metafield(namespace: "...", key: "...") { value } ... }
      const out = {};
      for (const [, alias, key] of query.matchAll(aliasRe)) {
        out[alias] = app.has(key) ? {value: app.get(key)} : null;
      }
      return {currentAppInstallation: out};
    }
    throw new Error(`fakeShop: unhandled query:\n${query}`);
  }

  const parsed = (raw) => (raw ? JSON.parse(raw) : null);
  return {
    gql,
    state,
    /** Offer list the PDP block reads for a key ("all", "cust-<n>", vendor hash). */
    pdpList: (key) => parsed(app.get(key))?.offers ?? [],
    /** used-<n> list the PDP block reads. */
    pdpUsed: (n) => parsed(app.get(`used-${n}`))?.codes ?? [],
    appKeys: () => [...app.keys()],
    /** What useAppMetafields() returns at checkout for this (optional) customer. */
    checkoutEntries(customerNum) {
      const entries = [];
      if (customerNum && customerCheckout.has(String(customerNum))) {
        entries.push({target: {type: "customer"}, metafield: {value: customerCheckout.get(String(customerNum))}});
      }
      if (shopCheckout) entries.push({target: {type: "shop"}, metafield: {value: shopCheckout}});
      return entries;
    },
  };
}

/** A DiscountCodeApp node as the Admin API returns it. */
export function codeDiscount(n, {
  code,
  status = "ACTIVE",
  startsAt = "2026-01-01T00:00:00Z",
  endsAt = null,
  usageLimit = null,
  asyncUsageCount = 0,
  appliesOncePerCustomer = false,
  customers = null, // [customer nums] => customer-specific
  segments = false,
  config,
}) {
  let context = {__typename: "DiscountBuyerSelectionAll"};
  if (customers) {
    context = {
      __typename: "DiscountCustomers",
      customers: customers.map((c) => ({id: `gid://shopify/Customer/${c}`})),
    };
  } else if (segments) {
    context = {__typename: "DiscountCustomerSegments", segments: [{id: "gid://shopify/Segment/1"}]};
  }
  return {
    id: `gid://shopify/DiscountCodeNode/${n}`,
    config: {showOnStorefront: true, ...config},
    discount: {
      __typename: "DiscountCodeApp",
      status,
      startsAt,
      endsAt,
      codes: {nodes: [{code}]},
      usageLimit,
      asyncUsageCount,
      appliesOncePerCustomer,
      context,
    },
  };
}

/** A checkout cart line (useCartLines shape). */
export function checkoutLine(amount, {productId = 1, vendor = "Gucci"} = {}) {
  return {
    cost: {totalAmount: {amount}},
    merchandise: {product: {id: `gid://shopify/Product/${productId}`, vendor}},
  };
}

/** Discount Function input for the same cart, with this discount's config. */
export function functionInput(lines, config, {currency = "INR", collectionProductIds = []} = {}) {
  return {
    cart: {
      cost: {subtotalAmount: {currencyCode: currency}},
      lines: lines.map((l, i) => {
        const product = l.merchandise.product;
        return {
          id: `gid://shopify/CartLine/${i}`,
          cost: {subtotalAmount: {amount: String(l.cost.totalAmount.amount)}},
          merchandise: {
            product: {
              id: product.id,
              vendor: product.vendor,
              inAnyCollection: collectionProductIds.includes(Number(product.id.split("/").pop())),
            },
          },
        };
      }),
    },
    discount: {config: {value: JSON.stringify(config)}, legacyConfig: null},
  };
}
