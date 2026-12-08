# Payment links

- **Situation:** "ابعت لينك دفع للعميل على الواتساب", a link to pay an invoice or a custom amount, link expiry, the same link paid twice, a link for a fixed-price event used by many people, staff cancelling a link.
- **Skip when:** links are made in the provider's dashboard and nothing about them is stored on our side (store their ids and webhooks only); or the customer pays from our cart (`gateway-checkout.md`).
- **Decision:** a payment link is our row (an unguessable token stored as a hash, kind, amount source, currency, purpose reference, expiry, maximum uses, status), and its public page creates a fresh gateway attempt on each pay click with the amount read from that row or the linked invoice at that moment; it closes by the same verified-callback rule as checkout, and an expired, cancelled or paid link creates no attempts. The URL carries only the token. Expiry, use limits, response codes and page wording are defaults when the project has none; the owner's rules and existing code win, while token entropy, server-side amounts and the tenant filter stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Staff send single-use links for fixed amounts |
| Standard | Invoice links that follow the open amount, multi-use links, sending by WhatsApp or SMS |
| Advanced | Customer-entered amounts, QR codes, a branded short domain |

## Rules

### Minimum — always, never cut

- Token: 32 random bytes, base64url, from a CSPRNG. Only `SHA-256(Token)` is stored (unique index); the page looks it up by hash. Never a sequential id in a public URL.
- `PaymentLinks (TenantId, TokenHash, Kind, AmountMinor, Currency, InvoiceId, Description, ExpiresAt, MaxUses, UsedCount, Status, CreatedBy)`, `CHECK ("UsedCount" <= "MaxUses")`.
- Creation needs `Payments.CreateLink` (`backend/auth/rbac.md`); the amount is validated as a positive integer in minor units under the tenant's maximum, else `400 VALIDATION_FAILED` with `Details`; description at most 200 characters.
- The public page shows the merchant name, amount and description only. No customer phone, address or invoice lines: links get forwarded.
- Unknown token is `404`; expired, cancelled or fully used is `410` with a friendly page (`LINK_EXPIRED`, `LINK_CLOSED`), checked at click time against the injected clock.
- The amount of the attempt is never read from the query string or form.
- Closing a single-use link is the paid transition's conditional update (`WHERE "Status" = 'Active' AND "UsedCount" < "MaxUses"`); a second success is `Duplicate` and goes to the refund path (`gateway-refunds-voids.md`).
- The token is a bearer secret: logs, analytics and error reports carry the link id, never the token or full URL.

### Standard — adds

- Invoice links compute the amount from the invoice's open amount when the pay click creates the attempt (`domains/accounting/accounts-receivable.md`); open amount 0 is `410 LINK_CLOSED`. A paid attempt allocates to that invoice.
- Multi-use links (an event fee, a donation) create one attempt per payer; each success increments `UsedCount` conditionally; at `MaxUses` the link closes.
- An attempt started before expiry and confirmed after it is accepted: the attempt's own window (the provider's session expiry) decides, not the link's.
- A repeated pay click reuses the link's latest `Pending` attempt when it is younger than 10 minutes and the amount is unchanged, so double clicks do not open several gateway orders.
- `ExpiresAt` is a UTC instant, default 7 days, shown in Africa/Cairo on the page and in the message.
- Sending by WhatsApp uses an approved template with the link as a variable (`domains/messaging/whatsapp.md`); SMS follows `domains/messaging/sms.md`.
- The public endpoint is rate-limited per IP and per token hash (`backend/reliability/rate-limit.md`): `429` above it.
- Cancel and extend are audited staff actions with conditional updates on `Status = 'Active'`.

### Advanced — adds

