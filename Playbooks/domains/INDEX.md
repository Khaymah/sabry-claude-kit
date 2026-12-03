# Business-domain playbooks

Pick 1–3 files whose situation matches the task. Paths in this table are relative to this folder; paths inside playbooks are relative to `Playbooks/`. These build on `backend/` (money, concurrency, multi-tenancy, idempotency) and link to it instead of repeating it.

## Billing

| Situation | File |
|---|---|
| Plans, monthly or yearly renewals, cancel at period end, a billing job that must never bill a period twice | `billing/subscriptions.md` |
| Customer upgrades or downgrades mid-period and we must charge or credit the difference | `billing/proration.md` |
| Discount or promo codes with limits, per-tenant codes, one code per invoice | `billing/coupons.md` |
| Split one invoice into parts or installments and void the original | `billing/invoice-splits.md` |
| Full, partial or parallel refunds that must never exceed what was paid | `billing/refunds.md` |
| A renewal payment failed: retries, grace period, suspend, reactivate | `billing/dunning.md` |
| Adding 14% VAT, inclusive prices, issued invoices that need correcting, Egyptian e-invoice | `billing/vat-egypt.md` |
| Customer has credit on account (downgrade, overpayment, goodwill) that must be used on the next invoice once, or refunded | `billing/customer-credit-balance.md` |
| MRR/ARR, new, expansion, contraction and churned MRR, churn and retention rates that add up month to month | `billing/mrr-revenue-reports.md` |
| Bill some customers in USD/SAR and others in EGP: price per currency, locked subscription currency, EGP amounts on foreign invoices | `billing/multi-currency-billing.md` |
| Remind customers to pay issued invoices before and after the due date, stop when paid, one message per customer per day | `billing/payment-reminders.md` |
| Customers buy credits upfront and usage draws them down: expiry, running out, auto top-up, refunds of unused credits | `billing/prepaid-credits.md` |
| Raise a plan's price for existing subscribers with notice, keep some customers on the old price, never charge before the notice ends | `billing/price-changes-grandfathering.md` |
| Invoice an accepted quote in parts (deposit, milestones, final), proformas, change orders, never billing more than the quote | `billing/quote-to-invoice.md` |
| Decide whether prices include VAT or add it on top, extract it per line, and what happens to prices when the VAT rate changes | `billing/tax-inclusive-exclusive-pricing.md` |
| Turn a month of metered usage into invoice lines: included units, tiers, sub-piaster prices, minimums, corrections after issue | `billing/usage-invoices.md` |

## Inventory

| Situation | File |
|---|---|
| Quantity per branch, stock going negative, overselling, "الكمية مش مظبوطة" | `inventory/stock-ledger.md` |
| Moving stock between branches, goods on the road, partial receive, cancel a transfer | `inventory/transfers.md` |
| Holding stock for a cart or pending payment, hold expiry, last unit sold twice | `inventory/reservations.md` |
| Physical count (جرد), variance report, counting while selling | `inventory/stock-counts.md` |
| Lots, expiry dates, FEFO, expired goods, recall | `inventory/batches-expiry.md` |
| Purchase orders, receiving deliveries in parts, over/short delivery, returning goods to the supplier | `inventory/purchase-orders-receiving.md` |
| Bundles and kits, bills of materials, production orders, scrap and yield, unbuild | `inventory/assembly-bom.md` |
| Cost of goods sold, average cost or FIFO, stock value that must match the books, supplier price corrections | `inventory/inventory-valuation.md` |
| Several warehouses: which one ships the order, split shipments, availability across warehouses | `inventory/multi-warehouse-allocation.md` |
| What to buy this week: reorder points, safety stock, lead times, suggested purchase orders | `inventory/reorder-points.md` |
| Tracking units by serial or IMEI, warranty from the delivery date, claims and replacements | `inventory/serial-numbers-warranty.md` |
| Scanning barcodes at the till, receiving or counts: carton codes, scale (weight) barcodes, unknown codes, printing labels for a delivery or after a price change | `inventory/barcode-labels.md` |
| Stock per shelf or bin in a warehouse: putaway, moving between bins, quarantine area, keeping bins equal to branch stock | `inventory/bin-locations.md` |
| Refilling stores from a central warehouse: nightly suggestions, in-transit netting, full cartons, fair share when the warehouse is short | `inventory/branch-replenishment.md` |
| Supplier's goods held on consignment and paid when sold, monthly consignor statements, our goods placed at a dealer | `inventory/consignment-stock.md` |
| Finding dead and slow-moving stock, aging what is on the shelf, value tied up, obsolescence provision | `inventory/dead-stock-aging.md` |
| Forecasting daily demand per item and branch: bulk-order outliers, Ramadan and Eid factors, slow movers, overrides, measuring accuracy | `inventory/demand-forecast-simple.md` |
| Selling items the supplier ships directly to the customer: stale stock feeds, supplier rejection, tracking, cost of sales without stock | `inventory/dropshipping.md` |
| Imported goods on the sea or at the port: shipment lines against POs, partial container arrival, shortages, receiving at the booked cost | `inventory/landed-stock-in-transit.md` |
| Whether to allow selling below zero, per branch with a floor, and fixing cost when the receipt finally arrives | `inventory/negative-stock-policy.md` |
| Carton and piece stocked separately: breaking cartons, repacking a sack into bags, cost carried over, automatic break at the till | `inventory/pack-unit-conversions.md` |
| Inspecting goods before they become sellable: accept and reject quantities, shelf-life minimum, rejections back to the supplier | `inventory/receiving-quality-inspection.md` |
| Writing off damaged, expired, stolen or obsolete stock with approval, holding it from sale, and the accounting entry | `inventory/scrap-write-offs.md` |
| Manual stock adjustments outside a count: reason codes, who may adjust up to what value, approval above limits, stopping split adjustments | `inventory/stock-adjustment-approvals.md` |
| Stock card for an item: opening balance, every movement with its document, running balance and value for a date range | `inventory/stock-card-reports.md` |
| Supplier price lists with dates and quantity breaks, importing the supplier's Excel, the price a PO takes, comparing suppliers | `inventory/supplier-price-lists.md` |
| Returning stocked goods to a supplier: approval and hold, dispatch, waiting for the credit note or replacement, supplier refuses | `inventory/supplier-returns.md` |

## Booking

| Situation | File |
|---|---|
| Show free times, working hours, breaks, holidays, staff or room schedules | `booking/availability.md` |
| Two people booked the same slot, overbooking, hold the slot while paying | `booking/double-booking.md` |
| Customer cancels, moves, no-shows, or has a deposit and refund | `booking/cancellations.md` |
| Weekly or repeating appointments or classes, edit one vs all following | `booking/recurring.md` |
| "Any available staff", skills per staff, staff-specific price or duration, staff plus room, staff absent | `booking/staff-resources-skills.md` |
| Waitlist for a fully booked time, offer the freed slot to the next person, offer expiry | `booking/waitlists.md` |
| Reminders before appointments, confirm by link or WhatsApp reply, auto-release unconfirmed, quiet hours | `booking/reminders-confirmations.md` |
| Event tickets, seat maps, holding seats while paying, QR check-in, ticket used twice, event cancelled | `booking/events-ticketing-seats.md` |
| Renting cars or equipment by day or hour, any unit of a model, late returns, deposits, damage and mileage | `booking/rentals-equipment-vehicles.md` |
| Bookings in staff Google or Outlook calendars, busy times block slots, duplicated events, disconnected calendar | `booking/calendar-sync.md` |
| Cleaning or setup time between bookings, minimum notice, how far ahead people can book, same-day cut-off, bookings that open at a set time | `booking/buffers-lead-times.md` |
| Take a deposit or prepayment to confirm a booking, card or Fawry, payment after the hold expired, deposit deducted from the bill | `booking/deposits-prepayment.md` |
| Put a booking widget on the client's website, stop fake or bot bookings, framing by other sites, visitor input that could run scripts in the dashboard | `booking/embed-booking-widget.md` |
| One person books for several people or resources at once, all or nothing, a member drops out, one deposit for the group | `booking/group-bookings.md` |
| Close a court, room or device for maintenance, block time that already has bookings, weekly maintenance, partial capacity closures | `booking/maintenance-blocks.md` |
| Several branches: staff rotating between branches, per-branch hours, prices and rules, branch-scoped managers, moving a booking between branches | `booking/multi-location.md` |
| Customers who book and do not come: grace period, keeping the deposit, strikes that require a deposit, wrong no-show marks | `booking/no-show-policies.md` |
| Booking prices that change by hour, day or season, a booking that crosses price bands, the price shown versus the price charged | `booking/peak-pricing.md` |
| Walk-in customers take a number at the door or join by WhatsApp, call next at counters, called customer not there, restaurant parties waiting for tables | `booking/walk-in-queues.md` |

## Commerce

