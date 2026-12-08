import '@shopify/ui-extensions/preact';
import {render} from 'preact';
import {useState} from 'preact/hooks';
import {
  useApi,
  useAppMetafields,
  useCartLines,
  useCurrency,
  useDiscountCodes,
  useSettings,
} from '@shopify/ui-extensions/checkout/preact';
import {selectCheckoutOffers} from './offers.js';

export default async () => {
  render(<CheckoutOffers />, document.body);
};

const DEFAULTS = {
  heading: 'Discounts & Offers',
  default_title: 'Exclusive Offer',
  amount_label: '[amount] OFF',
  offer_text: 'Get [amount] off on your purchase with this exclusive offer!',
  min_text: 'Valid on order above: [min]',
  personal_label: 'Just for you',
  view_label: 'View coupons ([count])',
  copy_label: 'Copy',
  copied_label: 'Copied!',
  applied_label: 'Applied',
  close_label: 'Close',
  paste_hint: 'Copy a code and paste it in the discount code field.',
  max_offers: 10,
};

function CheckoutOffers() {
  const {i18n} = useApi();
  const raw = useSettings();
  const s = {...DEFAULTS};
  for (const k of Object.keys(DEFAULTS)) {
    if (raw[k] !== undefined && raw[k] !== null && raw[k] !== '') s[k] = raw[k];
  }

  const currency = useCurrency().isoCode;
  const lines = useCartLines();
  const appliedCodes = useDiscountCodes().map((d) => d.code.toUpperCase());
  const entries = useAppMetafields({namespace: '$app', key: 'checkout_offers'});

  const [copied, setCopied] = useState('');

  const money = (n) => i18n.formatCurrency(Number(n), {currency});
  const fill = (tpl, vars) =>
    Object.entries(vars).reduce((t, [k, v]) => t.split(`[${k}]`).join(v), String(tpl || ''));

  // Only offers valid for this customer and cart (same rules as the discount Function).
  const offers = selectCheckoutOffers({entries, lines, currency, appliedCodes});
  const shown = offers.slice(0, Math.max(1, Number(s.max_offers) || 10));
  if (!shown.length) return null;

  const modalId = 'coupon-offers-modal';

  return (
    <s-stack gap="small-200">
      <s-button variant="secondary" commandFor={modalId} command="--show">
        {fill(s.view_label, {count: String(shown.length)})}
      </s-button>

      <s-modal id={modalId} heading={s.heading} size="base">
        <s-stack gap="base">
          {shown.map((o, i) => {
            const amountText = o.pct > 0 ? `${o.pct}%` : money(o.amount);
            const minText = o.rawMin > 0 ? fill(s.min_text, {min: money(o.rawMin)}) : '';
            const clipId = `coupon-code-${i}`;
            return (
              <s-box key={o.code} border="base" borderRadius="base" padding="base">
                <s-grid gridTemplateColumns="1fr auto" alignItems="center" gap="base">
                  <s-stack gap="small-300">
                    <s-text type="strong">{o.title || s.default_title || o.code}</s-text>
                    <s-text>{fill(o.message || s.offer_text, {amount: amountText})}</s-text>
                    {minText ? <s-text type="small" color="subdued">{minText}</s-text> : null}
                  </s-stack>
                  {o.applied ? (
                    <s-badge>{s.applied_label}</s-badge>
                  ) : (
                    <s-stack>
                      <s-clipboard-item id={clipId} text={o.code} />
                      <s-button
                        variant="secondary"
                        commandFor={clipId}
                        command="--copy"
                        onClick={() => setCopied(o.code)}
                      >
                        {copied === o.code ? s.copied_label : s.copy_label}
                      </s-button>
                    </s-stack>
                  )}
                </s-grid>
              </s-box>
            );
          })}
        </s-stack>
      </s-modal>
    </s-stack>
  );
}