- Customer-entered amounts only with stored `MinMinor` and `MaxMinor`, validated on the server.
- QR codes encode the same URL; a short domain maps to the same token lookup.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two people open a single-use link and both pay | Both attempts may authorise; the first verified callback closes the link; the second attempt is `Duplicate` and refunded or voided |
| Link expired 23:59 Cairo, customer clicks at 00:01 | `410 LINK_EXPIRED`; staff can extend (audited) or send a new link |
| Invoice partly paid in cash after the link was sent | The next click charges the current open amount; fully paid → `410 LINK_CLOSED` |
| `?amount=1` added to the URL | Ignored; the attempt uses the row or invoice amount |
| Attacker iterates random tokens | `404` from a hash lookup with no timing difference; `429` after the rate limit |
| Staff of tenant B fetches tenant A's link by id in the admin API | `404`; every admin query carries `TenantId` |
| Link forwarded and paid by someone else | Accepted (bearer link); the payer details come from the provider |
| Creating a link for `"0"`, `"-5"` or more than the tenant maximum | `400 VALIDATION_FAILED` at creation, `Details` on `AmountMinor`; no row |
| Data at 100×: 100k active links, 50 clicks a second | Unique index on `TokenHash` for clicks; the recent-attempt lookup uses index `(PaymentLinkId, Status, CreatedAt)`; staff list keyset-paged 50 per page on `(TenantId, CreatedAt, Id)`; expiry checked inline, no sweep job |
| Twice / parallel: customer double-clicks "pay" | The link row is locked while choosing; the second click reuses the pending attempt |
| Old links with sequential ids in their URLs | Re-issued with tokens; old URLs answer `404` after the date the owner announces |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function OpenPayLink(Token: string, Now: Date) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(Token)) throw new AppError("LINK_NOT_FOUND", 404)
  const Hash = new Bun.CryptoHasher("sha256").update(Token).digest("hex")
  const Attempt = await db.transaction(async (Tx) => {
    const [Link] = await Tx.select().from(PaymentLinks).where(eq(PaymentLinks.TokenHash, Hash)).for("update")
    if (!Link) throw new AppError("LINK_NOT_FOUND", 404)
    if (Link.ExpiresAt <= Now) throw new AppError("LINK_EXPIRED", 410)
    if (Link.Status !== "Active" || Link.UsedCount >= Link.MaxUses) throw new AppError("LINK_CLOSED", 410)
    const Amount = Link.InvoiceId ? await OpenAmount(Tx, Link.TenantId, Link.InvoiceId) : Link.AmountMinor
    if (Amount <= 0n) throw new AppError("LINK_CLOSED", 410)
    const [Recent] = await Tx.select().from(PaymentAttempts)
      .where(and(eq(PaymentAttempts.TenantId, Link.TenantId), eq(PaymentAttempts.PaymentLinkId, Link.Id), eq(PaymentAttempts.Status, "Pending"),
        eq(PaymentAttempts.AmountMinor, Amount), gt(PaymentAttempts.CreatedAt, new Date(Now.getTime() - 10 * 60_000))))
      .orderBy(desc(PaymentAttempts.CreatedAt)).limit(1)
    if (Recent) return Recent
    const [Row] = await Tx.insert(PaymentAttempts).values({
      TenantId: Link.TenantId, PaymentLinkId: Link.Id, InvoiceId: Link.InvoiceId, AmountMinor: Amount,
      Currency: Link.Currency, MerchantOrderId: crypto.randomUUID(), Status: "Pending",
    }).returning()
    return Row
  })
  return Attempt.ClientSecret ? Attempt : CreateGatewayIntention(Attempt)
}

export async function CloseLinkOnPaid(Tx: TTx, TenantId: string, LinkId: string) {
  const Rows = await Tx.update(PaymentLinks)
    .set({ UsedCount: sql`${PaymentLinks.UsedCount} + 1`, Status: sql`CASE WHEN ${PaymentLinks.UsedCount} + 1 >= ${PaymentLinks.MaxUses} THEN 'Paid' ELSE 'Active' END` })
    .where(and(eq(PaymentLinks.Id, LinkId), eq(PaymentLinks.TenantId, TenantId), eq(PaymentLinks.Status, "Active"), lt(PaymentLinks.UsedCount, PaymentLinks.MaxUses)))
    .returning({ Id: PaymentLinks.Id })
  return Rows.length > 0
}
```

`CloseLinkOnPaid` runs inside the checkout's paid transition; `false` marks the attempt `Duplicate`. `CreateGatewayIntention` calls the provider after commit and stores the client secret with `WHERE "ClientSecret" IS NULL`; a click that loses that race returns the stored one, so the customer always pays the first gateway order.

## Verify

- [ ] `[M]` The database holds no plain tokens; a token found in a log fails the check.
- [ ] `[M]` A single-use link paid twice ends with one `Paid` attempt and one `Duplicate` sent to refund.
- [ ] `[M]` An expired link returns `410` and creates no attempt.
- [ ] `[S]` An invoice link clicked after a partial cash payment charges only the open amount.
- [ ] `[S]` 100 requests with random tokens from one IP hit `429`.
- [ ] `[A]` A customer amount below `MinMinor` is rejected by the server even if the page allowed it.

## Pitfalls

- **Amount in the URL** → customers pay what they choose → amount from the row.
- **Storing the token in plain text** → a database leak hands out payable links → hash only.
- **Fixing the invoice amount at link creation** → a partly paid invoice is overcharged → read the open amount at click.
- **Closing the link on the redirect** → unpaid links close, paid ones may not → verified callback only.

## Related

`domains/payments-egypt/gateway-checkout.md` · `domains/payments-egypt/gateway-refunds-voids.md` · `domains/accounting/accounts-receivable.md` · `domains/messaging/whatsapp.md` · `backend/reliability/rate-limit.md` · `backend/auth/rbac.md`
