# Integrations playbooks

Pick 1–3 files whose situation matches the task. File paths in this table are relative to this folder; paths inside playbooks are relative to `Playbooks/`.

| Situation | File |
|---|---|
| Add Apple Pay / Google Pay buttons through the gateway: domain verification, certificates, live-only testing | `apple-google-pay.md` |
| Create Aramex or DHL shipments and labels, track them within tight API quotas | `aramex-dhl.md` |
| Import bank statements (MT940, CAMT.053, bank Excel/CSV) correctly before reconciliation | `bank-statement-formats.md` |
| Create Bosta shipments, track states by webhook, reconcile COD collections | `bosta-shipping.md` |
| Generate payroll, supplier or payout files for the bank (pain.001 or bank template), approve them, and track rejections | `corporate-bank-payment-files.md` |
| Talabat (and similar) orders should drop into our restaurant POS and kitchen, with menu, availability and weekly statement synced | `delivery-aggregators-talabat.md` |
| Cloud POS must print to thermal printers in the branch and open the cash drawer, without duplicates or lost tickets | `escpos-receipt-printers.md` |
| Leads from Facebook/Instagram lead forms should arrive in our CRM instantly, without duplicates or losses | `facebook-lead-ads.md` |
| Send purchases and refunds to GA4 from the backend (Measurement Protocol) with the visitor's session | `ga4-server-events.md` |
| Integrate with the client's local or home-grown ERP that has no proper API, without duplicates or direct table writes | `generic-erp-adapter.md` |
| Read prices/stock/leads from a Google Sheet or export to one, safely and within quotas | `google-sheets-sync.md` |
| Read/send Gmail, watch Drive, sync a Google Workspace directory; push renewal, cursors, OAuth verification | `google-workspace-apis.md` |
| Integrate Kashier, PayTabs or Tap gateways: their callback signatures, order ids and inquiry | `kashier-paytabs-tap.md` |
| Sell the same catalogue on Amazon, noon and Jumia: one stock truth, order import, shipment confirmation, settlement | `marketplace-channels-amazon-noon-jumia.md` |
| Send purchases and leads to Meta from the server (Conversions API) next to the pixel, deduplicated and consent-gated | `meta-conversions-api.md` |
| Push orders/invoices and pull products from Odoo ERP; JSON-2 API, key expiry, unsigned automation webhooks | `odoo-erp-sync.md` |
| Integrate Paymob: Intention API, HMAC callback check, inquiry for lost callbacks, refunds, regions | `paymob-specifics.md` |
| Each client connects its own provider account (API keys, OAuth tokens, webhook secrets): where to store them, refresh, disconnect | `per-tenant-connections-credentials.md` |
| Providers throttle us (429, daily quotas, app-wide limits): share the limit across servers and tenants and keep OTPs flowing | `provider-quotas.md` |
| Keep sandbox and live provider accounts apart, give tenants a test mode, and go live safely | `provider-sandbox-testing.md` |
| Move from one provider to another (gateway, SMS, courier) gradually, keeping refunds and old records working | `provider-switching.md` |
| Supermarket/butcher POS with scales: weighed-item labels, live weight reading, GS1 batch/expiry barcodes, carton barcodes | `scales-barcode-scanners.md` |
| Exchange files with a bank or partner over SFTP: poll, detect complete files, process once, archive, send files back | `sftp-file-drops.md` |
| Sync products, stock and orders with a Shopify store; webhooks verified and deduped, throttling, API versions | `shopify-sync.md` |
| Post orders/alerts/approvals to a team's Slack or Teams channel; pacing, interactive approvals, Teams connector retirement | `slack-teams-notifications.md` |
| Wire an Egyptian SMS provider: 200-with-error replies, Arabic encoding, delivery reports, balance | `sms-providers-egypt.md` |
| Take payments with Stripe: webhook signature, idempotency keys, rate limits, event ordering, reconciliation | `stripe.md` |
| Send updates to customers or staff via a Telegram bot; secret-token webhook, /start linking, flood limits, blocked chats | `telegram-bots.md` |
| Send purchases to TikTok Ads from the server (Events API) next to the TikTok pixel, deduplicated | `tiktok-ads-events.md` |
| Each booking (consultation, class, interview) needs its own Zoom/Meet/Teams link that survives reschedules | `video-meeting-links.md` |
| Sync a WooCommerce/WordPress store: signed webhooks that silently get disabled, pagination, incremental pulls | `woocommerce-sync.md` |
| Let clients connect the app to Zapier or Make: REST-hook subscriptions, idempotent actions, gone hooks | `zapier-make-webhooks.md` |
| Connect ZKTeco or other fingerprint/face attendance devices to our HR system (push or pull), safely and without lost punches | `zkteco-attendance-devices.md` |
