// Discount eligibility & expiration scenarios, end to end:
//   discounts -> sync (storefrontOffers.js) -> metafields read by the PDP block
//   and the checkout extension (offers.js), compared with the discount Function.
// Run: node --test tests/
import {test, describe} from "node:test";
import assert from "node:assert/strict";

import {
  rebuildStorefrontOffers,
  syncDiscount,
  trackUsedCodes,
  parseConfig,
  vendorKey,
} from "../shared/models/storefrontOffers.js";
import {selectCheckoutOffers} from "../extensions/checkout-offers/src/offers.js";
import {cartLinesDiscountsGenerateRun as runFunction} from "../extensions/discount-function/src/cart_lines_discounts_generate_run.js";
import {fakeShop, codeDiscount, checkoutLine, functionInput} from "./helpers/fakeShop.mjs";

const PAST = "2020-01-01T00:00:00Z";
const FUTURE = "2099-01-01T00:00:00Z";
const FIXED_200 = {type: "fixed", amounts: {INR: 200}, minSubtotal: {INR: 1000}, appliesTo: "all"};

const checkoutCodes = (shop, {customer, lines = [checkoutLine(5000)], applied = [], now} = {}) =>
  selectCheckoutOffers({
    entries: shop.checkoutEntries(customer),
    lines,
    currency: "INR",
    appliedCodes: applied,
    now,
  }).map((o) => o.code);

const pdpCodes = (list) => list.map((o) => o.code);

