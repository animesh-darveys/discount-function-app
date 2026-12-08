import "@shopify/ui-extensions/preact";
import {render} from "preact";
import {useState, useMemo, useEffect} from "preact/hooks";
import {
  CONFIG_NAMESPACE,
  CONFIG_KEY,
  parseConfig,
  syncDiscount,
  makeGql,
} from "../../../shared/models/storefrontOffers.js";

// Older discounts (create-coupon.mjs) stored config here; read it as a fallback.
const LEGACY_KEY = "config";
// Input-query variables for the Function ({ collectionIds }).
const VARIABLES_KEY = "function-variables";
const CURRENCIES = ["INR", "EUR", "GBP"];

export default async () => {
  render(<App />, document.body);
};

const gql = makeGql((query, variables) => shopify.query(query, {variables}));

function App() {
  const {applyMetafieldChange, i18n, data, discounts, resourcePicker} = shopify;
  const discountId = data?.id;
  const t = (key, vars) => i18n.translate(key, vars);

  // Saved config, as stored on the discount.
  const saved = useMemo(
    () =>
      parseConfig(
        data?.metafields?.find((m) => m.key === CONFIG_KEY)?.value ??
          data?.metafields?.find((m) => m.key === LEGACY_KEY)?.value,
      ),
    [data?.metafields],
  );
  const initialVendors = saved.vendors.join(", ");

  const [type, setType] = useState(saved.type);
  const [percentage, setPercentage] = useState(saved.percentage || "");
  const [amounts, setAmounts] = useState(saved.amounts);
  const [minSubtotal, setMinSubtotal] = useState(saved.minSubtotal);
  const [appliesTo, setAppliesTo] = useState(saved.appliesTo);
  const [vendors, setVendors] = useState(initialVendors);
  const [initialResources, setInitialResources] = useState({collections: [], products: []});
  const [collections, setCollections] = useState([]); // [{id, title}]
  const [products, setProducts] = useState([]); // [{id, title}]
  const [loading, setLoading] = useState(true);
  const [showOnStorefront, setShowOnStorefront] = useState(saved.showOnStorefront);
  const [message, setMessage] = useState(saved.message);
  const [title, setTitle] = useState(saved.title);
  const [error, setError] = useState();
  const [syncNote, setSyncNote] = useState();

  // This Function only produces order discounts — keep the class in sync.
  useEffect(() => {
    const current = discounts?.discountClasses?.value ?? [];
    if (current.length !== 1 || current[0] !== "order") {
      discounts?.updateDiscountClasses?.(["order"]);
    }
  }, []);

  // Load titles of the saved collections / products.
  useEffect(() => {
    (async () => {
      setLoading(true);
      try {
        const [cols, prods] = await Promise.all([
          titlesFor(saved.collectionIds),
          titlesFor(saved.productIds),
        ]);
        setInitialResources({collections: cols, products: prods});
        setCollections(cols);
        setProducts(prods);
      } catch (e) {
        setError(String(e.message || e));
      }
      setLoading(false);
    })();
  }, [saved]);

  // On open, make sure the storefront list matches this discount
  // (covers newly created discounts and code changes).
  useEffect(() => {
    if (discountId) {
      syncDiscount(gql, discountId, saved).catch((e) =>
        setSyncNote(t("storefront.syncError", {message: e.message})),
      );
    }
  }, [discountId]);

  const resetForm = () => {
    setType(saved.type);
    setPercentage(saved.percentage || "");
    setAmounts(saved.amounts);
    setMinSubtotal(saved.minSubtotal);
    setAppliesTo(saved.appliesTo);
    setVendors(initialVendors);
    setCollections(initialResources.collections);
    setProducts(initialResources.products);
    setShowOnStorefront(saved.showOnStorefront);
    setMessage(saved.message);
    setTitle(saved.title);
    setError(undefined);
  };

  async function pick(kind) {
    const current = kind === "collection" ? collections : products;
    const selection = await resourcePicker({
      type: kind,
      action: "select",
      multiple: true,
      selectionIds: current.map(({id}) => ({id})),
      ...(kind === "product" ? {filter: {variants: false}} : {}),
    });
    if (!selection) return;
    const picked = selection.map(({id, title}) => ({id, title}));
    (kind === "collection" ? setCollections : setProducts)(picked);
  }

  async function save() {
    const vendorList = vendors
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean);
    const config = {
      type,
      percentage: type === "percentage" ? Number(percentage) : 0,
      amounts: type === "fixed" ? compact(amounts) : {},
      appliesTo,
      vendors: appliesTo === "vendors" ? vendorList : [],
      collectionIds: appliesTo === "collections" ? collections.map((c) => c.id) : [],
      productIds: appliesTo === "products" ? products.map((p) => p.id) : [],
      minSubtotal: compact(minSubtotal),
      showOnStorefront,
      message: message.trim(),
      title: title.trim(),
    };

    const fail = (key) => {
      setError(t(key));
      throw new Error(key);
    };
    if (type === "fixed" && Object.keys(config.amounts).length === 0) fail("errors.noAmount");
    if (type === "percentage" && !(config.percentage > 0 && config.percentage <= 100)) fail("errors.badPercentage");
    if (appliesTo === "vendors" && !config.vendors.length) fail("errors.noVendors");
    if (appliesTo === "collections" && !config.collectionIds.length) fail("errors.noCollections");
    if (appliesTo === "products" && !config.productIds.length) fail("errors.noProducts");

    for (const [key, value] of [
      [CONFIG_KEY, config],
      [VARIABLES_KEY, {collectionIds: config.collectionIds}],
    ]) {
      const result = await applyMetafieldChange({
        type: "updateMetafield",
        namespace: CONFIG_NAMESPACE,
        key,
        value: JSON.stringify(value),
        valueType: "json",
      });
      if (result?.type === "error") {
        setError(result.message || t("errors.save"));
        throw new Error(result.message);
      }
    }
    setError(undefined);
    setInitialResources({collections, products});

    // Storefront sync must never block saving the discount itself.
    if (discountId) {
      try {
        const r = await syncDiscount(gql, discountId, parseConfig(JSON.stringify(config)), saved);
        setSyncNote(
          config.showOnStorefront && r.segments
            ? t("storefront.segmentsNotShown")
            : r.personal && !r.singleUse
              ? t("storefront.personalReusable")
              : undefined,
        );
      } catch (e) {
        setSyncNote(t("storefront.syncError", {message: e.message}));
      }
    }
  }

  if (loading) return <s-text>{t("loading")}</s-text>;

  const idList = (items) => items.map(({id}) => id).join(",");

  return (
    <s-function-settings
      onSubmit={(event) => event.waitUntil?.(save())}
      onReset={resetForm}
    >
      <s-heading>{t("title")}</s-heading>
      <s-section>
        <s-stack gap="base">
          {error ? <s-banner tone="critical">{error}</s-banner> : null}

          {/* Hidden fields so the admin detects picker changes as unsaved edits. */}
          <s-box display="none">
            <s-text-field label="" name="collectionIds" value={idList(collections)} defaultValue={idList(initialResources.collections)} />
            <s-text-field label="" name="productIds" value={idList(products)} defaultValue={idList(initialResources.products)} />
          </s-box>

          {/* ---------- Discount value ---------- */}
          <s-select
            label={t("type.label")}
            name="type"
            value={type}
            onChange={(e) => setType(e.currentTarget.value)}
          >
            <s-option value="fixed">{t("type.fixed")}</s-option>
            <s-option value="percentage">{t("type.percentage")}</s-option>
          </s-select>

          {type === "percentage" ? (
            <s-number-field
              label={t("type.percentageLabel")}
              name="percentage"
              value={toStr(percentage)}
              defaultValue={toStr(saved.percentage || "")}
              min={0}
              max={100}
              suffix="%"
              onInput={(e) => setPercentage(e.currentTarget.value)}
            />
          ) : null}

          <s-text type="strong">
            {type === "fixed" ? t("perCurrency") : t("perCurrencyMin")}
          </s-text>
          {CURRENCIES.map((cur) => (
            <s-stack key={cur} direction="inline" gap="base" alignItems="end">
              {type === "fixed" ? (
                <s-box inlineSize="45%">
                  <s-number-field
                    label={t("amount", {currency: cur})}
                    name={`amount_${cur}`}
                    value={toStr(amounts[cur])}
                    defaultValue={toStr(saved.amounts[cur])}
                    min={0}
                    suffix={cur}
                    onInput={(e) => setAmounts((p) => ({...p, [cur]: e.currentTarget.value}))}
                  />
                </s-box>
              ) : null}
              <s-box inlineSize="45%">
                <s-number-field
                  label={t("minSubtotal", {currency: cur})}
                  name={`min_${cur}`}
                  value={toStr(minSubtotal[cur])}
                  defaultValue={toStr(saved.minSubtotal[cur])}
                  min={0}
                  suffix={cur}
                  onInput={(e) => setMinSubtotal((p) => ({...p, [cur]: e.currentTarget.value}))}
                />
              </s-box>
            </s-stack>
          ))}
          <s-text tone="subdued">
            {type === "fixed" ? t("currencyHelp") : t("currencyHelpPercentage")}
          </s-text>

          <s-divider />

          {/* ---------- Applies to ---------- */}
          <s-select
            label={t("appliesTo.label")}
            name="appliesTo"
            value={appliesTo}
            onChange={(e) => setAppliesTo(e.currentTarget.value)}
          >
            <s-option value="all">{t("appliesTo.all")}</s-option>
            <s-option value="vendors">{t("appliesTo.vendors")}</s-option>
            <s-option value="collections">{t("appliesTo.collections")}</s-option>
            <s-option value="products">{t("appliesTo.products")}</s-option>
          </s-select>

          {appliesTo === "vendors" ? (
            <s-text-field
              label={t("vendors.label")}
              details={t("vendors.help")}
              name="vendors"
              value={vendors}
              defaultValue={initialVendors}
              onInput={(e) => setVendors(e.currentTarget.value)}
            />
          ) : null}

          {appliesTo === "collections" ? (
            <ResourceList
              items={collections}
              buttonLabel={t("appliesTo.pickCollections")}
              onPick={() => pick("collection")}
              onRemove={(id) => setCollections((p) => p.filter((c) => c.id !== id))}
              hrefFor={(id) => `shopify://admin/collections/${id.split("/").pop()}`}
            />
          ) : null}

          {appliesTo === "products" ? (
            <ResourceList
              items={products}
              buttonLabel={t("appliesTo.pickProducts")}
              onPick={() => pick("product")}
              onRemove={(id) => setProducts((p) => p.filter((c) => c.id !== id))}
              hrefFor={(id) => `shopify://admin/products/${id.split("/").pop()}`}
            />
          ) : null}

          <s-divider />

          {/* ---------- Storefront ---------- */}
          <s-checkbox
            name="showOnStorefront"
            label={t("storefront.show")}
            details={t("storefront.showHelp")}
            checked={showOnStorefront}
            defaultChecked={saved.showOnStorefront}
            onChange={(e) => setShowOnStorefront(e.currentTarget.checked)}
          />
          {showOnStorefront ? (
            <s-text-field
              name="title"
              label={t("storefront.title")}
              details={t("storefront.titleHelp")}
              value={title}
              defaultValue={saved.title}
              onInput={(e) => setTitle(e.currentTarget.value)}
            />
          ) : null}
          {showOnStorefront ? (
            <s-text-field
              name="message"
              label={t("storefront.message")}
              details={t("storefront.messageHelp")}
              value={message}
              defaultValue={saved.message}
              onInput={(e) => setMessage(e.currentTarget.value)}
            />
          ) : null}
          {showOnStorefront && !discountId ? (
            <s-text tone="subdued">{t("storefront.newDiscount")}</s-text>
          ) : null}
          {syncNote ? <s-banner tone="warning">{syncNote}</s-banner> : null}
        </s-stack>
      </s-section>
    </s-function-settings>
  );
}