| Situation | File |
|---|---|
| Cart, add to cart, checkout, "price changed since I added it", "double click made two orders" | `commerce/cart-checkout.md` |
| Order statuses, cancel/ship transitions, "order stuck in a wrong status", status from webhook or admin | `commerce/order-state-machine.md` |
| Shipping fees per governorate, courier integration and status webhooks, COD collection | `commerce/shipping.md` |
| Customer returns, partial return, restock or damaged, refund amount, return window | `commerce/returns.md` |
| Loyalty points earn/redeem, expiry, reversal on refund, "points went negative" | `commerce/loyalty-points.md` |
| Sizes and colours per product, SKU per combination, duplicate combinations or SKUs | `commerce/product-variants-skus.md` |
| Automatic offers (category %, buy 2 get 1, sale dates), which offer wins, stacking with coupons | `commerce/promotions-pricing-rules.md` |
| Selling and redeeming gift cards, partial balance, gift card plus card payment, code guessing | `commerce/gift-cards.md` |
| Wishlist, "notify me when back in stock", price-drop alerts without spamming everyone | `commerce/wishlists-back-in-stock.md` |
| Customer or support changes a placed order: add/remove items, charge or refund the difference | `commerce/order-editing.md` |
| Wholesale/trader prices, quantity breaks, buying on credit with a credit limit and due dates | `commerce/b2b-price-lists-credit-terms.md` |
| Selling files or license keys: download after payment, download limits, key given twice, refunds | `commerce/digital-products.md` |
| Reminding customers about carts they left, recovery link, not reminding after they ordered | `commerce/abandoned-cart-recovery.md` |
| Bundles sold at one price: splitting the price across components, VAT when components differ, returning one item of a bundle, mix-and-match boxes, editing bundle contents | `commerce/bundles-kits.md` |
| Store categories, specs/attributes per category, dropdown values instead of free text, required specs before publishing, duplicate colour names | `commerce/catalog-categories-attributes.md` |
| Same stock sold on our site and Noon/Amazon/Jumia/Facebook: pushing quantities, importing channel orders, oversold marketplace orders, sync lag | `commerce/channel-inventory-sync.md` |
| How the order total is built: discounts, governorate shipping, COD fee, VAT inclusive or exclusive, gift card or credit on the same order, one-piastre differences | `commerce/checkout-tax-shipping-totals.md` |
| Confirming cash-on-delivery orders before shipping: WhatsApp buttons, agent calls, auto-confirm, deadline cancel | `commerce/cod-order-confirmation.md` |
| Shopper accounts on the store: phone OTP login, customers separate from staff, address book with default, my orders, blocking COD after refusals, deleting an account with orders | `commerce/customer-accounts.md` |
| Customer tiers that change prices: VIP, members, staff discount with a monthly cap, automatic tiers by spend | `commerce/customer-groups.md` |
| Online customer swaps size, colour or product: reserve the replacement, price difference, ship after the return arrives | `commerce/exchanges.md` |
| Flash sale with a unit cap and countdown: exactly N units at the sale price, max per customer, start/end at the exact minute, traffic spike, bots and fake COD orders | `commerce/flash-sales.md` |
| Buying without an account: guest tracking link, find my order by number and phone, OTP for guest COD, attaching guest orders to an account later safely | `commerce/guest-checkout.md` |
| Several storefronts or currencies under one company: store from the domain, price list per currency, exchange-rate changes, coupons per currency, reports across currencies | `commerce/multi-store-multi-currency.md` |
| Fake or abusive online orders: refusal history, velocity per phone and address, coupon abuse, review before shipping | `commerce/order-fraud-risk.md` |
| Turning orders into tax invoices: when to issue for COD vs prepaid, B2B tax id vs B2C e-receipt, PDF download, changes after issue, returns as credit notes | `commerce/order-invoices.md` |
| Telling customers about their order by WhatsApp, SMS and email: shipped, out for delivery with COD amount, no duplicates | `commerce/order-notifications.md` |
| Pre-orders before launch or backorders after stock runs out: cap on units, expected date, who gets the first units on arrival, delays, COD on pre-orders | `commerce/pre-orders-backorders.md` |
| Google Merchant/Facebook catalog feeds: price mismatch disapprovals, availability, sale dates, variants as items, renamed or discontinued product URLs | `commerce/product-feeds-seo.md` |
| Filter sidebar with counts per value, multi-select brands, size plus in stock, "ticking Red hid other colours", slow filter queries | `commerce/product-search-facets.md` |
| Showing was/now prices, percent badges and 'from' prices that match checkout and a real previous price | `commerce/sale-price-display.md` |
| One order shipped in several parcels: shipped quantities per line, order status from parcels, COD amount split across parcels, refused second parcel, cancelling unshipped items | `commerce/split-shipments-fulfilment.md` |
| Store credit balance: refunds as credit, goodwill and expiring promotional credit, paying part of an order with credit, refunds and COD refusals on credit-paid orders | `commerce/store-credit.md` |
| Boxes or refills shipped every week or month: one order per cycle, skip/pause/swap before cutoff, failed card renewals, COD subscriptions, out-of-stock items, missed cycles | `commerce/subscription-boxes.md` |
| Shops and the online store on one system: shared stock and customers, click and collect, in-store returns of online orders | `commerce/unified-pos-ecommerce.md` |

## Payments (Egypt)

| Situation | File |
|---|---|
| Card payment through Paymob/Kashier/Geidea/Stripe: create the order, verify the callback, "paid but order still pending", missing callbacks | `payments-egypt/gateway-checkout.md` |
| Fawry-style pay-at-outlet code: expiry, customer paid after the code expired, partial or duplicate notification | `payments-egypt/fawry-reference-pay.md` |
| Vodafone Cash wallet, InstaPay or bank transfer with a receipt screenshot, staff confirming manually, duplicate receipts | `payments-egypt/wallets-instapay.md` |
| Refund or void through the payment gateway, partial refund, refund failed or timed out, refund callback | `payments-egypt/gateway-refunds-voids.md` |
| Save a card, one-click pay, auto-charge renewals or installments with a token, expired cards, delete my card | `payments-egypt/saved-cards-tokenization.md` |
| Send a payment link by WhatsApp, invoice links, expiry, a link paid twice, multi-use links | `payments-egypt/payment-links.md` |
| Gateway splits one payment between platform and vendors at source, sub-merchants, refunds on split payments | `payments-egypt/split-payments-gateway.md` |
| Card machine at the cashier: integrated or standalone terminal, POS froze after approval, slip entry, end-of-day batch mismatch, refunds on the terminal | `payments-egypt/card-present-pos-terminals.md` |
| What each payment method costs us, checking the gateway's deducted fees, and whether and how to pass a surcharge to the customer | `payments-egypt/method-fees-surcharges.md` |
| Several gateways at once: which one takes each payment, failover when one is down without double charging, refunds on the original gateway | `payments-egypt/multi-gateway-routing.md` |
| 3-D Secure/OTP failures, abandoned bank pages, soft vs hard declines, letting customers retry safely without double charges or card testing | `payments-egypt/three-ds-failures-retries.md` |
| Payment callbacks arrive in the wrong order or race each other: refund before paid, failed after paid, partial refunds reversed | `payments-egypt/webhook-ordering-races.md` |

## Fintech

| Situation | File |
|---|---|
| Wallet balance, top-up, spend, transfer between wallets, holds, statement, "الرصيد مش مظبوط" | `fintech/wallets.md` |
| Split a purchase into monthly installments, late fees, early payoff, partial payments, rescheduling | `fintech/installments.md` |
| Paying merchants or drivers: batches, minimum, holding period, failed payout, bank details change | `fintech/payouts.md` |
| Matching our payments with the gateway settlement report, mismatches, fees | `fintech/reconciliation.md` |
| Verify customers' ID, selfie and liveness, KYC levels that unlock limits, screening hits, expired IDs | `fintech/kyc-onboarding.md` |
| We lend: credit limit per customer, purchases draw it down, repayments restore it, freeze on overdue, limit lowered | `fintech/credit-limits.md` |
| Offer valU/Sympl-style buy now pay later at checkout, down payment, returns on a BNPL order, merchant fee | `fintech/bnpl-providers.md` |
| Bank chargeback on a card payment, evidence deadline, won or lost, refund blocked while open | `fintech/chargebacks.md` |
| Card testing, daily transfer limits, new-beneficiary rules, block list, manual review of risky payments | `fintech/fraud-velocity-rules.md` |
| Wallet totals don't match the bank, platform float, fee revenue, unknown transfers, safeguarding (double entry) | `fintech/wallet-double-entry.md` |
| Retail agents depositing and withdrawing cash for wallet customers: agent float, cash-out codes, commissions, wrong number, agent fraud | `fintech/agent-cash-in-out.md` |
| Screening customers and beneficiaries against sanctions and PEP lists, Arabic and Latin spellings, list updates, false positives, true match | `fintech/aml-sanctions-screening.md` |
| Paying utility bills and mobile recharges from the wallet through an aggregator, timeouts with unknown status, tokens, duplicates, settlement | `fintech/bill-payments.md` |
| Real-money cashback into the wallet: campaigns, caps and budget, pending until no refund, clawback after refund, people farming it | `fintech/cashback-rewards.md` |
| Borrowers late on installments: DPD buckets, collector queues, promises to pay, reminders within allowed hours, waivers, write-off and recoveries | `fintech/collections-delinquency.md` |
| Crowdfunding campaigns: pledges into escrow, goal and deadline, hard cap, investor limits, cooling-off, refunds on failure, platform fee | `fintech/crowdfunding.md` |
| Daily close of a wallet or lending platform: business date, cutoff, nightly accrual and ageing steps, EOD failed halfway, events after the close | `fintech/end-of-day-cutoffs.md` |
| Fees on transfers, cash-out or bill payment: fixed plus %, min/max, tiers, free first transfers, VAT on the fee, price list changes | `fintech/fee-pricing-engine.md` |
| Repayment table for a loan: flat vs declining interest, monthly or weekly installments, effective rate to disclose, early settlement, a piaster off | `fintech/interest-schedules.md` |
| Customers apply for a loan or limit: scoring, bureau pull, auto approve or refer, affordability, offer and acceptance, one person with several accounts | `fintech/loan-origination-scoring.md` |
| Settling to merchants we accept payments for: MDR and VAT on fees, T+1 batches, refunds and chargebacks deducted, rolling reserve, negative days | `fintech/merchant-settlement.md` |
| Microfinance lending: individual or group loans, disbursement with fees and insurance, loan officers collecting cash, next cycle | `fintech/microfinance-loans.md` |
| Wallet-to-wallet transfer limits per day and month for sender and receiver by KYC level, one person with several accounts, remaining limit | `fintech/p2p-transfer-limits.md` |
| Issuing prepaid or virtual cards on the wallet: real-time authorisations, holds, clearing with a different amount, reversals, freeze, foreign spend | `fintech/prepaid-cards.md` |
| Money sent from abroad paid in EGP to wallets: exchange-rate quotes, spread and fee, partner prefunding, screening, returns | `fintech/remittances-fx.md` |
| Digital gameya: members pay monthly, one takes the pot by position, fees and bonuses, a member who stops paying after taking the pot | `fintech/savings-groups-gameya.md` |
| After-the-fact AML monitoring: structuring, mules, fan-in, dormant accounts, alerts and cases, suspicious transaction reports | `fintech/transaction-monitoring.md` |

## Messaging

| Situation | File |
|---|---|
| One event must reach the user in-app, push, email and SMS; preferences, quiet hours, unread badge, "الاشعار وصل مرتين" | `messaging/notifications.md` |
| Transactional email, Arabic RTL templates, bounces and spam complaints, "الايميل راح سبام" | `messaging/email.md` |
| SMS to Egyptian numbers, E.164, cost and segments, sender name, rate limits | `messaging/sms.md` |
| WhatsApp Business API, approved templates, 24-hour window, inbound webhook and media | `messaging/whatsapp.md` |
| Mobile push (FCM/APNs), device tokens, invalid-token cleanup, deep links, silent push | `messaging/push.md` |
| Chat between users inside the app, groups, unread counts, messages duplicated or out of order after reconnect | `messaging/in-app-chat.md` |
| Online now, last seen, "is typing…", stuck online after the phone died | `messaging/presence-typing.md` |
| Customer replies by email should land on the ticket, support@ creates tickets, auto-reply loops | `messaging/inbound-email.md` |
| Sending one message to tens of thousands of recipients within provider rate limits, with approval, pause and no duplicates | `messaging/broadcast-throttling.md` |
| Recording marketing consent per channel, handling STOP and unsubscribe, and never sending promotions at night in the recipient's zone | `messaging/consent-quiet-hours.md` |
| Tracking whether each SMS, WhatsApp or email was sent, delivered, read or bounced from late or out-of-order provider webhooks | `messaging/delivery-status.md` |
| Grouping many notifications into one daily or weekly digest sent at a local time instead of dozens of messages | `messaging/digests-batching.md` |
| Making order and ticket emails stay in one conversation in Gmail and Outlook with Message-ID, In-Reply-To and References | `messaging/email-threading.md` |
| Sending verification codes by SMS, WhatsApp or voice with a fallback when the code does not arrive, without double sends or cost blowups | `messaging/otp-channel-fallback.md` |
| Message templates in Arabic and English with variables, plurals, EGP amounts and versioned edits for email, SMS and WhatsApp | `messaging/templates-localisation.md` |
| Keeping OTPs, receipts and alerts on a separate sender from promotions so a campaign never pushes codes into spam | `messaging/transactional-vs-marketing.md` |
| Automated phone calls that read an Arabic message and take a key press to confirm or cancel an order or appointment | `messaging/voice-ivr.md` |
| Getting WhatsApp templates approved, sending outside the 24-hour window, and building WhatsApp Flows forms with the encrypted endpoint | `messaging/whatsapp-templates-flows.md` |

