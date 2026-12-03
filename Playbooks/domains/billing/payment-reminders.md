# Invoice payment reminders

- **Situation:** reminding customers to pay issued invoices before and after the due date, "فكّر العميل بالفاتورة", "العميل ما دفعش الفاتورة", overdue notices by WhatsApp, SMS or email with a pay link, a final notice before stopping service, "the customer got a reminder after he paid", "he got five messages in one day".
- **Skip when:** an automatic card renewal failed and must be retried (`domains/billing/dunning.md`); reminders on tasks or tickets (`backend/workflows/reminders-escalations.md`); gym renewals at reception (`domains/memberships/renewal-dunning.md`).
- **Decision:** reminders are a per-tenant ladder of day offsets from the invoice's `DueDate` (a Cairo calendar date); a daily job claims each `(TenantId, InvoiceId, StepNo, ForDueDate)` once through a unique `InvoiceReminders` row, then enqueues one digest per customer with open claims and sends, after commit, one message per customer per day that lists only invoices still `issued` with `OpenMinor > 0` when the message is built, each with its current open amount and a pay link. Offsets, channels, send hour and codes are defaults when the project has none; the owner's ladder and existing code win, while claim-once, re-reading at send time and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few B2B invoices a month, one reminder on the due date, staff can send one by hand |
| Standard | A ladder before and after due, digests per customer, pauses for disputes or promises to pay |
| Advanced | Ladders per customer segment, promise-to-pay tracking, reminder effectiveness reports, escalation to a collector |

## Rules

### Minimum — always, never cut

- Only `issued` invoices with `OpenMinor > 0` get reminders; drafts, voided and fully credited invoices never do. The open amount is the receivables one (`domains/accounting/accounts-receivable.md`), never `TotalMinor`.
- Claim, enqueue, then send: insert `InvoiceReminders` rows `Claimed` (`ON CONFLICT DO NOTHING`), then enqueue one digest job per customer that has any `Claimed` row (`EnqueueMany`, `backend/reliability/background-jobs.md`); the message provider is called after commit. The daily run is retried on failure, so a claim whose enqueue was lost is picked up by the next run.
- The send job re-reads each invoice with the tenant filter just before building the message; one that was paid, voided or moved to another due date since the claim is marked `Skipped` and left out.
- The amount in the message is the open amount at build time, formatted from integer piasters (`backend/data/money.md`); the pay link reads the invoice's open amount when clicked (`domains/payments-egypt/payment-links.md`), never an amount baked into the URL.
- "Send reminder now" loads the invoice by `Id` and the caller's `TenantId`; a foreign id is `404 INVOICE_NOT_FOUND`. It is limited to one per invoice per 24 hours → `429 REMINDER_TOO_SOON` with `Retry-After`.

### Standard — adds

- Default ladder: −3, 0, +3, +7 and +14 days from `DueDate`; step +14 is the final notice and creates a staff follow-up task. At most 8 steps, offsets between −30 and +90 days, validated at the edge → `400 VALIDATION_FAILED`.
- The job runs once a day per tenant at the tenant's send hour (default 10:00 Africa/Cairo, never between 21:00 and 09:00), with "today" taken in the tenant's zone (`backend/data/time-zones.md`).
- Catch-up after downtime sends only the highest due step per invoice within the last 2 days; lower steps are never sent late in a burst.
- One message per customer per day: invoices claimed the same day for one customer go in a single digest (job `DedupeKey` = `reminders:<CustomerId>:<Day>`).
- `RemindersPausedUntil` on the invoice (dispute, promise to pay, payment plan) stops its ladder until that date; setting it needs the collections permission and is audited (`backend/data/audit-log.md`).
- A changed `DueDate` re-keys the ladder through `ForDueDate`; claims for the old date never fire again.
- Channel per customer preference (`backend/workflows/notification-preferences.md`); a failed WhatsApp send falls back to email once and the failure is stored, never retried forever.
- Late fees or interest are never added by the reminder job; they need the owner's written rule and their lawyer's confirmation, and they are a new invoice or line, not an edit (`domains/billing/vat-egypt.md`).

### Advanced — adds