// ---------------------------------------------------------------------------
describe("1. Customer-specific discounts after use", () => {
  test("once-per-customer code is hidden for that customer on PDP and checkout after they order with it", async () => {
    const shop = fakeShop({
      discounts: [
        codeDiscount(1, {code: "VIP500", customers: [11, 12], appliesOncePerCustomer: true, config: FIXED_200}),
      ],
    });
    await rebuildStorefrontOffers(shop.gql);

    // Before use: listed only for customers 11 and 12, not publicly.
    assert.deepEqual(pdpCodes(shop.pdpList("cust-11")), ["VIP500"]);
    assert.deepEqual(pdpCodes(shop.pdpList("cust-12")), ["VIP500"]);
    assert.deepEqual(shop.pdpList("all"), []);
    assert.deepEqual(checkoutCodes(shop, {customer: 11}), ["VIP500"]);
    assert.deepEqual(checkoutCodes(shop, {customer: 99}), [], "other customers never see it");
    assert.deepEqual(checkoutCodes(shop), [], "guests never see it");

    // Customer 11 places an order with the code.
    shop.state.orders = [
      {cancelledAt: null, discountCodes: ["vip500"], customer: {id: "gid://shopify/Customer/11"}},
    ];
    const r = await trackUsedCodes(shop.gql);
    assert.equal(r.customersUpdated, 1);

    // PDP: the block skips codes in used-<customer id>.
    assert.deepEqual(shop.pdpUsed(11), ["VIP500"]);
    assert.deepEqual(shop.pdpUsed(12), []);
    // Checkout: hidden for 11, still offered to 12.
    assert.deepEqual(checkoutCodes(shop, {customer: 11}), []);
    assert.deepEqual(checkoutCodes(shop, {customer: 12}), ["VIP500"]);
  });

  test("cashback voucher (customer-specific, usage limit 1) is hidden on PDP and checkout after the order", async () => {
    // Same settings issueCashback() uses (shared/models/cashback.js).
    const d = codeDiscount(7, {
      code: "CB-1060",
      customers: [31445247590710],
      usageLimit: 1,
      appliesOncePerCustomer: true,
      endsAt: FUTURE,
      config: {amounts: {INR: 51.25}, vendors: [], minSubtotal: {}, title: "Your 5% Cashback"},
    });
    const shop = fakeShop({discounts: [d]});
    await rebuildStorefrontOffers(shop.gql);
    const [entry] = shop.pdpList("cust-31445247590710");
    assert.equal(entry.once, true, "PDP block hides it as soon as the customer's order has the code");
    assert.deepEqual(checkoutCodes(shop, {customer: 31445247590710}), ["CB-1060"]);

    // Order placed with the voucher; Shopify's usage count hasn't caught up yet.
    shop.state.orders = [
      {cancelledAt: null, discountCodes: ["CB-1060"], customer: {id: "gid://shopify/Customer/31445247590710"}},
    ];
    await rebuildStorefrontOffers(shop.gql, undefined, {allCustomers: false});
    await trackUsedCodes(shop.gql);
    assert.deepEqual(shop.pdpUsed(31445247590710), ["CB-1060"]);
    assert.deepEqual(checkoutCodes(shop, {customer: 31445247590710}), []);

    // Later, once Shopify counts the use, it's removed from the lists entirely.
    d.discount.asyncUsageCount = 1;
    await rebuildStorefrontOffers(shop.gql);
    assert.deepEqual(shop.pdpList("cust-31445247590710"), []);
  });

  test("a code limited to 1 use in total is treated as single-use for its customer", async () => {
    const shop = fakeShop({discounts: [codeDiscount(8, {code: "ONE", customers: [3], usageLimit: 1, config: FIXED_200})]});
    await rebuildStorefrontOffers(shop.gql);
    assert.equal(shop.pdpList("cust-3")[0].once, true);
  });

  test("a public once-per-customer code is hidden only for the customer who used it", async () => {
    const shop = fakeShop({
      discounts: [codeDiscount(2, {code: "WELCOME", appliesOncePerCustomer: true, config: FIXED_200})],
      orders: [{cancelledAt: null, discountCodes: ["WELCOME"], customer: {id: "gid://shopify/Customer/5"}}],
    });
    await rebuildStorefrontOffers(shop.gql);
    await trackUsedCodes(shop.gql);
    assert.deepEqual(checkoutCodes(shop, {customer: 5}), []);
    assert.deepEqual(checkoutCodes(shop, {customer: 6}), ["WELCOME"]);
    assert.deepEqual(checkoutCodes(shop), ["WELCOME"]);
  });

  test("a cancelled order doesn't mark the code as used", async () => {
    const shop = fakeShop({
      discounts: [codeDiscount(3, {code: "VIP", customers: [11], appliesOncePerCustomer: true, config: FIXED_200})],
      orders: [{cancelledAt: PAST, discountCodes: ["VIP"], customer: {id: "gid://shopify/Customer/11"}}],
    });
    await rebuildStorefrontOffers(shop.gql);
    await trackUsedCodes(shop.gql);
    assert.deepEqual(checkoutCodes(shop, {customer: 11}), ["VIP"]);
  });

  test("a code with a total usage limit disappears for everyone once it is used up", async () => {
    const d = codeDiscount(4, {code: "ONEOFF", customers: [11], usageLimit: 1, config: FIXED_200});
    const shop = fakeShop({discounts: [d]});
    await rebuildStorefrontOffers(shop.gql);
    assert.deepEqual(checkoutCodes(shop, {customer: 11}), ["ONEOFF"]);

    d.discount.asyncUsageCount = 1; // Shopify counts the order
    await rebuildStorefrontOffers(shop.gql);
    assert.deepEqual(shop.pdpList("cust-11"), []);
    assert.deepEqual(checkoutCodes(shop, {customer: 11}), []);
  });

  test("customer-specific code WITHOUT a use limit stays valid after use, and the settings UI is warned", async () => {
    // Shopify itself lets this code be reused, so it must stay listed (showing
    // it as used would be wrong). The merchant gets a warning instead.
    const d = codeDiscount(5, {code: "REUSE", customers: [11], config: FIXED_200});
    const shop = fakeShop({
      discounts: [d],
      orders: [{cancelledAt: null, discountCodes: ["REUSE"], customer: {id: "gid://shopify/Customer/11"}}],
    });
    const r = await syncDiscount(shop.gql, d.id, parseConfig(JSON.stringify(d.config)));
    assert.equal(r.personal, true);
    assert.equal(r.singleUse, false, "settings UI shows the 'personalReusable' warning");

    await trackUsedCodes(shop.gql);
    assert.deepEqual(checkoutCodes(shop, {customer: 11}), ["REUSE"]);

    d.discount.appliesOncePerCustomer = true;
    const r2 = await syncDiscount(shop.gql, d.id, parseConfig(JSON.stringify(d.config)));
    assert.equal(r2.singleUse, true, "no warning once limited to one use");
  });

  test("segment-limited discounts are never shown (membership can't be checked on PDP/checkout)", async () => {
    const shop = fakeShop({discounts: [codeDiscount(6, {code: "SEG", segments: true, config: FIXED_200})]});
    await rebuildStorefrontOffers(shop.gql);
    assert.deepEqual(shop.pdpList("all"), []);
    assert.deepEqual(checkoutCodes(shop), []);
  });
});