## Accounting

| Situation | File |
|---|---|
| Account tree, header vs posting accounts, rename or deactivate an account that has postings | `accounting/chart-of-accounts.md` |
| Manual or generated journal entries, unbalanced entry, fix a posted entry by reversal, a piastre of rounding | `accounting/journal-entries.md` |
| Invoices, payments and bills must post to the books once, account statement, balance per month | `accounting/general-ledger.md` |
| Close or lock a month, reopen it with an audit trail, a late document dated in a closed month | `accounting/period-close.md` |
| Trial balance, P&L, balance sheet that must stay right after reversals and reopened months | `accounting/trial-balance-reports.md` |
| Invoices or bills in USD/EUR with EGP books, rate per document, FX gain on payment | `accounting/multi-currency.md` |
| Month-end revaluation of foreign balances, unrealised FX, reversal next month | `accounting/fx-revaluation.md` |
| Submitting invoices to the Egyptian Tax Authority, signing, invalid or rejected documents, resubmission, timeouts | `accounting/e-invoice-egypt.md` |
| POS e-receipts for walk-in customers, offline cashier, receipt numbering per device | `accounting/e-receipt-egypt.md` |
| Credit note against an invoice, partial credit, never more than the invoice, VAT and report effect | `accounting/credit-notes.md` |
| Customer open invoices, partial payments, allocating payments and credits, aging report | `accounting/accounts-receivable.md` |
| Supplier bills, approval, payment runs, the same bill entered or paid twice | `accounting/accounts-payable.md` |
| Import a bank statement, match it to the books, unmatched lines, a line matched twice | `accounting/bank-reconciliation.md` |
| Asset register, monthly depreciation, asset bought mid-month, sale or scrap of an asset | `accounting/fixed-assets.md` |
| Withholding tax on supplier payments, rates and thresholds, exemptions, certificates | `accounting/withholding-tax-egypt.md` |
| Yearly budget per account or cost centre, budget vs actual and variance, revising the budget, blocking spend over budget | `accounting/budgets.md` |
| Cash flow statement (operating, investing, financing) from the books that must reconcile to the cash balance | `accounting/cash-flow-statement.md` |
| Customer post-dated cheques: in hand, deposit, clear, bounce, endorse to a supplier; our own issued cheques | `accounting/cheques-post-dated.md` |
| Group statements for a holding and subsidiaries: chart mapping, eliminations, translating a USD subsidiary, minority interest | `accounting/consolidation.md` |
| Expenses and P&L per branch, department or project, splitting a bill, distributing shared costs, wrong cost centre | `accounting/cost-centres.md` |
| Customer statement of account with opening and running balance, monthly sending, balance confirmation letters | `accounting/customer-statements.md` |
| Yearly subscriptions or contracts paid upfront recognised month by month, cancellations and credit notes | `accounting/deferred-revenue-recognition.md` |
| Employees claiming back expenses they paid with receipts, line approval, settling trip advances, paying with salary | `accounting/expense-claims.md` |
| Several companies in one group: one pays for another, recharges, intercompany invoices, balances that must mirror | `accounting/intercompany.md` |
| Adding freight, customs and clearance costs of an import to item cost, late customs bills after part was sold | `accounting/landed-cost.md` |
| Moving the books from another system: opening trial balance, open invoices and bills, stock, assets, mid-year go-live | `accounting/opening-balances-migration.md` |
| Allocating receipts to invoices automatically or by remittance, unapply, small differences, withholding, netting | `accounting/payment-allocation.md` |
| Custodian petty cash fund: expense vouchers with receipts, replenishing the float, cash count shortages, handover | `accounting/petty-cash.md` |
| Yearly rent or insurance paid upfront spread over months, accruing bills not received yet with automatic reversal | `accounting/prepayments-accruals.md` |
| The same journal entry every month from a template, posting once per date, catching up missed dates, closed months | `accounting/recurring-journals.md` |
| Paying a supplier before the bill, deducting the advance from bills, refunds, withholding and USD advances | `accounting/supplier-advances.md` |
| Monthly Egyptian VAT return: output minus input, carried-forward credit, settlement entry, late invoices after filing | `accounting/vat-return-filing-egypt.md` |
| Closing the fiscal year: closing entry to retained earnings, year-end adjustments, audit entries after close, profit distribution | `accounting/year-end-closing.md` |

## HR and payroll

| Situation | File |
|---|---|
| Fingerprint or mobile check-in, night shifts crossing midnight, missing punches, late and early rules | `hr/attendance-shifts.md` |
| Leave requests and balances, accrual, carry-over, half days, overlapping requests, retroactive policy changes | `hr/leave-balances.md` |
| Overtime hours, rates and caps, approval, work on rest days or holidays | `hr/overtime.md` |
| Monthly payroll: calculate, approve, lock, recalculate, corrections after lock | `hr/payroll-runs.md` |
| Payslip lines, rounding, totals that add up, Arabic PDF, re-issue | `hr/payslips.md` |
| Egyptian social insurance shares and insurable-wage limits that change every year | `hr/social-insurance-egypt.md` |
| Egyptian salary income tax brackets, exemption, mid-year table change, bonus month | `hr/income-tax-egypt.md` |
| Salary advances and employee loans deducted from pay, early settlement | `hr/payroll-loans.md` |
| Resignation or termination: final settlement, unused leave, pro-rata last month | `hr/end-of-service.md` |
| Job applicants, pipeline stages, duplicate candidates, offer approvals, hiring | `hr/recruitment-pipeline.md` |
| Employee documents with expiry reminders and restricted access | `hr/employee-documents.md` |
| Sales commissions and bonuses: tiers, splits, clawback on refunds, approval and payment through payroll | `hr/bonuses-commissions.md` |
| Employment contracts, renewals and expiry, amendments, probation end review and its legal limits | `hr/contracts-probation.md` |
| Workers paid by the day or hour: weekly pay, day rates by date, cash or wallet pay, insurance and tax rules | `hr/daily-part-time-workers.md` |
| New hire's first days and a leaver's last days: employee record, checklists, accounts on and off, assets, rehires | `hr/employee-onboarding-offboarding.md` |
| Employee portal or app: own payslips, leave, requests, data changes, bank account change, manager team view | `hr/employee-self-service.md` |
| Salary certificates, employment and experience letters requested by employees, approved, numbered, verifiable | `hr/hr-letters-requests.md` |
| Private medical insurance and other benefits: tiers, dependents, employee share in payroll, renewals, insurer list | `hr/medical-insurance-benefits.md` |
| Paid public holidays in Egypt for payroll: who gets them, working on a holiday, late Eid announcements | `hr/official-holidays-egypt.md` |
| Departments, positions and headcount, who reports to whom, vacancies, acting managers, transfers from a date | `hr/org-chart-positions.md` |
| Paying salaries by bank file, cards, wallets or cash: formats, totals, account changes, rejected rows | `hr/payroll-bank-files.md` |
| Disciplinary penalties and pay deductions: penalty schedule, investigation, monthly legal cap, appeals | `hr/penalties-deductions.md` |
| Yearly or half-yearly appraisals: self and manager review, goals with weights, calibration, who sees which review | `hr/performance-reviews.md` |
| Hours per project and task, weekly timesheet approval, billable hours invoiced to clients, project cost | `hr/project-timesheets.md` |
| Basic salary and allowances by date, grades and bands, raises and retro pay, who may see salaries | `hr/salary-structures-grades.md` |
| Planning and publishing weekly or monthly shift rosters, swaps, coverage, changes after publishing | `hr/shift-rosters.md` |
| Courses, sessions and attendance, certificates that expire, mandatory training per job, training bonds | `hr/training-records.md` |
| Legal working-time limits in Egypt: daily and weekly hours, breaks, rest, Ramadan hours, checking rosters | `hr/working-hours-labour-law-egypt.md` |

## Egypt essentials (national ID, phones, addresses, Arabic text)

| Situation | File |
|---|---|
| 14-digit Egyptian national ID: validate, get birth date, gender and governorate, store and mask | `egypt/national-id.md` |
| Egyptian phone numbers: one format, duplicates, landlines, OTP target, changing the number | `egypt/phone-numbers.md` |
| Governorate and city pickers, Arabic and English names, landmarks, importing free-text addresses | `egypt/addresses-governorates.md` |
| "أحمد" vs "احمد" duplicates: full Arabic normalisation for search and unique names | `egypt/arabic-text-search.md` |
| Write invoice, cheque or contract amounts in Arabic words with piasters (فقط ... لا غير), correct number agreement, SAR/AED/KWD | `egypt/amount-in-words-arabic.md` |
| Match Arabic person names across sources (عبد الرحمن vs عبدالرحمن, short vs full name, bank sender name, payee check) without auto-merging | `egypt/arabic-name-matching.md` |
| Arabic PDF or printout shows numbers, minus signs or phones reversed, broken letters in filled forms, testing PDF text | `egypt/arabic-pdf-printing.md` |
| Arabic SMS costing two or three segments, keeping templates inside one segment, long customer names, Arabic punctuation turning SMS into Unicode | `egypt/arabic-sms-length.md` |
| Collect and validate bank accounts as IBANs (Egypt and Gulf), bank from IBAN, SWIFT, masking, approving account changes | `egypt/bank-accounts-iban.md` |
| Collect a company's commercial register (number, office, extract date, expiry) and suspend when it expires | `egypt/commercial-register.md` |
| Show or accept Hijri dates, convert Hijri to Gregorian, Ramadan and Eid dates that differ by a day | `egypt/hijri-dates.md` |
| Branch opening hours for Ramadan (iftar break, open until suhoor), Eid and holiday closures, "open now" and orders after midnight | `egypt/holidays-ramadan-hours.md` |
| Pay out or refund to Vodafone Cash and other wallets or an InstaPay address, wallet number validation, limits and failures | `egypt/mobile-wallet-numbers.md` |
| Validate an Egyptian tax registration number on customers, suppliers or e-invoice receivers, individuals and foreign buyers without one | `egypt/tax-registration-validation.md` |
| When money arrives: banking days, gateway settlement T+N, bank cut-off, payouts falling on weekends or bank holidays, Gulf weekends | `egypt/weekend-business-days.md` |

## Clinics and healthcare

