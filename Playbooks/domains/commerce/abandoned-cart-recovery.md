# Abandoned cart recovery

- **Situation:** reminding customers who left items in the cart ("السلة المتروكة", "فكّر العميل بالسلة"), by email, SMS or WhatsApp after an hour and a day, a link that brings the cart back, a small discount on the second reminder, "the customer already ordered and still got the reminder", "we sent the reminder five times".
- **Skip when:** the store platform or a marketing tool (Klaviyo, Shopify Email) already runs the flow from cart events; general campaigns to segments (`domains/crm/email-campaigns.md`).
- **Decision:** a scheduled job picks open carts with lines, a known contact with marketing consent and no activity for the step's delay, and inserts one `CartReminders` row per `(CartId, Step)` (unique) before sending through the outbox; the send is skipped if the cart was checked out, emptied or the contact ordered since; the link carries a random token that restores the cart's items into the clicker's own cart and never signs anyone in. Delays, number of steps, channels and the incentive are the owner's settings.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One email reminder for logged-in customers |
| Standard | Two or three steps, guests who gave an email or phone with consent, quiet hours, recovery tracking |
| Advanced | Personal single-use incentive codes, several channels with fallbacks, A/B of delays, high volume |

## Rules

### Minimum — always, never cut

- Only contacts with marketing consent for the channel get reminders; consent and unsubscribe follow `backend/workflows/notification-preferences.md`; an unsubscribed contact is skipped at send time, not only at selection.
- Unique `(TenantId, CartId, Step)` on `CartReminders`: a step is sent at most once per cart, whatever the job does.
- Right before sending, re-check in one query that the cart is still `Open`, has lines, and the contact has no order created after the cart's `LastActivityAt`; any of these false → reminder `Skipped`.
- The recovery token is 128 random bits stored as a hash, valid 7 days, scoped to the tenant; it never authenticates a user or exposes the address, phone or name of the cart's owner.
- No prices are frozen by a reminder; the restored cart is repriced at checkout (`domains/commerce/cart-checkout.md`).

### Standard — adds

- Steps from tenant settings (default: 1 hour, 24 hours, max 3); step N is due when `LastActivityAt + Delay(N) <= $Now` and step N−1 was sent or skipped.
- Selection is keyset-paged in batches of 500 on a partial index `(TenantId, LastActivityAt) WHERE "Status" = 'Open' AND "ContactId" IS NOT NULL`; the job holds an advisory lock per tenant so two workers do not overlap (`backend/workflows/scheduled-jobs.md`).
- Quiet hours in `Africa/Cairo` (default 22:00–09:00) push the send to the next allowed time; the zone handles DST, never a fixed offset.
- Messages show item names and images from the current catalog, not prices from the cart time; items now unavailable are left out, and a cart with none left is skipped.
- Recovery is attributed when an order is created from a restored cart within 7 days: `Orders.CartReminderId`.
- Rate per contact: at most one reminder flow active per contact at a time (latest cart wins).

### Advanced — adds