// ---------------------------------------------------------------------------
describe("2. Expired / used-up discounts are not displayed", () => {
  const cases = {
    "status EXPIRED (ended or deactivated)": {status: "EXPIRED", endsAt: PAST},
    "end date passed but status not refreshed yet": {status: "ACTIVE", endsAt: PAST},
    "usage limit reached": {usageLimit: 10, asyncUsageCount: 10},
  };
  for (const [name, overrides] of Object.entries(cases)) {
    test(`not listed: ${name}`, async () => {
      const shop = fakeShop({
        discounts: [
          codeDiscount(10, {code: "GONE", ...overrides, config: FIXED_200}),
          codeDiscount(11, {code: "GONEVIP", customers: [7], ...overrides, config: FIXED_200}),
        ],
      });
      await rebuildStorefrontOffers(shop.gql);
      assert.deepEqual(shop.pdpList("all"), []);
      assert.deepEqual(shop.pdpList("cust-7"), []);
      assert.deepEqual(checkoutCodes(shop, {customer: 7}), []);
    });
  }

  test("a listed discount is removed from PDP and checkout lists when it later expires", async () => {
    const d = codeDiscount(12, {code: "SOON", config: FIXED_200});
    const shop = fakeShop({discounts: [d]});
    await rebuildStorefrontOffers(shop.gql);
    assert.deepEqual(pdpCodes(shop.pdpList("all")), ["SOON"]);

    Object.assign(d.discount, {status: "EXPIRED", endsAt: PAST});
    await rebuildStorefrontOffers(shop.gql);
    assert.deepEqual(shop.pdpList("all"), []);
    assert.deepEqual(checkoutCodes(shop), []);
    assert.ok(!shop.appKeys().includes("disc-12"), "index cleaned up");
  });

  test("a deleted discount is removed", async () => {
    const shop = fakeShop({discounts: [codeDiscount(13, {code: "DEL", config: FIXED_200})]});
    await rebuildStorefrontOffers(shop.gql);
    shop.state.discounts = [];
    await rebuildStorefrontOffers(shop.gql);
    assert.deepEqual(shop.pdpList("all"), []);
    assert.deepEqual(checkoutCodes(shop), []);
  });

  test("checkout hides an offer between its end time and the next sync, and before its start time", async () => {
    const shop = fakeShop({
      discounts: [codeDiscount(14, {code: "WINDOW", startsAt: "2027-01-01T00:00:00Z", endsAt: "2027-02-01T00:00:00Z", config: FIXED_200})],
    });
    await rebuildStorefrontOffers(shop.gql);
    const at = (iso) => checkoutCodes(shop, {now: Date.parse(iso)});
    assert.deepEqual(at("2026-12-31T23:59:59Z"), [], "not started");
    assert.deepEqual(at("2027-01-15T00:00:00Z"), ["WINDOW"]);
    assert.deepEqual(at("2027-02-01T00:00:00Z"), [], "ended (end time is exclusive)");
  });

  test("the PDP list carries start/end dates so the block can hide it between syncs", async () => {
    const shop = fakeShop({discounts: [codeDiscount(15, {code: "DATES", endsAt: FUTURE, config: FIXED_200})]});
    await rebuildStorefrontOffers(shop.gql);
    const [o] = shop.pdpList("all");
    assert.equal(o.endsAt, FUTURE);
    assert.ok(o.startsAt);
  });
});