- Ladders per segment (government, enterprise, retail) chosen by a customer field; promise-to-pay entries set the pause and alert when the promised date passes unpaid.
- Report per step: invoices reminded, paid within 7 days, amount recovered.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer pays 5 minutes before the send job builds the message | Invoice re-read: `OpenMinor = 0`, row `Skipped`, nothing sent |
| Partial payment of 400.00 on a 1,000.00 invoice | Next reminder shows 600.00 open; the ladder continues |
| Due date moved from 1 to 15 March after the +3 reminder was claimed | Old claims stay as history; the ladder restarts from 15 March with `ForDueDate = 15 March` |
| Job down for 3 days, invoice now at +3 and +7 is not yet due | Only step +3 is sent once; step 0 is not sent late |
| Customer has 12 overdue invoices | One digest listing 12 invoices and the total open, not 12 messages |
| Invoice disputed, `RemindersPausedUntil` = 30 April | No reminders until 1 May; then the highest step dated within the last 2 days, else the next step on its own date (steps missed during the pause are not replayed) |
| Invoice voided or fully credited after a reminder | Next run finds `Status` ≠ `issued` or `OpenMinor = 0`; nothing more is sent |
| Staff presses "send now" on another tenant's invoice id | `404 INVOICE_NOT_FOUND`; nothing claimed or sent |
| Staff presses "send now" twice within an hour | Second → `429 REMINDER_TOO_SOON` with `Retry-After` |
| Due date 31 March, offset −3, run at 00:30 Cairo on 28 March | "Today" is the Cairo date 28 March: the −3 step is due; never a UTC date one day off |
| Data at 100×: 300k open invoices, 40k reminders a day | Per step, claim reads a `DueDate` range on the partial index `Invoices (TenantId, DueDate) WHERE "Status" = 'issued' AND "OpenMinor" > 0`, 1,000 rows per batch; digests read the partial index on `Claimed` rows; sends go through the queue at the provider's rate limit |
| Twice / parallel: two job instances run the same day | Unique `(TenantId, InvoiceId, StepNo, ForDueDate)`: the second claims nothing; the digest's `DedupeKey` `reminders:<CustomerId>:<Day>` stops a second message; a row claimed after that day's digest went out rides in the next day's |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const InvoiceReminders = pgTable("InvoiceReminders", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  TenantId: uuid("TenantId").notNull(),
  InvoiceId: uuid("InvoiceId").notNull(),
  CustomerId: uuid("CustomerId").notNull(),
  StepNo: integer("StepNo").notNull(),
  ForDueDate: date("ForDueDate").notNull(),
  Status: text("Status").notNull(),
}, (T) => [
  uniqueIndex("InvoiceRemindersOnce").on(T.TenantId, T.InvoiceId, T.StepNo, T.ForDueDate),
  index("InvoiceRemindersOpen").on(T.TenantId, T.CustomerId).where(sql`"Status" = 'Claimed'`),
])

export async function ClaimDueReminders(Tx: TTx, TenantId: string, Today: string) {
  const Claimed = await Tx.execute(sql`
    INSERT INTO "InvoiceReminders" ("TenantId", "InvoiceId", "CustomerId", "StepNo", "ForDueDate", "Status")
    SELECT DISTINCT ON (I."Id") I."TenantId", I."Id", I."CustomerId", S."StepNo", I."DueDate", 'Claimed'
    FROM "ReminderSteps" S
    JOIN "Invoices" I ON I."TenantId" = S."TenantId"
    WHERE S."TenantId" = ${TenantId} AND I."Status" = 'issued' AND I."OpenMinor" > 0
      AND I."DueDate" BETWEEN ${Today}::date - S."OffsetDays" - 2 AND ${Today}::date - S."OffsetDays"
      AND (I."RemindersPausedUntil" IS NULL OR I."RemindersPausedUntil" < ${Today}::date)
      AND NOT EXISTS (SELECT 1 FROM "InvoiceReminders" R WHERE R."TenantId" = I."TenantId"
        AND R."InvoiceId" = I."Id" AND R."ForDueDate" = I."DueDate" AND R."StepNo" >= S."StepNo")
    ORDER BY I."Id", S."StepNo" DESC
    LIMIT 1000
    ON CONFLICT DO NOTHING
    RETURNING "Id"`)
  return Claimed.length
}

export async function EnqueueDigests(Tx: TTx, TenantId: string, Today: string) {
  const Rows = await Tx.execute<{ CustomerId: string }>(sql`
    SELECT DISTINCT "CustomerId" FROM "InvoiceReminders" WHERE "TenantId" = ${TenantId} AND "Status" = 'Claimed'`)
  await EnqueueMany(Tx, TenantId, Rows.map((R: { CustomerId: string }) => ({
    Name: "SendInvoiceReminders", Data: { CustomerId: R.CustomerId, Day: Today }, DedupeKey: `reminders:${R.CustomerId}:${Today}`,
  })))
}
```

The daily run loops `ClaimDueReminders` (one transaction per batch) while a batch returns 1,000 rows, then calls `EnqueueDigests` once. The `DedupeKey` carries the day, so it never blocks the next day's digest. `SendInvoiceReminders` loads all of the customer's `Claimed` rows, re-reads their invoices with `TenantId`, `Status = 'issued'`, `OpenMinor > 0` and `DueDate = ForDueDate`, marks the rest `Skipped`, sends one message and marks the rows `Sent`.

## Verify

- [ ] `[M]` An invoice paid before the send job runs gets no message; its claim ends `Skipped`.
- [ ] `[M]` "Send now" on another tenant's invoice returns `404`; twice in an hour returns `429`.
- [ ] `[S]` Running the daily job twice, or in two processes, sends one digest per customer.
- [ ] `[S]` After 3 days of downtime only the highest due step goes out.
- [ ] `[S]` Moving the due date restarts the ladder; pausing stops it until the pause date.

## Pitfalls

- **Amount copied into the reminder at claim time** → customer told to pay what he already paid → build the message from the invoice at send time.
- **One message per invoice** → a customer with ten invoices gets ten WhatsApps → daily digest per customer.
- **`DueDate` compared with a UTC `now()`** → reminders a day early or late around midnight Cairo → tenant-zone "today".
- **Replaying every missed step after an outage** → bursts of stale reminders → highest due step only.

## Related

`domains/accounting/accounts-receivable.md` · `domains/accounting/customer-statements.md` · `domains/payments-egypt/payment-links.md` · `backend/workflows/reminders-escalations.md` · `domains/messaging/notifications.md` · `domains/billing/dunning.md`