| Situation | File |
|---|---|
| Doctor slots, walk-ins, queue numbers, extra patients beyond the slots, no-shows | `healthcare/clinic-appointments.md` |
| Doctor weekly hours, several branches, rooms, vacations with booked patients, hours changing from a date | `healthcare/doctor-schedules.md` |
| Who can read a patient file, logging every open, correcting a signed note, deletion requests on medical records | `healthcare/patient-records.md` |
| Prescription drug lines, dose and unit, changing after printing, reprints | `healthcare/prescriptions.md` |
| Bill for a visit: services, session packages, discounts with limits, partial payment, cancel after paying | `healthcare/visit-billing.md` |
| Insurance coverage %, caps, pre-approval, rejected claim and resubmission, patient share | `healthcare/insurance-claims.md` |
| Lab orders, results with units and normal ranges, high/low flags, amended results | `healthcare/lab-results.md` |
| Clinic pharmacy dispensing against a prescription, boxes vs tablets, procedure consumables, controlled drugs | `healthcare/medical-inventory.md` |
| Signed consent forms, form versions, guardian signing, withdrawal of consent | `healthcare/consent-forms.md` |
| Inpatient admission, bed assignment and transfer without double-booking a bed, daily room charges, deposit, discharge | `healthcare/admissions-beds.md` |
| Dental clinic: tooth chart by FDI number, treatment plan with accepted prices, multi-session procedures, lab work | `healthcare/dental-charts-treatment-plans.md` |
| Doctor's percentage of collected fees: rules per service, discounts, insured visits, refunds after payout, monthly statement | `healthcare/doctor-revenue-share.md` |
| Track each lab tube from collection to result: barcode, identity check, transit, rejection for stability, recollection, aliquots | `healthcare/lab-sample-tracking.md` |
| Patients and parents see their own results and records online: verified links, release delays, no clinical data in notifications | `healthcare/patient-portal.md` |
| Emergency room queue by urgency: triage levels, re-triage, next patient for two doctors at once, wait-time escalation | `healthcare/patient-queue-triage.md` |
| Imaging orders: scheduling on a device, safety checklist before the scan, radiologist report and amendments, PACS image links | `healthcare/radiology-orders.md` |
| Online video consultations: room per appointment, short-lived join tokens, join window, payment first, no-shows, recording consent | `healthcare/telemedicine.md` |
| Vaccination records with batch and expiry, schedule as data, due and too-early doses, multi-dose vials, reminders | `healthcare/vaccinations.md` |

## Education

| Situation | File |
|---|---|
| Course or class enrollment, seat limit, waitlist, two students for the last seat | `education/enrollment.md` |
| School fees, installments, sibling discount, late fees, refund on withdrawal | `education/fees-installments.md` |
| Grade weights, rounding, letter grades, draft vs published, re-grading | `education/grading.md` |
| Attendance per session, late, excused, parent absence alerts, term percentage | `education/attendance.md` |
| School timetable, teacher or room clash, mid-term changes, substitutes, holidays | `education/timetables.md` |
| Timed online exam, server timer, auto-save, disconnects, attempts, auto-submit | `education/exams-online.md` |
| Parents with several children, access only to their own child, custody restrictions | `education/parent-portal.md` |
| Issuing certificates, public verification code, reissue, revocation | `education/certificates.md` |
| Closing the school year: promotion decisions from results, retention, second round, applying to next year, carried-forward fees | `education/academic-years-promotion.md` |
| New-student applications: age rule, application fee, assessment, seat offers with deposit and expiry, converting to a student | `education/admissions-applications.md` |
| Homework and assignments: student uploads, deadline and late penalty, extensions, resubmission, teacher grading | `education/assignments-submissions.md` |
| School buses: routes, boarding and drop-off events, parent notices, child left on the bus, authorised pickup adults | `education/bus-transport.md` |
| Course marketplace: platform share by sale channel, co-instructors, bundles, refund window, instructor payouts and negative balances | `education/instructor-payouts-course-marketplace.md` |
| School or university library: lending copies by barcode, limits, due dates in school days, holds, fines, lost books | `education/library-loans.md` |
| Live online classes on Zoom or Meet: per-student join, attendance from who joined, recordings for enrolled students | `education/live-classes.md` |
| Online course with modules and lessons, drip release, video progress, completion that triggers a certificate | `education/lms-courses-lessons.md` |
| Question bank: tagged versioned questions, review, blueprints drawing different exams per student, key fixes and regrade | `education/question-banks.md` |
| Term report cards: snapshot of published grades and attendance, class release, PDFs for parents, corrections as versions | `education/report-cards.md` |
| Behaviour and discipline notes: incidents with several students, what each parent may see, confidential notes, escalation | `education/student-behaviour-notes.md` |
| Prepaid student wallet for the canteen: guardian top-ups, card payments, daily limit, blocked items, refunds on leaving | `education/student-wallet-canteen.md` |
| Paying teachers per session, per hour, per student or by revenue share; substitutes; monthly teacher statements | `education/teacher-session-payroll.md` |
| Tutoring centre with teachers' groups, pay per session or monthly at the door, makeups, debt limits, parent messages | `education/tutoring-centres-groups.md` |
| Paid course videos leaking or shared: encrypted HLS keys, one active session, device limits, watermark, DRM | `education/video-content-protection.md` |

## Real estate

| Situation | File |
|---|---|
| Two agents held the same unit, unit status hold/reserved/sold, price lists per phase, availability grid | `real-estate/units-inventory.md` |
| Off-plan payment plan: down payment, quarterly installments over years, post-dated cheques, rescheduling, late penalties | `real-estate/payment-plans.md` |
| Sale contract versions, signed contract locked, addendum, ownership transfer, cancellation and refund | `real-estate/contracts.md` |
| Leases, monthly rent, partial payments, advance payments, renewals with increase, security deposit | `real-estate/rent-collection.md` |
| Broker or agent commission, split between parties, paid as the buyer pays, clawback on cancellation | `real-estate/broker-commissions.md` |
| Residents' maintenance tickets, technician assignment, SLA timers, who pays (warranty, owner, renter) | `real-estate/maintenance-requests.md` |
| Property portal listings: moderation, edits after publishing, price history, duplicate listings, expiry | `real-estate/property-listings.md` |
| Unit handover inspection, snag list, contractor fixes, buyer sign-off, warranty start | `real-estate/handover-snagging.md` |
| Coworking: hot desks, dedicated desks, meeting rooms with monthly credits and overage, company seats, access ends with membership | `real-estate/coworking-spaces.md` |
| Buyer hands all post-dated cheques at signing: match them to installments, keep custody, deposit batches, bounces, pull or return cheques | `real-estate/developer-sales-cheques.md` |
| Facility management: assets, preventive maintenance plans generating work orders, checklists, parts, vendor contracts, statutory inspections | `real-estate/facility-work-orders.md` |
| Match buyer leads to available units by budget, down payment and monthly capacity; alert agents when a matching unit frees up | `real-estate/lead-unit-matching.md` |
| Yearly rent increases (fixed, compounding, index-linked), renewal offers with notice and expiry, deposit top-up, hold-over, old-rent units | `real-estate/lease-renewals-escalations.md` |
| Paid unit reservation: deposit clears, deadline to sign, extension, expiry, refund or forfeiture, launch EOIs with queue numbers | `real-estate/reservations-deposits.md` |
| Yearly compound service charges split by unit area, quarterly bills to owners, developer pays unsold units, clearance before resale, true-up | `real-estate/service-charges-owners.md` |
| Bill units from sub-meter readings: roll-over, multipliers, dated tiered tariffs, estimated readings, meter replacement, move-out | `real-estate/utility-meter-billing.md` |

## Restaurants and POS

| Situation | File |
|---|---|
| Restaurant POS open checks per table, edit, split the bill, merge or move tables, close with mixed tenders | `restaurants/pos-orders.md` |
| Menu modifiers and add-ons, required choices, combos, branch or happy-hour prices, price at order time | `restaurants/menu-modifiers.md` |
| Sending items to kitchen stations, kitchen printers or KDS, re-fire, item voided after it was sent | `restaurants/kitchen-tickets.md` |
| Cashier shifts, opening float, pay-ins and pay-outs, blind close, over/short, Z report | `restaurants/cash-drawer-shifts.md` |
| POS voids and refunds, manager approval, refunds after the shift closed, effect on reports | `restaurants/voids-refunds.md` |
| POS must work without internet, sync later, duplicate orders after sync, offline conflicts | `restaurants/offline-pos.md` |
| Restaurant table booking, party size and table fit, joined tables, no-shows, Ramadan slots | `restaurants/table-reservations.md` |
| Recipe ingredient consumption per sale, modifiers' ingredients, waste, food cost, stock per branch | `restaurants/recipes-stock.md` |
| Receipt numbering per branch, reprints, Arabic on thermal ESC/POS printers, e-receipt | `restaurants/receipts.md` |
| App orders inside the restaurant's sales and stock: hand-typed tablet orders, duplicates, commission, compensations deducted later, rider-collected cash | `restaurants/aggregator-orders.md` |
| Event and corporate catering: quote per head, deposit and balance, final guest count deadline, kitchen capacity per day, cancellations, equipment returned | `restaurants/catering-orders.md` |
| A central kitchen prepares for branches: branch orders before a cut-off, production plan, deliveries through transfers, shortages, shelf life, transfer price | `restaurants/central-kitchen-transfers.md` |
| Several delivery brands from one kitchen sharing stock: an ingredient running out stops every brand's dishes, menus and stores per brand, profit per brand | `restaurants/cloud-kitchen-brands.md` |
| Meals and combos at one price: how the price splits over its items for reports, tax and refunds, upcharges, a component out of stock | `restaurants/combos-pricing.md` |
| Our own delivery orders: which branch serves an address, delivery fee and minimum by area, busy or closing branches, cash on delivery with change | `restaurants/delivery-orders-zones.md` |
| One master menu for many branches: which items each branch sells, dayparts, branch prices within head-office limits, publishing new menus to all terminals | `restaurants/multi-branch-menus.md` |
| Guests order from their phones by a QR on the table, orders from outside the venue, waiter approval, notes that break printers, pay at the table | `restaurants/qr-table-ordering.md` |
| Split a table's bill equally, by items, by seat or by amounts, shared dishes, items added or voided after someone paid, shares paid in parallel | `restaurants/split-bills.md` |
| Service charge on dine-in bills from dated rules, card and cash tips kept out of sales and VAT, sharing tips between staff, removing service | `restaurants/tips-service-charge.md` |
| Record kitchen waste by ingredient, prepared item or dish with reasons, end-of-day leftovers, staff meals, review of big waste entries | `restaurants/waste-kitchen-inventory.md` |

## Logistics and delivery