// ---------------------------------------------------------------------------
describe("3. Only eligible orders: shown at checkout iff the Function applies it", () => {
  test("minimum order not met: hidden at checkout and not applied", async () => {
    const shop = fakeShop({discounts: [codeDiscount(20, {code: "MIN1000", config: FIXED_200})]});
    await rebuildStorefrontOffers(shop.gql);
    const lines = [checkoutLine(999)];
    assert.deepEqual(checkoutCodes(shop, {lines}), []);
    assert.deepEqual(runFunction(functionInput(lines, FIXED_200)).operations, []);

    const enough = [checkoutLine(600), checkoutLine(400, {productId: 2})];
    assert.deepEqual(checkoutCodes(shop, {lines: enough}), ["MIN1000"]);
    assert.equal(runFunction(functionInput(enough, FIXED_200)).operations.length, 1);
  });

  test("brand offer: only lines of that brand count, and it's listed only for that brand on PDP", async () => {
    const config = {...FIXED_200, appliesTo: "vendors", vendors: [" Gucci "]};
    const shop = fakeShop({discounts: [codeDiscount(21, {code: "GUCCI", config})]});
    await rebuildStorefrontOffers(shop.gql);
    assert.deepEqual(pdpCodes(shop.pdpList(await vendorKey("gucci"))), ["GUCCI"]);
    assert.deepEqual(shop.pdpList("all"), []);

    const mixed = [checkoutLine(800, {vendor: "gucci"}), checkoutLine(5000, {productId: 2, vendor: "Prada"})];
    assert.deepEqual(checkoutCodes(shop, {lines: mixed}), [], "only 800 of Gucci < 1000");
    assert.deepEqual(runFunction(functionInput(mixed, config)).operations, []);

    const ok = [checkoutLine(1200, {vendor: "GUCCI"}), checkoutLine(5000, {productId: 2, vendor: "Prada"})];
    assert.deepEqual(checkoutCodes(shop, {lines: ok}), ["GUCCI"]);
    const out = runFunction(functionInput(ok, config));
    assert.deepEqual(out.operations[0].orderDiscountsAdd.candidates[0].targets, [
      {orderSubtotal: {excludedCartLineIds: ["gid://shopify/CartLine/1"]}},
    ]);
  });

  test("product and collection offers only count matching products", async () => {
    const byProduct = {...FIXED_200, appliesTo: "products", productIds: ["gid://shopify/Product/42"]};
    const byCollection = {...FIXED_200, appliesTo: "collections", collectionIds: ["gid://shopify/Collection/9"]};
    const shop = fakeShop({
      discounts: [codeDiscount(22, {code: "P42", config: byProduct}), codeDiscount(23, {code: "C9", config: byCollection})],
      collections: {"gid://shopify/Collection/9": [77]},
    });
    await rebuildStorefrontOffers(shop.gql);

    const p42 = [checkoutLine(1500, {productId: 42})];
    const p77 = [checkoutLine(1500, {productId: 77})];
    const other = [checkoutLine(1500, {productId: 1})];
    assert.deepEqual(checkoutCodes(shop, {lines: p42}), ["P42"]);
    assert.deepEqual(checkoutCodes(shop, {lines: p77}), ["C9"]);
    assert.deepEqual(checkoutCodes(shop, {lines: other}), []);
    assert.equal(runFunction(functionInput(p42, byProduct)).operations.length, 1);
    assert.equal(runFunction(functionInput(other, byProduct)).operations.length, 0);
    assert.equal(runFunction(functionInput(p77, byCollection, {collectionProductIds: [77]})).operations.length, 1);

    // PDP gets exact product ids for the collection offer.
    const c9 = shop.pdpList("all").find((o) => o.code === "C9");
    assert.deepEqual(c9.products, [77]);
  });

  test("offers that can never apply are not shown anywhere", async () => {
    const never = {
      "brands selected but list empty": {...FIXED_200, appliesTo: "vendors", vendors: []},
      "collections selected but none chosen": {...FIXED_200, appliesTo: "collections", collectionIds: []},
      "products selected but none chosen": {...FIXED_200, appliesTo: "products", productIds: []},
      "percentage over 100": {type: "percentage", percentage: 150, appliesTo: "all"},
      "zero amounts": {type: "fixed", amounts: {INR: 0}, appliesTo: "all"},
    };
    const shop = fakeShop({
      discounts: Object.values(never).map((config, i) => codeDiscount(30 + i, {code: `NEVER${i}`, config})),
    });
    await rebuildStorefrontOffers(shop.gql);
    for (const [name, config] of Object.entries(never)) {
      assert.deepEqual(runFunction(functionInput([checkoutLine(5000)], config)).operations, [], name);
    }
    assert.deepEqual(shop.appKeys().filter((k) => !k.startsWith("state")), []);
    assert.deepEqual(checkoutCodes(shop), []);
  });

  test("no amount for the shopper's currency: hidden at checkout and not applied", async () => {
    const config = {type: "fixed", amounts: {GBP: 20}, appliesTo: "all"};
    const shop = fakeShop({discounts: [codeDiscount(40, {code: "GBPONLY", config})]});
    await rebuildStorefrontOffers(shop.gql);
    assert.deepEqual(checkoutCodes(shop), []);
    assert.deepEqual(runFunction(functionInput([checkoutLine(5000)], config, {currency: "INR"})).operations, []);
  });

  test("an applied offer stays visible (marked applied) even though its own discount lowers line totals", async () => {
    const shop = fakeShop({discounts: [codeDiscount(41, {code: "MIN1000", config: FIXED_200})]});
    await rebuildStorefrontOffers(shop.gql);
    const offers = selectCheckoutOffers({
      entries: shop.checkoutEntries(),
      lines: [checkoutLine(900)],
      currency: "INR",
      appliedCodes: ["min1000"],
    });
    assert.deepEqual(offers.map((o) => [o.code, o.applied]), [["MIN1000", true]]);
  });
});

