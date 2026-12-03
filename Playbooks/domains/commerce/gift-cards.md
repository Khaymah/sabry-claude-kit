# Gift cards

- **Situation:** selling or issuing gift cards ("كارت هدية", "قسيمة شرائية"), a code the customer types at checkout, partial use with a remaining balance, gift card plus card payment on one order, refunds of orders paid by gift card, balance check page, "someone is guessing codes".
- **Skip when:** the balance belongs to a customer account with no code (store credit, refund to balance): that is a wallet, `domains/fintech/wallets.md`. A provider (Shopify, Givex) owns the cards and we only call it.
- **Decision:** a gift card is a secret code stored only as a keyed hash plus its last four characters, with an append-only ledger and a cached balance in minor units; checkout places a hold by a guarded relative decrement in the order transaction, payment success captures it and failure or expiry releases it, so a card can never be spent twice or below zero. Amount caps, expiry and the tax treatment of the sale are the owner's and accountant's rules, stored per tenant.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Staff-issued cards, full redemption on one order |
| Standard | Cards sold online, partial use, split tender with a gateway, refunds back to the card |
| Advanced | Physical card batches, B2B bulk orders, breakage reporting, cards across several brands of one tenant |

## Rules

### Minimum — always, never cut

- Codes are 16 characters from a crypto RNG over an alphabet without `0 O 1 I L`; store `CodeHash = HMAC-SHA256(Pepper, NormalisedCode)` and `Last4`, never the plain code; the pepper lives in secrets (`security/secrets.md`).
- The code never appears in logs, URLs, analytics or error messages; requests carry it in the body only.
- Lookup is by `(TenantId, CodeHash)` unique index; unknown code, other tenant's code and a frozen card all return the same `404 GIFT_CARD_NOT_FOUND`.
- Lookups are rate-limited per IP and per account (default 10 failures per 10 minutes → `429`) (`backend/reliability/rate-limit.md`).
- Redemption is `UPDATE "GiftCards" SET "BalanceMinor" = "BalanceMinor" - $a WHERE "TenantId" = $t AND "Id" = $id AND "Status" = 'Active' AND "BalanceMinor" >= $a AND ("ExpiresAt" IS NULL OR "ExpiresAt" > $Now) RETURNING`; `CHECK ("BalanceMinor" >= 0)`.
- A sold card becomes `Active` only after the payment for it is confirmed; until then it is `Pending` and unusable.

### Standard — adds

- `GiftCardEntries(Id, TenantId, GiftCardId, Kind, AmountMinor, ReferenceType, ReferenceId)` with `Kind` in `Issue`, `Hold`, `Capture`, `Release`, `Refund`, `Expire`, `Adjust`; unique `(TenantId, GiftCardId, Kind, ReferenceType, ReferenceId)` so a retried webhook or job writes once; a hold references the checkout attempt, not the order, so a re-hold after expiry is a new attempt. `Hold` is negative, `Release`/`Refund`/`Issue` positive, `Capture` zero (the hold already debited), so `SUM(AmountMinor)` always equals the cached balance (`backend/reliability/idempotency.md`).
- Split tender: the gift card covers `min(Balance, OrderTotal)` as a `Hold`, recorded in `GiftCardHolds(TenantId, AttemptId, GiftCardId, AmountMinor, Status, ExpiresAt)` with unique `(TenantId, AttemptId)` and `Status` in `Open`, `Captured`, `Released`; the gateway charges the rest; gateway success writes `Capture`, failure or the hold's `ExpiresAt` (default 30 min, job) writes `Release` and adds the amount back.
- A refund of an order paid partly by gift card returns that part to the same card (`Refund` entry) unless the owner's policy says otherwise; never to the gateway.
- Issue amount validated at the edge: positive minor units in the tenant currency, between the tenant's min and max (default 50.00–20,000.00 EGP) → else `400 VALIDATION_FAILED` with `Details: [{ Field: "AmountMinor", Code: "out_of_range", Params: { Min, Max } }]`.
- Selling a card is a liability, not revenue; the accounting entry and VAT moment are configured by the accountant (`domains/accounting/journal-entries.md`), never hard-coded.

### Advanced — adds

- Chargeback on the purchase of a card freezes it (`Status = 'Frozen'`) and records the unspent balance for the dispute.
- Expiry, when the owner's lawyer allows it, writes an `Expire` entry for the remaining balance through a job; breakage report sums those entries.
- Physical batches print codes once, from a job, into an encrypted file with a short-lived signed link; the plain codes are never kept after export.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Code typed `"abcd-efgh 2345-6789"` or in lowercase | Normalised (upper-case, separators removed) before hashing; found |
| Attacker tries 10,000 codes from many accounts | Per-IP and per-account limits → `429`; 16-character codes make guessing infeasible; failures alerted at a tenant threshold |
| Tenant B's code entered on tenant A's store | `404 GIFT_CARD_NOT_FOUND`, identical to a typo |
| Card balance 150 EGP, order 400 EGP | Hold 150; gateway charges 250; card balance 0 |
| Gateway payment fails after the hold | `Release` entry; balance back to 150; order not placed |
| Payment callback arrives after the hold expired and was released | Re-hold under a new attempt id with the guarded update; if the balance is gone the order goes to the refund path for the gateway part, never a negative balance |
| Order cancelled after capture | `Refund` entry back to the card, keyed by the cancellation id; a second cancel event adds nothing |
| Card used in EGP store, issued in USD | `409 GIFT_CARD_CURRENCY_MISMATCH`; never converted |
| Expired card with balance at checkout | `409 GIFT_CARD_EXPIRED`; balance shown only to the logged-in owner |
| Data at 100× (1M cards, 20M entries) | Lookup by unique `(TenantId, CodeHash)`; balance from the cached column; statements keyset-paged 50 per page on `(TenantId, GiftCardId, CreatedAt, Id)`; the expiry job releases holds 500 at a time from a partial index `(ExpiresAt) WHERE "Status" = 'Open'`; no `SUM` per request |
| Twice / parallel: the same card used in two tabs for 150 EGP each, balance 150 | Guarded decrement: one hold succeeds, the other gets `409 GIFT_CARD_INSUFFICIENT_BALANCE` |
| Checkout retries the hold for the same attempt after a timeout | The card row lock serialises it; the existing `GiftCardHolds` row for that `AttemptId` is returned; the balance is debited once |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"

