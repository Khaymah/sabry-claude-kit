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

## Egypt essentials (national ID, phones, addresses, Arabic text)

| Situation | File |
|---|---|
| 14-digit Egyptian national ID: validate, get birth date, gender and governorate, store and mask | `egypt/national-id.md` |
| Egyptian phone numbers: one format, duplicates, landlines, OTP target, changing the number | `egypt/phone-numbers.md` |
| Governorate and city pickers, Arabic and English names, landmarks, importing free-text addresses | `egypt/addresses-governorates.md` |
| "أحمد" vs "احمد" duplicates: full Arabic normalisation for search and unique names | `egypt/arabic-text-search.md` |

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

## Support and helpdesk

| Situation | File |
|---|---|
| Support tickets from web, email and WhatsApp, internal notes, assignment, SLA, reopen and merge | `support/helpdesk-tickets.md` |

## Growth (referrals, loyalty games)

| Situation | File |
|---|---|
| Invite-a-friend rewards, referral codes, affiliate links and commission, self-referral fraud | `growth/referrals-affiliates.md` |
| Badges, daily streaks, XP and levels, weekly leaderboards (points that buy discounts: loyalty-points) | `growth/gamification-badges.md` |

## Content (CMS, forms, user posts)

| Situation | File |
|---|---|
| Admins build their own forms or surveys, conditional questions, response limits, results that survive edits | `content/surveys-forms.md` |
| Blog or articles: drafts, preview, scheduled publishing, Arabic slugs, old links redirect | `content/cms-publishing.md` |
| Users report comments or posts, auto-hide after reports, new-account spam, bans and appeals | `content/ugc-moderation.md` |
| Share files or folders with people or by link, expiry and password, revoke, access after moving a file | `content/file-sharing.md` |

## Maps and location

| Situation | File |
|---|---|
| Address to map point, nearest branch or driver, distance for delivery fees, service area, swapped lat/lng | `maps/geocoding-distance.md` |