// ---------------------------------------------------------------------------
describe("4. Checkout display matches the Function for every cart", () => {
  const configs = [
    FIXED_200,
    {type: "fixed", amounts: {INR: 500}, appliesTo: "all"}, // min defaults to amount
    {type: "percentage", percentage: 10, appliesTo: "all"},
    {type: "percentage", percentage: 15, minSubtotal: {INR: 2000}, appliesTo: "vendors", vendors: ["Gucci"]},
    {type: "fixed", amounts: {INR: 300}, minSubtotal: {INR: 1500}, appliesTo: "products", productIds: ["gid://shopify/Product/2", "3"]},
    {type: "fixed", amounts: {INR: 100}, appliesTo: "collections", collectionIds: ["gid://shopify/Collection/9"]},
  ];
  const carts = [
    [],
    [checkoutLine(0)],
    [checkoutLine(499)],
    [checkoutLine(500)],
    [checkoutLine(999.99)],
    [checkoutLine(1000)],
    [checkoutLine(1499, {productId: 2, vendor: "Prada"})],
    [checkoutLine(1000, {productId: 2, vendor: "Prada"}), checkoutLine(600, {productId: 3, vendor: "Gucci"})],
    [checkoutLine(1999, {vendor: "gucci"}), checkoutLine(4000, {productId: 9, vendor: "Prada"})],
    [checkoutLine(2000, {vendor: "GUCCI"})],
    [checkoutLine(150, {productId: 77, vendor: "Prada"})],
    [checkoutLine(50, {productId: 77, vendor: "Prada"}), checkoutLine(5000, {productId: 1})],
  ];

  test("offer shown at checkout <=> Function applies a discount (all configs x carts)", async () => {
    let checked = 0;
    for (const [i, config] of configs.entries()) {
      const shop = fakeShop({
        discounts: [codeDiscount(50 + i, {code: `C${i}`, config})],
        collections: {"gid://shopify/Collection/9": [77]},
      });
      await rebuildStorefrontOffers(shop.gql);
      for (const lines of carts) {
        const shown = checkoutCodes(shop, {lines}).length === 1;
        const applied =
          runFunction(functionInput(lines, config, {collectionProductIds: [77]})).operations.length === 1;
        assert.equal(shown, applied, `config ${i}, cart ${JSON.stringify(lines.map((l) => l.cost.totalAmount.amount))}`);
        checked++;
      }
    }
    assert.equal(checked, configs.length * carts.length);
  });
});