export function NewGiftCode() {
  const Bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(Bytes, (B) => Alphabet[B % Alphabet.length]).join("")
}

export function HashGiftCode(Code: string) {
  const Normalised = Code.toUpperCase().replace(/[\s-]/g, "")
  if (!/^[A-Z0-9]{16}$/.test(Normalised)) throw new AppError("GIFT_CARD_NOT_FOUND", 404)
  return new Bun.CryptoHasher("sha256", Env.GiftCardPepper).update(Normalised).digest("hex")
}

export async function HoldGiftCard(Tx: Tx, TenantId: string, Code: string, AttemptId: string, Currency: string, WantedMinor: bigint, Now: Date) {
  if (WantedMinor <= 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "AmountMinor", Code: "must_be_positive" }])
  const Hash = HashGiftCode(Code)
  const [Card] = await Tx.select({ Id: GiftCards.Id, BalanceMinor: GiftCards.BalanceMinor, Currency: GiftCards.Currency })
    .from(GiftCards)
    .where(and(eq(GiftCards.TenantId, TenantId), eq(GiftCards.CodeHash, Hash), eq(GiftCards.Status, "Active")))
    .for("update")
  if (!Card) throw new AppError("GIFT_CARD_NOT_FOUND", 404)
  if (Card.Currency !== Currency) throw new AppError("GIFT_CARD_CURRENCY_MISMATCH", 409)
  const [Prior] = await Tx.select({ AmountMinor: GiftCardHolds.AmountMinor }).from(GiftCardHolds)
    .where(and(eq(GiftCardHolds.TenantId, TenantId), eq(GiftCardHolds.AttemptId, AttemptId), eq(GiftCardHolds.GiftCardId, Card.Id)))
  if (Prior) return { GiftCardId: Card.Id, HeldMinor: Prior.AmountMinor, Currency: Card.Currency }
  const Amount = Card.BalanceMinor < WantedMinor ? Card.BalanceMinor : WantedMinor
  if (Amount === 0n) throw new AppError("GIFT_CARD_INSUFFICIENT_BALANCE", 409)
  const Updated = await Tx.update(GiftCards)
    .set({ BalanceMinor: sql`${GiftCards.BalanceMinor} - ${Amount}` })
    .where(and(eq(GiftCards.TenantId, TenantId), eq(GiftCards.Id, Card.Id), gte(GiftCards.BalanceMinor, Amount),
      or(isNull(GiftCards.ExpiresAt), gt(GiftCards.ExpiresAt, Now))))
    .returning({ BalanceMinor: GiftCards.BalanceMinor })
  if (Updated.length === 0) throw new AppError("GIFT_CARD_EXPIRED", 409)
  await Tx.insert(GiftCardHolds).values({ TenantId, AttemptId, GiftCardId: Card.Id, AmountMinor: Amount, Status: "Open", ExpiresAt: new Date(Now.getTime() + 30 * 60_000) })
  await Tx.insert(GiftCardEntries).values({ TenantId, GiftCardId: Card.Id, Kind: "Hold", AmountMinor: -Amount, ReferenceType: "CheckoutAttempt", ReferenceId: AttemptId })
  return { GiftCardId: Card.Id, HeldMinor: Amount, Currency: Card.Currency }
}
```

The row lock makes "use what is left" safe; the guarded update is still the last line of defence. `B % 31` has a tiny bias over 256 values; acceptable for 16 characters, or use rejection sampling. Capture and release of one attempt each start with a guarded `UPDATE "GiftCardHolds" SET "Status" = 'Captured' | 'Released' WHERE "TenantId" = $t AND "AttemptId" = $a AND "Status" = 'Open' RETURNING`, so only one of them applies; a capture that finds the hold released takes the re-hold path.

Other stacks: same design; Laravel `lockForUpdate()` plus a conditional `decrement`.

## Verify

- [ ] `[M]` `grep` of logs after a test checkout finds no full gift code.
- [ ] `[M]` 20 parallel holds on a card with balance for one: exactly one succeeds, balance never negative.
- [ ] `[S]` Gateway failure releases the hold; `SUM(entries)` equals the cached balance.
- [ ] `[S]` Another tenant's code returns the same 404 body as a random string.
- [ ] `[A]` A chargeback on the card purchase freezes it and blocks the next hold.

## Pitfalls

- **Plain codes in the database** → one leaked backup spends every card → keyed hash plus `Last4`.
- **Decrement at checkout with no hold/release** → failed card payments eat gift balances → hold, capture, release.
- **Gift card sale booked as revenue** → wrong P&L and VAT → liability until redeemed, per the accountant.
- **Different errors for "wrong code" and "frozen" or "other store"** → enumeration → one 404.

## Related

`domains/fintech/wallets.md` · `backend/data/money.md` · `backend/reliability/rate-limit.md` · `backend/reliability/idempotency.md` · `domains/commerce/cart-checkout.md` · `domains/payments-egypt/gateway-checkout.md`