| Situation | File |
|---|---|
| Assigning orders or deliveries to our own drivers, dispatcher board, "two dispatchers assigned the same order", reassign to another driver, auto-assign the nearest driver, driver accepts or rejects a job | `logistics/delivery-assignment.md` |
| Delivery status history, driver app sends status updates (picked up, arrived, delivered, failed), events arrive late or out of order, offline driver app syncing later, "the order went back to in transit", final states, customer tracking page | `logistics/tracking-status.md` |
| Proving a parcel was delivered: OTP code the customer tells the driver, photo of the parcel at the door, signature on the phone, delivered to someone else (guard, neighbour), failed delivery attempts, "customer says he never received it" | `logistics/proof-of-delivery.md` |
| Delivery price by area or district (not only governorate), distance tiers ("first 5 km 30 EGP, then 5 per km"), weight and size surcharges, express, night or Friday surcharge, COD fee, price quoted when the customer books, "the price changed after I ordered" | `logistics/zones-pricing.md` |
| Our own drivers collect cash on delivery, cash in the driver's hand, end-of-day handover to the hub cashier, driver short or over, partial collection, cash limit per driver, "السواق معاه كام", driver deposits to the bank or a wallet | `logistics/cod-settlement.md` |
| Pick lists for orders, pickers scanning barcodes, picked less than ordered (short pick), wrong item scanned, bin locations, wave or batch picking, packing station, "the system says it is in bin A3 but it is empty" | `logistics/warehouse-picking.md` |
| Driver profiles and documents (national ID, driving licence, vehicle licence, criminal record certificate), expiry dates, shifts, driver goes online or offline, availability for jobs, vehicles assigned to drivers, "a driver with an expired licence is still taking orders" | `logistics/fleet-drivers.md` |
| Picking up returns from the customer, failed-delivery parcels coming back to the hub, inspection at the warehouse, grading (resellable, refurbish, damaged), restock or write-off, return to the vendor, "the return arrived but stock didn't change" | `logistics/reverse-logistics.md` |
| Creating shipments and printing labels (AWB) with third-party carriers (Bosta, Aramex, Mylerz, J&T, DHL), label creation failed or timed out, retrying without creating two shipments, cancelling a label, several carriers behind one interface, tracking webhooks or polling per carrier | `logistics/carrier-labels.md` |
| Merchants upload an Excel or CSV of many shipments: area and phone normalisation, duplicates, batch pricing | `logistics/bulk-shipment-upload.md` |
| Delivering medicines or chilled and frozen goods: temperature loggers, excursions, quality hold and release | `logistics/cold-chain.md` |
| Delivery success, first-attempt and on-time rates, RTO rate, driver scorecards and rankings | `logistics/courier-performance-kpis.md` |
| Failed delivery attempts, customer reschedules to another day, how many attempts before returning to the merchant, fake attempts | `logistics/delivery-attempts-rescheduling.md` |
| Customer picks a delivery window at checkout, slot capacity per area, cut-off times, slots filling up | `logistics/delivery-time-slots.md` |
| Gig drivers keep cash and earn per trip: cash limit, daily netting, deposits by Fawry or InstaPay | `logistics/driver-cash-wallets.md` |
| Dispatching riders for restaurant orders timed to the kitchen, batching, waits at the restaurant, iftar rush | `logistics/food-delivery-dispatch.md` |
| Freight forwarder jobs: sea and air shipments, HBL/MBL, demurrage, buy and sell lines and real job profit | `logistics/freight-forwarding.md` |
| Moving parcels between hubs and cities, bags and seals, manifests, missing or extra parcels on arrival, who holds the parcel now | `logistics/hubs-line-haul-manifests.md` |
| International shipments through Egyptian customs: HS codes, documents, ACID, holds, duties and release before delivery | `logistics/international-customs.md` |
| Delivering to pickup points or parcel lockers, compartment sizes, pickup codes, uncollected parcels | `logistics/pickup-points-lockers.md` |
| Ride-hailing: matching riders to the nearest driver, offers that expire, surge, upfront fares, cancellation fees | `logistics/ride-hailing-dispatch.md` |
| Optimising drivers' multi-stop routes with capacities, time windows and cash limits, then publishing them as assignments | `logistics/route-optimisation.md` |
| Declared value and insurance fee, lost or damaged parcel claims, compensation caps and deadlines | `logistics/shipment-insurance-claims.md` |
| Chargeable weight from dimensions, re-weighing at the hub and weight adjustment charges to merchants | `logistics/volumetric-weight-pricing.md` |

## Marketplaces

| Situation | File |
|---|---|
| A marketplace where one cart holds products from several vendors, one payment for the whole cart, a sub-order per vendor that each vendor ships on its own, a vendor cancels its part, partial cancellation and refunds, shipping fee per vendor, "the vendor sees other vendors' items" | `marketplace/multi-vendor-orders.md` |
| The platform takes a percentage or a fixed fee from each sale: rate per category, special rate per vendor, promotional rates for a period, commission on discounted prices, on shipping or not, what happens to commission on refunds and cancellations, VAT on the commission, "the vendor statement doesn't match" | `marketplace/commissions.md` |
| Paying marketplace vendors their earnings: when a sale becomes payable (after delivery plus a holding period), weekly payout runs, commission and fees deducted, refunds after payout making the vendor balance negative, payout holds during disputes, vendor statement | `marketplace/vendor-payouts.md` |
| Sellers sign up to the marketplace, submit commercial register, tax card, national ID, bank details, store info; admins review, request changes, approve or reject; documents expire; "a vendor sold before being approved", vendor changes legal details after approval | `marketplace/vendor-onboarding.md` |
| Vendors submit products or listings that need review before going live, a moderation queue, banned items and words, rejection reasons, the vendor edits an approved listing (price, title, photos), reports from customers, "the vendor changed the photos after approval" | `marketplace/listing-moderation.md` |
| Customers rate and review products or vendors, "verified purchase" badge, one review per order item, edit or delete a review, average rating and count on the product page, fake reviews, vendor replies, rating recalculated after removal, "the average is wrong" | `marketplace/reviews-ratings.md` |
| A buyer opens a dispute against a vendor (item not received, not as described, damaged, wrong item), both sides upload evidence, deadlines to respond, platform decides, refund full or partial, vendor payout held meanwhile, escalation, card chargebacks from the bank | `marketplace/disputes.md` |
| Ordering marketplace search results: text relevance plus business rules (in stock first, vendor quality, rating, sales), sponsored or promoted listings, Arabic and Franco-Arabic queries ("ايفون", "iphone", "موبايل" vs "تليفون"), "why is this product first", "out-of-stock products at the top", "ads look like normal results" | `marketplace/search-ranking.md` |
| Timed auctions on a marketplace: bids at the same moment, minimum increment, reserve and buy-it-now, last-second sniping, seller bidding on his own item, winner who never pays | `marketplace/auctions-bidding.md` |
| The marketplace guarantees buyers a refund when an order never arrives or is not as described: eligibility window and cap, only on-platform payments, platform pays when the vendor can't, recovering from the vendor, serial claimers and collusion | `marketplace/buyer-protection.md` |
| An OLX-style classifieds site: free and paid ads per category, bumps and featured ads, ads expiring, show-phone with scraping limits, duplicate ads, scam messages, mark as sold | `marketplace/classifieds.md` |
| Marketplace-wide offers spanning vendors: cart thresholds, campaigns vendors join and co-fund, who pays the discount, vendor earnings, returns that break the threshold, inflated prices before the sale | `marketplace/cross-vendor-cart-promotions.md` |
| A freelance marketplace where the client funds a milestone up front, the money is held until approval or auto-release, revisions, partial release or refund, stolen-card fund-and-approve fraud | `marketplace/freelance-escrow-milestones.md` |
| A Wuzzuf-style job board: paid job posts, one application per job with a CV snapshot, CV database unlocks, candidates hiding from employers, fake jobs asking for fees, CV harvesting | `marketplace/job-boards.md` |
| Who issues the tax invoice or e-receipt to the buyer on a marketplace: one document per vendor order in the vendor's name, VAT-registered and unregistered vendors, per-vendor numbering, submission under the vendor's credentials, credit notes | `marketplace/marketplace-tax-invoicing.md` |
| Shipping a cart from vendors in different cities: fee per vendor parcel, free-shipping thresholds per vendor, platform carrier account vs vendor self-ship, label costs and re-weigh charges to vendors, pickups, return shipping fees | `marketplace/multi-vendor-shipping.md` |
| Vendors pay to promote listings: campaigns with bid per click and daily budget, prepaid ad balance, charging each click once, invalid or competitor clicks, monthly ad-spend invoice with VAT | `marketplace/promoted-listings-ads.md` |
| A B2B marketplace where a buyer posts a request for quotation, vendors send priced quotes before a deadline, sealed quotes, versioned quotes, awarding all or some lines, linked vendors faking competition | `marketplace/rfq-b2b.md` |
| A marketplace where many providers sell time slots (cleaning, tutors, salons, technicians): booking and paying on the platform, provider accepts or cancels, no-shows, paying the provider after the service, providers taking customers off-platform | `marketplace/service-bookings-marketplace.md` |
| Marketplace vendors uploading thousands of products or daily price and stock files: scoped to the vendor, sensitive fields to moderation, price and stock applied directly, image links fetched safely, fairness between vendors | `marketplace/vendor-catalog-bulk-upload.md` |
| Measuring marketplace vendors (late shipment, cancellations, lost disputes), warnings, fines, search demotion, longer payout holding, suspension, appeals, excluding courier-caused delays | `marketplace/vendor-performance-penalties.md` |
| Charging vendors a monthly plan, listing and other fees, netting fees from earnings or charging a card, and issuing the monthly platform tax invoice to each vendor with VAT | `marketplace/vendor-subscriptions-fees.md` |

## CRM and sales

| Situation | File |
|---|---|
| Leads moving through stages, round-robin to reps, reassignment, "how long in each stage" | `crm/leads-pipeline.md` |
| The same customer twice, matching by phone or email, merging contacts without losing history | `crm/contacts-dedup.md` |
| Calls, notes, meetings and messages in a contact's timeline, ordering, editing notes | `crm/activities-timeline.md` |
| Price quotes with versions, discount above a limit needs approval, expiry, convert to order | `crm/quotes-approvals.md` |
| Follow-up reminders, overdue tasks, daily agenda, reps in different time zones | `crm/follow-ups.md` |
| Monthly targets per rep or team, who gets credit, refunds after close, target changed mid-month | `crm/sales-targets.md` |
| Customer segments by rules, recalculation, segments with hundreds of thousands of members | `crm/customer-segments.md` |
| Marketing email campaigns to a segment, unsubscribe, sending in batches, a send that crashed half-way | `crm/email-campaigns.md` |
| Logging sales and support calls from a PBX or call center, click-to-call, missed calls that need a callback, call recordings on the customer timeline | `crm/call-logs-telephony.md` |
| Formal customer complaints with deadlines, an owner who is not the person complained about, root cause, compensation approval and regulator escalation | `crm/complaints.md` |
| Recording marketing consent and honouring unsubscribes across email, SMS and WhatsApp at once: STOP words, imports without proof, reps who keep messaging | `crm/consent-unsubscribes.md` |
| Customer contracts that renew yearly or monthly: renewal deals before the end date, auto-renewal unless notice, price increase, churn reports | `crm/contract-renewals.md` |
| One screen with everything about a customer (deals, orders, balance, tickets, calls, consent) that stays fast for big accounts and hides what a rep may not see | `crm/customer-360.md` |
| How much will we close this month or quarter: weighted pipeline, commit vs best case, manager calls, which deals slipped since last week | `crm/deal-forecasting.md` |
| Field reps visiting customers (doctors, pharmacies, shops) with GPS check-in and check-out, daily plans, offline visits, catching check-ins from home | `crm/field-sales-visits.md` |
| Who gets each new lead: pool claim, rules, round-robin with caps, rotating a lead nobody called within 15 minutes, returning customers to their old rep | `crm/lead-assignment.md` |
| A form on our website or landing page should create leads in the CRM; UTM source, spam bots, the same person submitting twice | `crm/lead-capture-forms.md` |
| Automated sequences: welcome message, then email after two days, then a task for sales; goals and exits, edits while people are inside, no messages at 3 a.m | `crm/marketing-journeys.md` |
| Periodic NPS surveys to customers by email, SMS or WhatsApp, a correct score per team, calling back unhappy customers, not surveying the same person too often | `crm/nps-feedback.md` |
| Sales teams and territories: each rep sees only their own customers, leaders see their team, managers see all under them, redrawing territories | `crm/territories-teams.md` |
| Sales reps selling over a shared company WhatsApp number from the CRM: chat ownership, Click-to-WhatsApp ads, follow-ups after 24 hours, opt-outs | `crm/whatsapp-sales-inbox.md` |

