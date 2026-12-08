// Scheduled sync (GitHub Actions, every 15 min):
//   1. Rebuild storefront + checkout offer lists from all discounts, so
//      expired / deactivated / deleted / used-up discounts disappear.
//   2. Record once-per-customer codes customers have used, so those codes are
//      hidden for them on the product page and at checkout.
//
// Env: SHOPIFY_SHOP (xxx.myshopify.com), SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET
import {
  rebuildStorefrontOffers,
  trackUsedCodes,
  makeGql,
} from "../shared/models/storefrontOffers.js";

const API_VERSION = "2026-07";
const {SHOPIFY_SHOP, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET} = process.env;

if (!SHOPIFY_SHOP || !SHOPIFY_CLIENT_ID || !SHOPIFY_CLIENT_SECRET) {
  console.error("Missing SHOPIFY_SHOP, SHOPIFY_CLIENT_ID or SHOPIFY_CLIENT_SECRET");
  process.exit(1);
}

async function getAccessToken() {
  const res = await fetch(`https://${SHOPIFY_SHOP}/admin/oauth/access_token`, {
    method: "POST",
    headers: {"Content-Type": "application/x-www-form-urlencoded"},
    body: new URLSearchParams({
      client_id: SHOPIFY_CLIENT_ID,
      client_secret: SHOPIFY_CLIENT_SECRET,
      grant_type: "client_credentials",
    }),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Token request failed (${res.status}): ${text.slice(0, 200)}`);
  }
  if (!json.access_token) throw new Error(`No access token: ${text.slice(0, 200)}`);
  return json.access_token;
}

const token = await getAccessToken();
const gql = makeGql((query, variables) =>
  fetch(`https://${SHOPIFY_SHOP}/admin/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: {"Content-Type": "application/json", "X-Shopify-Access-Token": token},
    body: JSON.stringify({query, variables}),
  }).then((r) => r.json()),
);

const started = Date.now();
const offers = await rebuildStorefrontOffers(gql, undefined, {allCustomers: false});
console.log("Offers:", JSON.stringify(offers));
const used = await trackUsedCodes(gql);
console.log("Used codes:", JSON.stringify(used));
console.log(`Done in ${((Date.now() - started) / 1000).toFixed(1)}s`);
