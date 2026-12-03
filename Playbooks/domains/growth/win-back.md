# Win-back of lapsed customers

- **Situation:** "customers who haven't ordered in 3 months", "وحشتنا" messages with a comeback coupon, subscribers who cancelled, how long to keep emailing people who never open, "the coupon went to someone who ordered yesterday", "did the win-back campaign bring anything or would they have come back anyway?".
- **Skip when:** carts left in the last hours or days (`domains/commerce/abandoned-cart-recovery.md`); failed renewal payments (`domains/billing/dunning.md`); a marketing tool owns segments and flows and we only sync customers to it. Journey mechanics (enrolment, steps, caps, exits): `domains/growth/lifecycle-messaging.md`.
- **Decision:** "lapsed" is computed nightly per customer from paid orders (no paid order for the longer of 60 days and three times the customer's own usual gap, capped at a year), and each newly lapsed customer is enrolled in the `WinBack` journey or, for a stable 10% chosen by hash, recorded in a holdout that receives nothing; the incentive is a single-use coupon bound to the customer and created only when its step sends; the journey exits on any paid order, and lift is reported as the difference in return rate and revenue between treated and holdout from business tables. Customers with no click, order or sign-in for 180 days are moved out of marketing email (sunset). Windows, holdout size and incentive are defaults when the project has none; the owner's offer and segments win. Consent, the tenant filter and measuring against a holdout are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One reminder to customers inactive for a fixed number of days, no incentive |
| Standard | Personal lapse windows, incentive coupons, holdout measurement, sunset policy |
| Advanced | Value-based offers, SaaS cancellation win-back with reasons, several channels by customer preference |

## Rules

### Minimum — always, never cut

- Lapse comes from paid orders (`Orders.PaidAt`), never from logins or client events; refunded orders do not count as a purchase.
- Win-back messages are marketing: consent per channel, quiet hours and frequency caps apply (`domains/messaging/consent-quiet-hours.md`, `domains/growth/lifecycle-messaging.md`).
- Excluded at selection and again at send: customers with an open complaint, an open refund or chargeback, a blocked or deleted account, or a paid order since selection.
- One win-back enrolment per customer per 90 days (`ReEntryDays`), checked by the insert itself.
- Every selection, enrolment and coupon is tenant-scoped; one store never targets another store's customers.

### Standard — adds

- Personal window: `LapseDays = LEAST(365, GREATEST(60, 3 × MedianGapDays))` from a `CustomerStats` row maintained when an order is paid, so a customer who buys once a year is not nagged at day 60.
- Holdout: `sha256(JourneyKey:CustomerId)` bucket below 10% → `Holdout` row, no messages; the same customer is always in the same group across runs.
- Incentive: created when the incentive step sends, single use, bound to the customer id, expiring in 14 days (`domains/billing/coupons.md`); at most one win-back incentive per customer per 12 months. A forwarded code fails for anyone else.
- Lift report per cohort (selection week, Cairo): return rate and revenue in the 30 days after selection, treated minus holdout, with the coupon cost subtracted; no "revenue from win-back" figure without the holdout comparison.
- Sunset: marketing email stops for customers with no click, order or sign-in in 180 days, after one last "do you want to keep hearing from us?" message; opens alone do not count as engagement, because privacy features in mail apps (Apple Mail) open messages automatically. Transactional email is unaffected.

### Advanced — adds

- Offer by value: customers whose past orders had low margin or high returns get no discount, only a reminder.
- SaaS: cancelled tenants enter win-back 30 days after cancellation, with the stored cancel reason choosing the message ("missing feature X, now released"); reactivation restores the old data per `domains/saas/tenant-offboarding.md`.
- Channel by customer: the channel with the customer's last click or order first, others only per the journey's fallback.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer selected on Sunday night, orders Monday morning before step 1 | The send-time re-check finds the paid order; enrolment `Exited` (`Converted`); no message, no coupon |
| Win-back coupon used by another customer | Refused by the coupon rules (bound to the customer): `409 COUPON_UNAVAILABLE` |
| Customer who buys school uniforms every September | Median gap about 365 days: lapse window 365, not 60; no message in November |
| Customer lapses again 50 days after the last win-back | Not re-enrolled (90-day re-entry); after 90 days a reminder is allowed, but no incentive within 12 months |
| Customer with an open chargeback | Excluded at selection and at send |
| Weekly run repeated for the same customers | The same hash puts each customer in the same group; existing enrolments block duplicates |
| Customer opened every email (as reported) but never clicked or bought in 200 days | Counts as unengaged: sunset message, then no marketing email |
| Customer withdrew email marketing consent | Not enrolled on email; other channels only with their own consent |
| Selection for tenant A includes a customer id from tenant B (bad join) | Impossible by construction: every join is on `TenantId` as well; tests assert it |
| Data at 100×: 2M customers, nightly selection | One query over `CustomerStats` with index `(TenantId, LastPaidAt)`, no scan of orders; enrolments inserted in one statement per tenant batch |
| Twice / parallel: the nightly job runs twice | Each run takes `pg_advisory_xact_lock` on `WinBack:<TenantId>` before the insert, so a parallel run waits and its `NOT EXISTS` then sees the first run's rows; the partial unique index on `Active` rows is the backstop (it does not cover `Holdout` rows): one row per customer |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const SelectLapsed = (TenantId: string, Now: Date) => Db.execute<{ SubjectId: string; Status: string }>(sql`
  INSERT INTO "JourneyEnrollments" ("TenantId", "SubjectId", "JourneyKey", "Version", "Status", "Step", "NextStepAt")
  SELECT S."TenantId", S."CustomerId", 'WinBack', 2,
         CASE WHEN (get_byte(H.D, 0) * 256 + get_byte(H.D, 1)) % 100 < 10 THEN 'Holdout' ELSE 'Active' END,
         0, ${Now.toISOString()}::timestamptz
  FROM "CustomerStats" S
  CROSS JOIN LATERAL (SELECT sha256(convert_to('WinBack:' || S."CustomerId"::text, 'UTF8')) AS D) H
  JOIN "Customers" C ON C."TenantId" = S."TenantId" AND C."Id" = S."CustomerId" AND C."Status" = 'Active'
  WHERE S."TenantId" = ${TenantId}::uuid
    AND S."LastPaidAt" < ${Now.toISOString()}::timestamptz - make_interval(days => LEAST(365, GREATEST(60, 3 * COALESCE(S."MedianGapDays", 20))))
    AND S."LastPaidAt" >= ${Now.toISOString()}::timestamptz - interval '2 years'
    AND NOT EXISTS (SELECT 1 FROM "JourneyEnrollments" E WHERE E."TenantId" = S."TenantId" AND E."SubjectId" = S."CustomerId"
      AND E."JourneyKey" = 'WinBack' AND E."EnrolledAt" > ${Now.toISOString()}::timestamptz - interval '90 days')
    AND NOT EXISTS (SELECT 1 FROM "Complaints" X WHERE X."TenantId" = S."TenantId" AND X."CustomerId" = S."CustomerId" AND X."ClosedAt" IS NULL)
    AND NOT EXISTS (SELECT 1 FROM "Chargebacks" B WHERE B."TenantId" = S."TenantId" AND B."CustomerId" = S."CustomerId" AND B."Status" = 'Open')
  ON CONFLICT DO NOTHING
  RETURNING "SubjectId", "Status"`)

export const WinBackLift = (TenantId: string, From: string, To: string) => Db.execute<{ Group: string; Customers: number; Returned: number; RevenueMinor: string }>(sql`
  SELECT CASE WHEN E."Status" = 'Holdout' THEN 'Holdout' ELSE 'Treated' END AS "Group", count(*)::int AS "Customers",
         (count(*) FILTER (WHERE O."Paid" > 0))::int AS "Returned",
         COALESCE(sum(O."RevenueMinor"), 0)::text AS "RevenueMinor"
  FROM "JourneyEnrollments" E
  LEFT JOIN LATERAL (
    SELECT count(*) AS "Paid", sum(R."TotalMinor") AS "RevenueMinor" FROM "Orders" R
    WHERE R."TenantId" = E."TenantId" AND R."CustomerId" = E."SubjectId" AND R."PaidAt" >= E."EnrolledAt" AND R."PaidAt" < E."EnrolledAt" + interval '30 days'
  ) O ON true
  WHERE E."TenantId" = ${TenantId}::uuid AND E."JourneyKey" = 'WinBack' AND E."Status" IN ('Active', 'Completed', 'Exited', 'Holdout')
    AND E."EnrolledAt" >= ((${From}::date)::timestamp AT TIME ZONE 'Africa/Cairo') AND E."EnrolledAt" < ((${To}::date)::timestamp AT TIME ZONE 'Africa/Cairo')
  GROUP BY 1`)
```

`CustomerStats` is updated in the transaction that marks an order paid (last paid time, order count, median gap over the last 10 orders); refunds recompute it. Customers with one order use the 20-day default gap, so they lapse at 60 days. `JourneyEnrollments` has `EnrolledAt` defaulting to `now()`; the partial unique index on active rows plus the `NOT EXISTS` make reruns harmless. Treated groups' revenue includes coupon orders; subtract coupon cost from `CouponRedemptions` in the report. `SelectLapsed` runs in a transaction after `SELECT pg_advisory_xact_lock(hashtextextended('WinBack:' || $TenantId, 0))`; `WinBackLift` takes `From` and `To` validated at most 366 days apart. Both statements were run on PostgreSQL 16: on 10,000 seeded customers lapsed 100 days the holdout share was about 10% (1,039), a yearly buyer lapsed 100 days was not selected, and a second run inserted nothing.

## Verify

- [ ] `[M]` A customer who pays after selection receives no win-back message.
- [ ] `[M]` Rerunning the nightly selection inserts no new rows.
- [ ] `[S]` The holdout group is the same customers on two consecutive runs and receives no messages.
- [ ] `[S]` A yearly buyer is not selected at day 60.
- [ ] `[S]` The win-back coupon fails for any other customer.
- [ ] `[S]` Customers with no click, order or sign-in in 180 days get the sunset message once and then no marketing email.
- [ ] `[A]` Low-margin customers receive the reminder without a discount.

## Pitfalls

- **Reporting all revenue from win-back recipients as campaign revenue** → most would have returned anyway → holdout comparison.
- **One fixed "90 days inactive" rule** → yearly buyers nagged, weekly buyers caught too late → personal window.
- **Generic coupon codes in the message** → shared on coupon sites → single-use code bound to the customer.
- **Counting opens for engagement** → privacy-protected mailboxes look engaged forever, reputation suffers → clicks, orders, sign-ins.

## Related

`domains/growth/lifecycle-messaging.md` · `domains/billing/coupons.md` · `domains/messaging/consent-quiet-hours.md` · `domains/commerce/abandoned-cart-recovery.md` · `domains/saas/tenant-offboarding.md` · `domains/growth/experiments-ab-tests.md` · `domains/crm/customer-segments.md`