## SaaS

| Situation | File |
|---|---|
| Limits per plan, blocking creates at the limit, downgrade while over the limit | `saas/plans-limits.md` |
| Usage-based billing, metered events, late or duplicate events, monthly totals | `saas/usage-metering.md` |
| Turn a feature on for some tenants, gradual rollout, kill switch, cleaning up old flags | `saas/feature-flags.md` |
| Free trial start and end, conversion to paid, extending a trial, repeat-trial abuse | `saas/trials.md` |
| Seats per plan, invite when seats are full, buying or removing seats, free roles | `saas/seats-licensing.md` |
| New company signup, default data, setup wizard, half-finished setup, subdomain choice | `saas/tenant-onboarding.md` |
| A client wants all their data exported, large tenants, private download | `saas/tenant-data-export.md` |
| Internal back office for our staff, audited actions, approvals, safe "login as" | `saas/admin-console.md` |
| Each client's logo, colours and own domain, subdomains, branded emails | `saas/white-label.md` |
| Client cancels, grace period, reactivation, deleting the tenant's data for good | `saas/tenant-offboarding.md` |
| Let clients manage their subscription: plan change with price preview, invoices, card, cancel, suspended tenants paying | `saas/billing-portal.md` |
| Client has several branches or several companies: branch numbering, closing a branch, one login and one bill for a group | `saas/branches-sub-accounts.md` |
| Client wants the app on their own domain, domain stuck pending, HTTPS on custom domains, former client's domain still points at us | `saas/custom-domains-ssl.md` |
| API and webhooks for clients: access only on some plans, downgrade or suspension, scoped webhooks, integration owner left | `saas/customer-api-webhooks.md` |
| Client's admin wants to see who changed what, did support touch our data, audit export to SIEM | `saas/customer-facing-audit-log.md` |
| Client IT wants users created and removed automatically from Entra ID or Okta, fired employee still signing in | `saas/enterprise-sso-scim.md` |
| Which clients are about to churn: health score per tenant for customer success, why a client is red | `saas/health-scores.md` |
| What's New panel, announcing a feature to plans that have it, upgrade prompts, product tours, popup fatigue | `saas/in-app-announcements.md` |
| New client brings thousands of customers and old invoices from another system, column mapping, corrected re-uploads | `saas/onboarding-import-wizards.md` |
| Raising prices and moving existing clients to new plans with notice, retiring legacy plans, moving a tenant to another region | `saas/plan-region-migration.md` |
| Agencies or distributors reselling the system to many clients, partner staff managing clients, wholesale billing | `saas/reseller-partner-hierarchies.md` |
| Client developers need a test environment or Stripe-like test mode; test invoices showing in revenue | `saas/sandbox-test-mode.md` |
| People open many free accounts, bots signing up, free credits farmed, new tenants sending spam | `saas/signup-fraud-abuse.md` |
| Selling modules and add-ons separately: extra packs, add-ons that need a plan, suites of several products, bundles | `saas/suite-entitlements-add-ons.md` |
| Support may only open a client's account when the client allows it, for a limited time, with revocation and emergency access | `saas/support-access-consent.md` |
| Charge extra usage above the included amount, client-set spend caps, alerts when they start paying extra | `saas/usage-alerts-overages.md` |

## Support and helpdesk

| Situation | File |
|---|---|
| Support tickets from web, email and WhatsApp, internal notes, assignment, SLA, reopen and merge | `support/helpdesk-tickets.md` |
| Rating support after a ticket is solved or a chat ends: one survey per solve, mail scanners, agent and team scores, bad ratings follow-up | `support/csat-surveys.md` |
| Escalating a ticket to tier 2, another team, engineering or a supervisor with a handover note, without restarting SLA or bouncing between teams | `support/escalations.md` |
| A help center with Arabic and English articles, internal-only articles, search, article suggestions before opening a ticket, helpful votes | `support/knowledge-base.md` |
| A live chat bubble on the website: anonymous visitors, recognising logged-in customers, no agents online, flooding and script injection through chat | `support/live-chat-widget.md` |
| Saved replies agents insert with a shortcut, placeholders like the customer's name, macros that also change status or tags, personal vs team macros | `support/macros-canned-replies.md` |
| One support inbox for email, WhatsApp, Messenger, Instagram, chat, forms and calls; matching the customer across channels and replying on the right one | `support/omnichannel-inbox.md` |
| Which SLA a ticket gets (VIP, contract, channel, priority), first and next response and resolution targets, policy changes that must not rewrite old tickets | `support/sla-policies.md` |
| Pushing tickets and chats to the next available agent with the right skills and free capacity, queues, overflow, agents going offline with open chats | `support/ticket-routing.md` |

## Growth (referrals, loyalty games)

| Situation | File |
|---|---|
| Invite-a-friend rewards, referral codes, affiliate links and commission, self-referral fraud | `growth/referrals-affiliates.md` |
| Badges, daily streaks, XP and levels, weekly leaderboards (points that buy discounts: loyalty-points) | `growth/gamification-badges.md` |
| Defining activation, showing a setup checklist from real milestones and measuring activation rate by signup cohort | `growth/activation-checklists.md` |
| Running A/B tests with stable assignment, one exposure per subject, the right sample size and checks for SRM and peeking | `growth/experiments-ab-tests.md` |
| Automated welcome and onboarding journeys that stop when the user converts, respect caps and local send times, and survive edits | `growth/lifecycle-messaging.md` |
| Testing prices or plan presentation on the pricing page while charging exactly what each visitor was shown | `growth/pricing-page-experiments.md` |
| Generating thousands of service-by-city or category pages that get indexed, with a quality gate, redirects and no empty pages | `growth/programmatic-seo-pages.md` |
| Asking every eligible customer for a review and showing only real, computed purchase counts, ratings and testimonials with consent | `growth/social-proof-reviews.md` |
| Recording which campaign, ad or link brought each signup and keeping it through OAuth redirects without trusting client values | `growth/utm-attribution.md` |
| A pre-launch waitlist with confirmed emails, positions, referral bumps and single-use invite codes for early access | `growth/waitlist-early-access.md` |
| Bringing back customers who stopped ordering with personal lapse windows, a bound coupon, a holdout to measure lift and a sunset policy | `growth/win-back.md` |

## Content (CMS, forms, user posts)

| Situation | File |
|---|---|
| Admins build their own forms or surveys, conditional questions, response limits, results that survive edits | `content/surveys-forms.md` |
| Blog or articles: drafts, preview, scheduled publishing, Arabic slugs, old links redirect | `content/cms-publishing.md` |
| Users report comments or posts, auto-hide after reports, new-account spam, bans and appeals | `content/ugc-moderation.md` |
| Share files or folders with people or by link, expiry and password, revoke, access after moving a file | `content/file-sharing.md` |
| News site on top of the CMS: dated URLs and Cairo day archives, corrections, breaking push, live blogs, takedowns, news sitemap | `content/blog-news-publishing.md` |
| Public comments and replies under articles or posts: sorting, show more replies, pinned, closed threads, creator hiding | `content/comment-threads.md` |
| Directory of businesses or places: owner claims, suggested edits, opening hours and open now, near me, duplicates, phone scraping | `content/directories.md` |
| What's-on calendar: event pages, today and this weekend, recurring events, free RSVP with capacity, cancel or reschedule, ics | `content/events-listings.md` |
| Forum or Q&A site: questions, answers, votes, accepted answer, reputation and privileges, duplicates, private sections | `content/forums-q-and-a.md` |
| CMS media library: upload once and reuse, alt text per language, credits and licences, replace, safe delete, quota | `content/media-library.md` |
| Newsletter signup on a site with double opt-in, topics, daily digest from yesterday's articles, archive, imports | `content/newsletters.md` |
| Premium or members-only articles, free monthly meter, gift links, paid media, Google with paywalls | `content/paywall-content.md` |
| Hosting a podcast: episodes, RSS feed for Apple and Spotify, download stats, private or paid feeds, moving hosts | `content/podcasts-audio.md` |
| Polls in posts or groups: single or multiple choice, results after voting, closing time, change vote, live polls | `content/polls-voting.md` |
| Public user profiles, who sees phone or birthday, private accounts, changing usernames safely, teenagers' accounts | `content/profiles-privacy.md` |
| Likes, emoji reactions, up/down votes and view counts; fake accounts inflating votes, likes counted twice, counts going negative | `content/reactions-counters.md` |
| Block or mute a user, report harassment, doxxing or impersonation; blocked people must disappear at once and not be told | `content/report-block-users.md` |
| Follow users, followers counts, a home feed of people I follow, private accounts; slow feeds and celebrity posts | `content/social-follow-feeds.md` |
| Public tags and topic pages, merging duplicate tags with redirects, thin pages, the site search box and related articles | `content/tags-content-search.md` |
| Same article in Arabic and English: translation requests, machine draft and review, outdated translations, hreflang, switcher | `content/translation-workflow.md` |
| Long videos with adaptive quality (HLS), CDN delivery, members-only playback tokens, subtitles, watch progress, re-encodes | `content/video-streaming-hls.md` |

## Maps and location

| Situation | File |
|---|---|
| Address to map point, nearest branch or driver, distance for delivery fees, service area, swapped lat/lng | `maps/geocoding-distance.md` |
| Address autocomplete through a places provider: server proxy with session tokens, per-tenant budget, degraded manual entry, confirmed pin stored instead of provider text | `maps/address-autocomplete.md` |
| Dispatcher live map of drivers or vehicles and trip replay: viewport reads of latest positions, coalesced SSE hints, staleness, downsampled audited replay | `maps/live-tracking-map.md` |
| Public branch or store locator: nearest branches by point, open-now with after-midnight and Ramadan hours in the branch zone, no stored visitor location | `maps/store-locator-nearby.md` |

## Automotive (workshops, dealers, rentals)