function ResourceList({items, buttonLabel, onPick, onRemove, hrefFor}) {
  return (
    <s-stack gap="small">
      <s-box inlineSize="220px">
        <s-button onClick={onPick}>{buttonLabel}</s-button>
      </s-box>
      {items.map((item) => (
        <s-stack
          key={item.id}
          direction="inline"
          alignItems="center"
          justifyContent="space-between"
        >
          <s-link href={hrefFor(item.id)} target="_blank">
            {item.title}
          </s-link>
          <s-button variant="tertiary" onClick={() => onRemove(item.id)}>
            <s-icon type="x-circle" />
          </s-button>
        </s-stack>
      ))}
    </s-stack>
  );
}

async function titlesFor(ids) {
  if (!ids?.length) return [];
  const data = await gql(
    `#graphql
    query Titles($ids: [ID!]!) {
      nodes(ids: $ids) {
        ... on Collection { id title }
        ... on Product { id title }
      }
    }`,
    {ids},
  );
  return (data.nodes || []).filter(Boolean).map(({id, title}) => ({id, title}));
}

// Drop empty / zero / invalid entries so the Function skips that currency.
function compact(obj) {
  const out = {};
  for (const cur of CURRENCIES) {
    const n = Number(obj[cur]);
    if (obj[cur] !== "" && obj[cur] != null && Number.isFinite(n) && n > 0) {
      out[cur] = n;
    }
  }
  return out;
}

function toStr(v) {
  return v == null ? "" : String(v);
}
