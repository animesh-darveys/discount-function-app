import {useState, useEffect} from 'preact/hooks';
import {makeGql} from '../../../../shared/models/storefrontOffers.js';
import {
  loadSettings,
  saveSettings,
  findCandidates,
  issueCashback,
  DEFAULT_SETTINGS,
} from '../../../../shared/models/cashback.js';

const gql = makeGql((query, variables) =>
  fetch('shopify:admin/api/2026-07/graphql.json', {
    method: 'POST',
    body: JSON.stringify({query, variables}),
  }).then((r) => r.json()),
);

const fmt = (amount, currency) => {
  try {
    return new Intl.NumberFormat('en', {style: 'currency', currency}).format(Number(amount));
  } catch {
    return `${amount} ${currency}`;
  }
};

export default function CashbackPage() {
  const [settings, setSettings] = useState(DEFAULT_SETTINGS);
  const [savingSettings, setSavingSettings] = useState(false);
  const [candidates, setCandidates] = useState(/** @type {any[] | null} */ (null));
  const [pending, setPending] = useState(/** @type {any} */ (null));
  const [loading, setLoading] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const [progress, setProgress] = useState('');
  const [results, setResults] = useState(/** @type {any[]} */ ([]));
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    loadSettings(gql)
      .then(setSettings)
      .catch((e) => setError(String(e.message || e)));
  }, []);

  const set = (key) => (e) => {
    const v = e.currentTarget.type === 'checkbox' ? e.currentTarget.checked : e.currentTarget.value;
    setSettings((s) => ({...s, [key]: v}));
  };

  async function onSaveSettings() {
    setSavingSettings(true);
    setError('');
    try {
      const clean = {
        ...settings,
        percent: Number(settings.percent),
        waitDays: Number(settings.waitDays),
        validityDays: Number(settings.validityDays),
        lookbackDays: Number(settings.lookbackDays),
      };
      if (!(clean.percent > 0 && clean.percent <= 100)) throw new Error('Cashback % must be between 0 and 100.');
      if (!(clean.waitDays >= 0)) throw new Error('Return window days must be 0 or more.');
      await saveSettings(gql, clean);
      setSettings(clean);
      setNotice('Settings saved.');
    } catch (e) {
      setError(String(e.message || e));
    }
    setSavingSettings(false);
  }

  async function onFind() {
    setLoading(true);
    setError('');
    setNotice('');
    setResults([]);
    try {
      const r = await findCandidates(gql, settings);
      setCandidates(r.candidates);
      setPending(r.pending);
    } catch (e) {
      setError(String(e.message || e));
    }
    setLoading(false);
  }

  async function onIssue() {
    const ready = (candidates || []).filter((c) => c.ok);
    setIssuing(true);
    setError('');
    const out = [];
    for (let i = 0; i < ready.length; i++) {
      const c = ready[i];
      setProgress(`Creating ${i + 1} of ${ready.length}: ${c.orderName}…`);
      try {
        const r = await issueCashback(gql, c, settings);
        out.push({...c, issued: true, warning: r.storefrontWarning});
      } catch (e) {
        out.push({...c, issued: false, error: String(e.message || e)});
      }
      setResults([...out]);
    }
    setProgress('');
    setIssuing(false);
    const done = out.filter((r) => r.issued).length;
    setNotice(`Created ${done} cashback code${done === 1 ? '' : 's'}${done < out.length ? `, ${out.length - done} failed` : ''}.`);
    setCandidates(null);
  }

  const ready = (candidates || []).filter((c) => c.ok);
  const skipped = (candidates || []).filter((c) => !c.ok);

  return (
    <s-page heading="Cashback">
      <s-button
        slot="primary-action"
        variant="primary"
        onClick={onIssue}
        loading={issuing}
        disabled={!ready.length || issuing}
      >
        {ready.length ? `Issue cashback (${ready.length})` : 'Issue cashback'}
      </s-button>
      <s-button slot="secondary-actions" onClick={onFind} loading={loading}>
        Find eligible orders
      </s-button>

      <s-section>
        <s-stack gap="base">
          <s-paragraph>
            Orders whose <s-text type="strong">{settings.statusField}</s-text> is "{settings.deliveredValue}"
            and whose <s-text type="strong">{settings.deliveredAtField}</s-text> is more than{' '}
            {settings.waitDays} days ago (return window closed) get cashback, unless a return was
            requested or the order was cancelled or refunded. Click{' '}
            <s-text type="strong">Find eligible orders</s-text>, review, then{' '}
            <s-text type="strong">Issue cashback</s-text>. Each order gets a single-use code for{' '}
            {settings.percent}% of its subtotal, in the order's currency, usable only by that
            customer. The order is then tagged <s-text type="strong">cashback-issued</s-text> so it
            is never paid twice.
          </s-paragraph>
          {progress ? <s-text tone="subdued">{progress}</s-text> : null}
          {error ? <s-banner tone="critical">{error}</s-banner> : null}
          {notice ? <s-banner tone="success">{notice}</s-banner> : null}
          {pending ? (
            <s-text tone="subdued">
              Also checked: {pending.notDelivered} recent orders not marked delivered yet,{' '}
              {pending.windowOpen} delivered but still inside the {settings.waitDays}-day return window.
            </s-text>
          ) : null}
        </s-stack>
      </s-section>

      {candidates ? (
        <s-section heading={`Ready (${ready.length})`}>
          {ready.length === 0 ? (
            <s-paragraph>No orders are ready for cashback right now.</s-paragraph>
          ) : (
            <s-table>
              <s-table-header-row>
                <s-table-header>Order</s-table-header>
                <s-table-header>Subtotal</s-table-header>
                <s-table-header>Cashback</s-table-header>
                <s-table-header>Code</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {ready.map((c) => (
                  <s-table-row key={c.orderId}>
                    <s-table-cell>{c.orderName}{c.test ? ' (test)' : ''}</s-table-cell>
                    <s-table-cell>{fmt(c.subtotal, c.currency)}</s-table-cell>
                    <s-table-cell>{fmt(c.amount, c.currency)}</s-table-cell>
                    <s-table-cell>{c.code}</s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          )}
        </s-section>
      ) : null}

      {candidates && skipped.length ? (
        <s-section heading={`Skipped (${skipped.length})`}>
          <s-table>
            <s-table-header-row>
              <s-table-header>Order</s-table-header>
              <s-table-header>Reason</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {skipped.map((c) => (
                <s-table-row key={c.orderId}>
                  <s-table-cell>{c.orderName}</s-table-cell>
                  <s-table-cell>{c.reason}</s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        </s-section>
      ) : null}

      {results.length ? (
        <s-section heading="Results">
          <s-table>
            <s-table-header-row>
              <s-table-header>Order</s-table-header>
              <s-table-header>Code</s-table-header>
              <s-table-header>Status</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {results.map((r) => (
                <s-table-row key={r.orderId}>
                  <s-table-cell>{r.orderName}</s-table-cell>
                  <s-table-cell>{r.code}</s-table-cell>
                  <s-table-cell>
                    {r.issued
                      ? `Created: ${fmt(r.amount, r.currency)}${r.warning ? ` (storefront card not updated: ${r.warning})` : ''}`
                      : `Failed: ${r.error}`}
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        </s-section>
      ) : null}

      <s-section heading="Settings">
        <s-stack gap="base">
          <s-stack direction="inline" gap="base">
            <s-number-field label="Cashback %" value={String(settings.percent)} min={0} max={100} suffix="%" onInput={set('percent')} />
            <s-number-field label="Return window (days after delivery)" value={String(settings.waitDays)} min={0} onInput={set('waitDays')} />
            <s-number-field label="Code valid for (days, 0 = no expiry)" value={String(settings.validityDays)} min={0} onInput={set('validityDays')} />
          </s-stack>
          <s-stack direction="inline" gap="base">
            <s-text-field label="Order status metafield" details="namespace.key, e.g. custom.order_status" value={settings.statusField} onInput={set('statusField')} />
            <s-text-field label="Delivered value" value={settings.deliveredValue} onInput={set('deliveredValue')} />
            <s-text-field label="Delivered date metafield" details="namespace.key, e.g. custom.order_delivered_at" value={settings.deliveredAtField} onInput={set('deliveredAtField')} />
          </s-stack>
          <s-number-field label="Look back (days)" details="Orders created in this period are checked (max 60 without extra access)" value={String(settings.lookbackDays)} min={1} max={60} onInput={set('lookbackDays')} />
          <s-text-field label="Code prefix" details="Code = prefix + order number, e.g. CB-1001" value={settings.codePrefix} onInput={set('codePrefix')} />
          <s-checkbox label="Allow cashback codes to combine with other discounts (the other discount must also allow combining)" checked={settings.combineWithOtherDiscounts !== false} onChange={set('combineWithOtherDiscounts')} />
          <s-checkbox label="Show cashback codes on the storefront (as a 'Just for you' card for that customer)" checked={settings.showOnStorefront} onChange={set('showOnStorefront')} />
          <s-text-field label="Storefront title" value={settings.title} onInput={set('title')} />
          <s-text-field label="Storefront message" details="[amount] is replaced with the cashback amount" value={settings.message} onInput={set('message')} />
          <s-button onClick={onSaveSettings} loading={savingSettings}>Save settings</s-button>
        </s-stack>
      </s-section>
    </s-page>
  );
}