| Situation | File |
|---|---|
| Car showroom sales: reserve a chassis with a deposit, importer price changes before delivery, trade-in, bank loan or in-house installments with cheques, deliver only when paid, release the lien | `automotive/car-sales-installments.md` |
| A workshop repairing cars paid by an insurer: approved amounts per line, depreciation and deductible the customer pays, supplementary approval for hidden damage, insurer paying less | `automotive/insurance-repair-claims.md` |
| Spare parts that fit which car model, year and engine, OEM numbers typed many ways, replaced part numbers, aftermarket equivalents, wrong part issued to a job | `automotive/parts-compatibility.md` |
| Remind customers their car is due for service by km or months, estimate when the car reaches the km, stop after a sale or a visit, recall campaigns | `automotive/service-reminders-mileage.md` |
| Car records by VIN or chassis number, plate changes and owners over time, odometer readings and rollback, the same car entered twice | `automotive/vehicle-history.md` |
| Workshop or service-centre job cards: estimate the customer approves, extra work found during repair, flat-rate labour, parts issued from the store to the job, release the car only when paid | `automotive/workshop-job-cards.md` |

## Construction and contracting

| Situation | File |
|---|---|
| Daily equipment hours from hour meters, hire billing with minimums, supplier invoice matching, fuel, charging owned equipment to projects | `construction/equipment-hours.md` |
| Bill the client by progress claims: claimed vs engineer-certified amounts, client deductions, one invoice and e-invoice per certificate | `construction/progress-invoices-certificates.md` |
| Construction project cost control: budget per cost code, commitments, actuals from the books, forecast at completion, margin, POC | `construction/project-costing-budget-actual.md` |
| Construction BOQ: items, units, quantities and rates, Excel import, frozen contract version, lump-sum vs remeasured, overruns | `construction/projects-boq.md` |
| Retention held and released at handover stages; bank letters of guarantee with expiry, extension, reduction and calling | `construction/retention-bonds.md` |
| Site engineer's daily report: manpower, equipment, progress, delays, photos, offline capture, approval, locked evidence | `construction/site-daily-reports.md` |
| Site asks for materials against budgeted quantities: approval, store transfer or purchase to site, issue to crews or subcontractors | `construction/site-material-requests.md` |
| Certify subcontractor progress claims: cumulative quantities, retention, advance recovery, back-charges, statutory deductions, posting to payables | `construction/subcontractor-progress-claims.md` |
| Price tenders we submit, and run sealed subcontractor bid packages: deadline, opening, comparison and award | `construction/tenders-bids.md` |
| Contract changes after signing: priced quantity additions and omissions, new rates, approval, incorporation into the BOQ, time extension | `construction/variation-orders.md` |

## Hotels and hospitality

| Situation | File |
|---|---|
| Selling rooms on Booking.com or Expedia through a channel manager, OTA bookings when the hotel is full, walking a guest | `hospitality/channel-manager-overbooking.md` |
| Front desk check-in, assigning room numbers, room not ready, check-out with an open balance, early departure | `hospitality/check-in-check-out.md` |
| Group blocks for conferences, weddings or tour groups, rooming lists, cutoff release, attrition, master bill | `hospitality/group-bookings.md` |
| Registering hotel guests' passports or national IDs, who may see them, the daily authority guest report, how long to keep scans | `hospitality/guest-registration-id.md` |
| Housekeeping room status board, attendants on phones, inspection, out-of-order rooms, daily cleaning lists | `hospitality/housekeeping.md` |
| Night audit: the hotel date did not change, posting room charges nightly, no-shows, end-of-day occupancy and revenue reports | `hospitality/night-audit.md` |
| Hotel reservations and the guest bill (folio): posting charges, company pays room and guest pays extras, correcting a wrong charge | `hospitality/reservations-folio.md` |
| Restaurant, bar or spa bill charged to the guest's room, room and name check, credit limit, charge after check-out | `hospitality/room-charge-pos.md` |
| Hotel rooms per night by room type, rate plans and seasons, stop sell and minimum stay, a room sold twice | `hospitality/room-inventory-rates.md` |
| Hotel service charge and VAT on room and restaurant bills, "++" vs inclusive prices, a tax rate change from a date | `hospitality/taxes-service-charge.md` |

## Insurance

| Situation | File |
|---|---|
| Insurance brokerage commission from insurers per line of business, on collected net premium, split with sub-agents, clawed back on cancellation, matching the insurer statement | `insurance/broker-commissions.md` |
| Insurer or TPA claims: register the loss, check cover on the loss date, reserves and payments, payment limits per adjuster, suspicious claims, recoveries, reopen | `insurance/claims-workflow.md` |
| Health insurer or TPA side: provider network and price lists, pre-approval requests, member eligibility, annual and category limits, waiting periods, approvals that expire | `insurance/medical-network-approvals.md` |
| Insurer side car accident claims: surveyor report and photos, depreciation by part and car age, deductible, underinsurance, total loss and salvage, supplementary damage | `insurance/motor-claims-surveys.md` |
| Insurance quote with an expiry, issuing the policy, premium with taxes, stamp duty and fees, cover start and end dates, the price changed after the quote | `insurance/policies-quotes.md` |
| Insurance premium paid in installments, grace and notice, cancelling the policy for non-payment, earned vs paid premium, a claim or total loss with unpaid installments | `insurance/premium-installments.md` |
| Change a policy mid-term (add driver, change car, raise sum insured), pro-rata premium, cancellation refund, renewal next year, back-dated changes | `insurance/renewals-endorsements.md` |
| Which risks we accept, load, refer or decline, loadings and no-claims discount, underwriter authority limits and the referral queue | `insurance/underwriting-rules.md` |

## Manufacturing

| Situation | File |
|---|---|
| Process manufacturing by weight: formulas, scaling to the tank size, assay-adjusted actives, weighing tolerances, yield, QA release of the batch | `manufacturing/batch-process-recipes.md` |
| Which finished batches used a supplier lot and who received them: multi-level genealogy, forward and backward trace, recall, mock recall drills | `manufacturing/lot-traceability-recall.md` |
| Preventive maintenance by calendar or running hours, breakdown work orders, meter readings, spare parts, downtime that reduces capacity | `manufacturing/maintenance-cmms.md` |
| What to make and buy for upcoming orders: MRP run, multi-level BOM explosion, lot sizes, lead times, planned orders and expedite messages | `manufacturing/material-requirements-planning.md` |
| Cost of a manufactured unit, WIP account, labour and overhead from confirmations, closing an order whose cost differs from plan, variances | `manufacturing/production-costing.md` |
| Production or work orders in a factory: release, issuing materials, backflush, partial receipts, over-production, cancelling after material went out | `manufacturing/production-orders.md` |
| Load vs capacity per machine and day, shifts including night shifts, holidays, Gantt moves, finite slots without overlap, breakdowns pushing the plan | `manufacturing/production-scheduling-capacity.md` |
| Inspecting produced batches before release, holding stock in quarantine, partial accept/reject, non-conformance reports and dispositions, CAPA | `manufacturing/quality-control-ncr.md` |
| Normal vs abnormal production scrap, sellable scrap, rework loops, by-products at NRV and splitting joint cost between co-products | `manufacturing/scrap-rework-byproducts.md` |
| Operators reporting good and scrap per step on tablets, offline shifts, night shifts, downtime, live production boards, OEE | `manufacturing/shop-floor-tracking.md` |
| Sending material to an outside workshop to be made or processed, stock held at the vendor, per-piece service cost, shortages at the vendor, toll processing | `manufacturing/subcontract-manufacturing.md` |
| Defining machines and lines, the steps a product goes through, setup vs run time, hourly machine and labour rates, routing versions | `manufacturing/work-centres-routing.md` |

## Pharmacy

| Situation | File |
|---|---|
| Controlled/narcotic drug register: every box in and out with prescription and patient, running balance, witness, daily count | `pharmacy/controlled-drugs-register.md` |
| Pharmacy counter: Rx-only drugs need a prescription and the pharmacist's check, partial and monthly repeat fills, delivery orders | `pharmacy/dispensing.md` |
| Drug list with active ingredients, finding exact substitutes, printed box price vs new price, importing a drug database | `pharmacy/drug-catalog-substitutes.md` |
| Returning expired or short-dated medicines to the distributor: return window, credit percentage, partial acceptance, credit note | `pharmacy/expiry-returns-to-supplier.md` |
| Insured customer at the pharmacy: copay at the counter, covered vs not covered drugs, contract discount, monthly limits, claims | `pharmacy/insurance-copay.md` |
| Warn about drug interactions, allergies and duplicate ingredients from a licensed source, with pharmacist overrides and reasons | `pharmacy/interaction-warnings.md` |
| Distributor bonus (10+1, free goods): receiving paid plus bonus units, real unit cost, missing bonus, returns with bonus | `pharmacy/purchase-bonus-items.md` |
| Selling strips or single ampoules from a box: strip price from the box price, box-first pricing, non-splittable packs | `pharmacy/strip-box-unit-sales.md` |

## Retail and branches

| Situation | File |
|---|---|
| Different prices per branch or area, scheduled price changes, bulk rises, branch managers setting prices | `retail/branch-pricing.md` |
| Closing the day: X and Z reports, Z numbers, reprints, late offline sales after the Z | `retail/cashier-shift-z-report.md` |
| Regular customers buy on account at the shop: credit limit, pay at any branch, statement, freeze, charge notifications | `retail/customer-credit-ledger.md` |
| Customer pays a deposit and the shop holds the goods until the rest is paid; part payments, cancel, expiry | `retail/layaway-deposits.md` |
| Offers applied at the till: multi-buy, mix and match, time and branch windows, member prices, returns of promo items | `retail/pos-promotions.md` |
| Customer returns or swaps goods at the shop counter: by receipt, refund to the original tender, exchange difference | `retail/pos-returns-exchanges.md` |
| Shop or supermarket cashier: scan barcodes, split cash and card, park a basket, close the sale with stock and drawer | `retail/pos-sale-flow.md` |
| Cashier changes a price or gives a manual discount: limits per role, manager PIN, below-cost guard, override report | `retail/price-override-permissions.md` |
| Items sold by weight: scale labels with barcodes starting with 2, weight or price in the barcode, stock in grams | `retail/weighted-barcode-items.md` |

## Travel and tours

| Situation | File |
|---|---|
| Partner travel agencies booking on credit with a limit, net or commissionable prices, commission earned after travel and reversed on cancel | `travel/agent-b2b-commission.md` |
| Tour operator hotel allotments and contracts: release days, season net rates, child policy, gala dinners, markup, selling on request | `travel/allotments-pricing.md` |
| Hajj or Umrah programmes: quota, pilgrim files and passports, mahram and family rooming in Makkah and Madinah, visa status | `travel/hajj-umrah-groups.md` |
| Booking hotels, transfers and cruises with suppliers for a customer's trip, on request vs confirmed, supplier API timeouts, vouchers | `travel/supplier-bookings.md` |
| Supplier cancellation deadlines and penalties, "free until 18:00 hotel time", unpaid options to cancel in time, disputed penalty invoices | `travel/supplier-cancellation-penalties.md` |
| Selling tour packages with fixed departure dates, seats and rooms, prices by room occupancy and child age, deposits and minimum group size | `travel/tour-packages-departures.md` |
| Sending passenger lists and rooming lists to airlines, buses and hotels, last-minute changes, which fields each supplier sees | `travel/traveller-manifests.md` |
| Handling customers' visa applications: document checklist per embassy, appointments, tracking passports held by the agency, refusals | `travel/visa-documents.md` |

## Field service and maintenance

