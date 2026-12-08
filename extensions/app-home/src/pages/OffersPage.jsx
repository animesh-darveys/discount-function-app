import {useState, useEffect} from 'preact/hooks';
import {
  listStorefrontOffers,
  rebuildStorefrontOffers,
  trackUsedCodes,
  isIndexKey,
  makeGql,
} from '../../../../shared/models/storefrontOffers.js';

const gql = makeGql((query, variables) =>
  fetch('shopify:admin/api/2026-07/graphql.json', {
    method: 'POST',
    body: JSON.stringify({query, variables}),
  }).then((r) => r.json()),
);

export default function OffersPage() {
  const [groups, setGroups] = useState(/** @type {any[]} */ ([]));
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [progress, setProgress] = useState('');
  const [result, setResult] = useState(/** @type {any} */ (null));
  const [error, setError] = useState('');

  async function load() {
    setLoading(true);
    try {
      const list = (await listStorefrontOffers(gql)).filter((g) => !isIndexKey(g.key));
      const rank = (g) => (g.key === 'all' ? 0 : g.key.startsWith('cust-') ? 2 : 1);
      list.sort((a, b) => rank(a) - rank(b) || (a.value.brand || '').localeCompare(b.value.brand || ''));
      setGroups(list);
    } catch (e) {
      setError(String(e.message || e));
    }
    setLoading(false);
  }

  useEffect(() => {
    load();
  }, []);

  async function sync() {
    setSyncing(true);
    setError('');
    setResult(null);
    try {
      const r = await rebuildStorefrontOffers(gql, ({scanned, listed}) =>
        setProgress(`Scanned ${scanned} discounts, ${listed} shown on storefront…`),
      );
      setProgress('Checking recent orders for used one-time codes…');
      const u = await trackUsedCodes(gql);
      setResult({...r, usedCustomers: u.customersUpdated});
      await load();
    } catch (e) {
      setError(String(e.message || e));
    }
    setProgress('');
    setSyncing(false);
  }

  const total = groups.reduce((n, g) => n + (g.value.offers?.length || 0), 0);

  return (
    <s-page heading="Storefront offers">
      <s-button slot="primary-action" variant="primary" onClick={sync} loading={syncing}>
        Sync now
      </s-button>

      <s-section>
        <s-stack gap="base">
          <s-paragraph>
            Code discounts with <s-text type="strong">Show on storefront</s-text> turned on
            appear in the <s-text type="strong">Coupon offers</s-text> block on product pages.
            Saving a discount updates its offer automatically. Use{' '}
            <s-text type="strong">Sync now</s-text> to rebuild the full list, for example after
            deleting discounts or creating them with a script.
          </s-paragraph>
          <s-paragraph>
            Discounts limited to <s-text type="strong">specific customers</s-text> are shown only to
            those customers when they are logged in. Discounts limited to customer
            segments are never shown on the storefront.
          </s-paragraph>
          {progress ? <s-text tone="subdued">{progress}</s-text> : null}
          {error ? <s-banner tone="critical">{error}</s-banner> : null}
          {result ? (
            <s-banner tone="success">
              Synced: {result.listed} offers ({result.personal} customer-specific) in {result.groups} lists
              (scanned {result.scanned} discounts, {result.updated} updated, {result.removed} removed;
              used one-time codes updated for {result.usedCustomers} customers).
            </s-banner>
          ) : null}
        </s-stack>
      </s-section>

      <s-section heading={`Currently shown (${total})`}>
        {loading ? (
          <s-spinner />
        ) : groups.length === 0 ? (
          <s-paragraph>No offers are shown on the storefront yet.</s-paragraph>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header>Applies to</s-table-header>
              <s-table-header>Codes</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {groups.map((g) => (
                <s-table-row key={g.key}>
                  <s-table-cell>{g.value.brand || g.key}</s-table-cell>
                  <s-table-cell>
                    {(g.value.offers || []).map((o) => o.code).join(', ')}
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>
    </s-page>
  );
}