- The incentive (e.g. 10% on step 2) is a personal single-use coupon created for that cart and contact (`domains/billing/coupons.md`), with a cap of one incentive per contact per 30 days to stop abandon-to-get-a-discount farming.
- Channel fallback: WhatsApp template (`domains/messaging/whatsapp.md`), then SMS, then email, by the contact's opt-ins.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer ordered on the phone app; the desktop cart is still open | Pre-send check finds an order after `LastActivityAt` → `Skipped` |
| Cart edited after reminder 1 | `LastActivityAt` moves; step 2 is due from the new time and shows the current items |
| Reminder link forwarded to someone else | Token copies the items into the clicker's cart (guest or their own); no sign-in, no owner details shown |
| Token expired or already used for an order | Store opens with an empty or the clicker's existing cart; `200`, no error page with details |
| Token of tenant A used on tenant B's domain | Not found by `(TenantId, TokenHash)`; same response as expired |
| Cart idle since 02:00 Cairo, step 1 due at 03:00 | Sent at 09:00 Cairo |
| Customer unsubscribes between selection and send | Send-time check skips it; no message |
| All items now out of stock or deleted | `Skipped`, reason recorded; no "come back" for nothing |
| Data at 100× (3M open carts, 200,000 due per hour) | Selection bounded to carts idle between the step's delay and 7 days (the token's life), `NOT EXISTS` on the step's reminder row, partial index plus keyset batches of 500; sends go through the outbox queue at the channel's rate limit; no `OFFSET` scans |
| Twice / parallel: the job runs on two servers or is retried after a crash | Unique `(TenantId, CartId, Step)`: the second insert does nothing and returns no row, so nothing is enqueued for it; a redelivered job finds the reminder no longer `Queued` and sends nothing |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function QueueDueReminders(TenantId: string, Step: number, Delay: number, Now: Date, After: { At: Date; Id: string } | null) {
  if (!Number.isSafeInteger(Step) || Step < 1 || Step > 3 || !Number.isSafeInteger(Delay) || Delay < 60_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Step", Code: "out_of_range" }])
  const Cutoff = new Date(Now.getTime() - Delay)
  const Oldest = new Date(Now.getTime() - 7 * 86_400_000)
  return db.transaction(async (Tx) => {
    const Due = await Tx.select({ Id: Carts.Id, ContactId: Carts.ContactId, LastActivityAt: Carts.LastActivityAt })
      .from(Carts)
      .where(and(
        eq(Carts.TenantId, TenantId), eq(Carts.Status, "Open"), isNotNull(Carts.ContactId), lte(Carts.LastActivityAt, Cutoff), gt(Carts.LastActivityAt, Oldest),
        After ? or(gt(Carts.LastActivityAt, After.At), and(eq(Carts.LastActivityAt, After.At), gt(Carts.Id, After.Id))) : undefined,
        sql`EXISTS (SELECT 1 FROM "MarketingConsents" K WHERE K."TenantId" = ${TenantId} AND K."ContactId" = ${Carts.ContactId} AND K."Category" = 'CartReminder' AND K."Enabled")`,
        sql`NOT EXISTS (SELECT 1 FROM "CartReminders" R WHERE R."TenantId" = ${TenantId} AND R."CartId" = ${Carts.Id} AND R."Step" = ${Step})`,
        Step > 1 ? sql`EXISTS (SELECT 1 FROM "CartReminders" R WHERE R."TenantId" = ${TenantId} AND R."CartId" = ${Carts.Id} AND R."Step" = ${Step - 1} AND R."Status" IN ('Sent', 'Skipped'))` : undefined))
      .orderBy(Carts.LastActivityAt, Carts.Id)
      .limit(500)
    if (Due.length === 0) return null
    const Inserted = await Tx.insert(CartReminders)
      .values(Due.map((C) => ({ TenantId, CartId: C.Id, Step, ContactId: C.ContactId!, Status: "Queued", ActivityAt: C.LastActivityAt })))
      .onConflictDoNothing()
      .returning({ Id: CartReminders.Id, CartId: CartReminders.CartId })
    await EnqueueMany(Tx, TenantId, Inserted.map((R) => ({ Name: "CartReminder.Send", Data: { ReminderId: R.Id }, SingletonKey: `cart-reminder:${R.CartId}:${Step}` })))
    const Last = Due[Due.length - 1]
    return { At: Last.LastActivityAt, Id: Last.Id }
  })
}
```

Consent is filtered at selection and checked again at send time (`MarketingConsents` of `backend/workflows/notification-preferences.md`, any channel at selection, the exact channel at send). The sender loads the reminder, runs the pre-send checks (cart open with lines, no newer order for the contact, consent for that channel, quiet hours) in one query, then calls the channel with the reminder id as the provider's idempotency key and marks the row `Sent` or `Skipped` with a guarded `UPDATE … WHERE "Status" = 'Queued'`. The returned cursor feeds the next batch. `EnqueueMany` (`backend/reliability/background-jobs.md`) writes the `Outbox` rows in the same transaction as the reminder rows; the 7-day lower bound and the `NOT EXISTS` keep each run from rescanning every cart already reminded.

Other stacks: with pg-boss, a `singletonKey` per cart dedupes only on a queue created with policy `singleton`, `stately`, `short` or `exclusive`; the unique `(TenantId, CartId, Step)` row is the real guard.

## Verify

- [ ] `[M]` A cart checked out between queueing and sending gets no message.
- [ ] `[M]` Running the job twice in parallel creates one reminder row per cart and step.
- [ ] `[S]` A contact without marketing consent never appears in `CartReminders`.
- [ ] `[S]` A forwarded link restores items without signing in or showing the owner's details.
- [ ] `[A]` A contact gets at most one incentive coupon in 30 days.

## Pitfalls

- **Checking "already ordered" only at selection** → reminder after purchase → re-check at send time.
- **Magic sign-in in the recovery link** → account takeover by forwarding → item copy only.
- **Prices from the cart time in the email** → promise the checkout will not keep → current catalog, repriced at checkout.
- **`OFFSET` paging over millions of carts** → the job never finishes → keyset on `(LastActivityAt, Id)`.

## Related

`domains/commerce/cart-checkout.md` · `backend/workflows/notification-preferences.md` · `backend/workflows/scheduled-jobs.md` · `domains/messaging/notifications.md` · `domains/billing/coupons.md` · `backend/reliability/background-jobs.md`