| Situation | File |
|---|---|
| Walk-in phone, laptop or appliance repair: receiving the device, accessories and photos, lock code, diagnosis fee, estimate approval, pickup, uncollected devices | `field-service/repair-shop-intake.md` |
| Annual maintenance contracts: covered assets, contract types, preventive visits, breakdown-call limits, parts caps, exclusions, renewals | `field-service/service-contracts-amc.md` |
| The technician's end-of-visit report: work done, parts, photos, customer signature, refusal or absent customer, signing by link, PDF on WhatsApp | `field-service/service-reports-signature.md` |
| Contracts promising on-site arrival or fix times: when clocks start and stop, GPS-verified arrival, customer-caused pauses, compliance reports, penalties | `field-service/sla-response-times.md` |
| Planning technicians' days: customer visit windows, zone capacity, skills and certificates, travel time, leave, urgent jobs, double-booking | `field-service/technician-scheduling.md` |
| Spare parts carried in technicians' vans: use at the site offline, negative van stock, refills from the store, returns, van counts, custody shortages | `field-service/van-stock-parts.md` |
| Deciding if a call is free under manufacturer or workmanship warranty, exclusions, then claiming labour and parts back from the brand | `field-service/warranty-claims.md` |
| Field service companies opening work orders from calls, dispatching technicians, the app sending on-the-way and arrived offline, second visits | `field-service/work-orders-dispatch.md` |

## Memberships (gyms, clubs)

| Situation | File |
|---|---|
| Members entering through a turnstile, card, QR, fingerprint or reception; expired or frozen members, passing the card back, gate working offline | `memberships/access-check-in.md` |
| Gym or studio group classes with limited spots, booking windows, waitlist, late cancellation and no-show penalties, attendance, cancelled classes | `memberships/class-bookings.md` |
| Renting padel, tennis or football courts by the hour with peak prices, member and guest prices, lights fee, players splitting, fixed weekly bookings | `memberships/court-rentals.md` |
| One subscription for a family: primary plus spouse and children, prices per relation, age limits, adding or removing members mid-term | `memberships/family-memberships.md` |
| Gym or club memberships with start and end dates, freezing for travel or injury, freeze limits, early return from a freeze, upgrading mid-term | `memberships/plans-freezes.md` |
| Renewals paid in cash or InstaPay at reception, reminders before expiry, grace days, early or late renewal start, deposits and balances | `memberships/renewal-dunning.md` |
| Salon or spa visits with several services by different staff, commission per service, discounts split across lines, tips, product sales, payouts | `memberships/salon-services-commissions.md` |
| Prepaid packs of sessions or visits, which pack is used first, expiry, refunding a credit for a cancelled session, unused-part refunds | `memberships/session-credit-packages.md` |
| Kids' football, swimming or martial-arts academies: groups by age and level, monthly fees, sibling discount, make-up sessions, cancellations | `memberships/sports-academies.md` |
| Personal-training packages with one trainer, booking and confirming sessions, trainer paid per delivered session, trainer leaving mid-package | `memberships/training-packages-sessions.md` |

## Gulf and MENA

| Situation | File |
|---|---|
| Gulf customers' phone numbers (Saudi, UAE, Kuwait, Qatar, Bahrain, Oman) and national ID or iqama formats | `mena/gulf-phone-id-formats.md` |
| Opening the product in Saudi, UAE or other Gulf countries: currency decimals, tax per entity, digits per country, zones, weekends, addresses | `mena/multi-country-localisation.md` |
| Saudi 15% VAT on invoices: tax vs simplified invoice, inclusive prices, zero-rated and exempt lines, VAT number, foreign currency | `mena/saudi-vat.md` |
| Integrate with ZATCA Fatoora: onboarding, clearance of B2B invoices, reporting simplified invoices in 24 hours, QR, hash chain | `mena/saudi-zatca-e-invoicing.md` |
| UAE 5% VAT invoices: TRN, full vs simplified tax invoice, VAT in AED for foreign currency, reverse charge, coming e-invoicing via ASP | `mena/uae-vat.md` |

## Procurement

| Situation | File |
|---|---|
| Approval limits per role for purchase orders, split orders to stay under a limit, buyer approving his own PO | `procurement/approval-limits.md` |
| Supplier or service contracts: approval, signing, terms, auto-renewal notice deadlines, framework caps | `procurement/contract-lifecycle.md` |
| Employees request purchases, manager approves, buyer turns approved requests into purchase orders without ordering twice | `procurement/purchase-requisitions.md` |
| Our purchasing asks suppliers for quotes or runs a sealed tender with an opening committee and awards | `procurement/rfq-tendering.md` |
| Pay a supplier bill only when it matches the purchase order and what was received, within tolerance | `procurement/three-way-match.md` |
| Supplier list, approving and blocking suppliers, bank-account change fraud, employees related to suppliers | `procurement/vendor-management.md` |

## Projects and tasks

| Situation | File |
|---|---|
| Company laptops, phones and tools handed to employees, custody receipts, returns at clearance | `projects/asset-custody-tracking.md` |
| Controlled policies and procedures: approval, one effective version, read-and-acknowledge, periodic review | `projects/document-management.md` |
| Sending a document for electronic signature by several signers with OTP, audit trail and final PDF | `projects/e-signature.md` |
| Gantt plans with dependencies and lag, working days, auto-push, cycles and critical path | `projects/gantt-dependencies.md` |
| Employees request things from internal teams through typed forms with approvals, fulfilment tasks and SLA | `projects/internal-request-forms.md` |
| Booking meeting rooms without overlaps, weekly meetings, no-show release, approval rooms | `projects/meeting-rooms.md` |
| Fixed-price projects billed in milestones after client acceptance, advance recovery and retention | `projects/milestone-billing.md` |
| Allocating people to projects by percent, capacity with holidays and leave, over-allocation | `projects/resource-planning.md` |
| Projects with members and tasks on a board, task keys, WIP limits, client-visible tasks | `projects/tasks-boards.md` |
| Timers on tasks and billing clients from tracked hours with rounding, caps and retainers | `projects/time-tracking-billing.md` |
| Pre-registering visitors, QR invites, kiosk or reception check-in, watchlist, who is on site | `projects/visitor-management.md` |

## Agriculture

| Situation | File |
|---|---|
| Farm crop cycles: plots in feddan and qirat, no overlapping cycles, field operations with inputs from the store, harvest blocked inside the spray interval, corrections as new rows | `agriculture/crop-cycles.md` |
| Seeds and fertiliser on credit to farmers: limit by contracted area, guarded issue, recovery from crop settlements oldest first with a cap, season roll-over | `agriculture/farmer-input-credit.md` |
| Livestock and poultry records: append-only events for births, deaths, sales and treatments, head count never negative, withdrawal periods block milk and slaughter sales | `agriculture/livestock.md` |
| Weighbridge tickets for crop trading: readings from the indicator, net weight, moisture and impurity deductions, price per tonne or ardeb, void and replace instead of editing | `agriculture/weighbridge-trading.md` |

## Government services

| Situation | File |
|---|---|
| Service hall queue: ticket numbers per branch, service and day from an atomic counter, counters call next without collisions, priority interleave, closing cut-off | `government/branch-queue-management.md` |
| Citizen complaints for a government body: tracking number plus token, identity hidden from the department, the accused employee and managers cannot see it, statutory reply deadline | `government/citizen-complaints.md` |
| Online government-style service applications: state machine, fees frozen at submit and paid before review, every decision with a reason code and legal reference, appeals | `government/e-service-applications-fees.md` |
| Licence and permit register: renewal terms that continue from the old expiry, late penalties from dated rows, suspension and revocation, public QR verification | `government/licences-permits-renewals.md` |

## Legal practice

| Situation | File |
|---|---|
| Law firm matters and case files: per-matter access for the team only, conflict check before opening, privileged documents with logged access, powers of attorney | `legal/case-management.md` |
| Law firm holding client money: separate trust ledger per client and matter, never use one client's money for another, fees only after invoicing, monthly three-way reconciliation | `legal/client-trust-accounts.md` |
| Court sessions and legal deadlines: record each hearing outcome, compute appeal deadlines from confirmed rule rows and the court calendar, escalate until filed | `legal/court-sessions-deadlines.md` |
| Billing legal fees: fixed stages, retainers, hourly time, success fee on what is collected, court fees passed through at cost, nothing billed twice | `legal/legal-billing.md` |

## Nonprofits and donations

| Situation | File |
|---|---|
| Charity case files for families in need: research visits, committee approval, re-assessment, who may read a case, audited access, nothing identifying in messages or exports | `nonprofit/beneficiary-cases.md` |
| Handing out food boxes, Ramadan bags or Eid meat to approved households: stock through the ledger, one collection per household per round, vouchers, offline points | `nonprofit/in-kind-distribution.md` |
| Monthly or weekly donations by card, Fawry, standing order or collector: one charge per period, no back-charging missed months, receipts, donor cancels | `nonprofit/recurring-donations.md` |
| Donors sponsoring a specific orphan, student or family monthly: no over-sponsoring, stipend from the fund, lapses and endings, minimal child profile for sponsors | `nonprofit/sponsorships.md` |
| Charity collecting zakat, sadaqa and campaign donations: keep each fund separate, spend only on allowed uses, no zakat for admin costs, campaign targets | `nonprofit/zakat-campaigns.md` |

## IoT and devices

| Situation | File |
|---|---|
| Sending commands and OTA firmware to devices: acknowledged commands with expiry, superseding setpoints, late results, signed staged firmware rollouts | `iot/device-commands-ota.md` |
| Registering and provisioning IoT devices: per-device revocable credentials, MQTT broker auth and topic ACL, claim codes, transfer and revocation | `iot/device-registry-provisioning.md` |
| GPS trackers and geofences: band plus two-fix hysteresis, enter, exit and dwell events, device-time order, retention and audited location history | `iot/gps-geofences.md` |
| Ingesting device telemetry: batched validated samples, idempotent by device and timestamp, time-partitioned storage, forward-only latest values | `iot/telemetry-ingest.md` |
| Threshold alerts on device readings: trigger and clear values with hysteresis, hold durations, one open alert per rule and series, no-data alerts, notification caps | `iot/threshold-alerts.md` |

## Utilities and metering

| Situation | File |
|---|---|
| Field collectors taking cash at the door: issued receipt ranges, offline sync, collector cash ledger reconciled to the piaster, handovers and shortages | `utilities/field-collectors.md` |
| ISP or internet package subscriptions with data quotas: RADIUS accounting counters, forward-only usage deltas, throttling on quota end, renewals and CoA | `utilities/isp-subscriptions-quota.md` |
| Meter readings and tiered utility tariffs: forward-only readings, rollover and replacement rows, suspect jumps, dated tier rows confirmed with the regulator | `utilities/meter-readings-tariffs.md` |
| Postpaid utility or service accounts billed on a cycle: half-open statement periods, cut-off instant, numbered statements, reruns, late fees and disconnection notices | `utilities/postpaid-billing-cycles.md` |
| Prepaid recharge vouchers or scratch-card PINs: batch generation, hashed PINs, one atomic redemption, blocking stolen serial ranges, brute-force limits | `utilities/prepaid-recharge-vouchers.md` |
