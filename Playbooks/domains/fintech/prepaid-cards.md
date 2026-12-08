# Prepaid cards on a wallet

- **Situation:** issuing virtual or physical prepaid cards (Meeza, Visa or Mastercard through a sponsor bank and an issuer processor) that spend from the customer's wallet: real-time authorisation webhooks, holds, clearing that arrives days later with a different amount, reversals, refunds, foreign-currency spend with an FX fee, freeze and unfreeze, lost card, "الكارت اتخصم مرتين", "اتخصم مني والعملية اتلغت".
- **Skip when:** we only accept card payments from customers (`domains/payments-egypt/gateway-checkout.md`); the processor runs the balance itself and we only display it (store what it returns).
- **Decision:** the card is a spending channel on the wallet: each authorisation is answered from our database within the processor's deadline by placing a `WalletHolds` row (or declining), keyed by the processor's authorisation id so a retried message gets the same answer; clearing captures the hold (or posts without one when the scheme forces it), reversals release it, and every captured amount is a balanced journal against `CardSettlement`. Card programme rules, scheme deadlines, stand-in behaviour, FX spending limits and fees are configuration from the sponsor bank, the processor's current docs and dated rows confirmed with the compliance officer against CBE rules; names and codes the project uses win, while no stored PAN, idempotent message handling and atomic holds stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Virtual cards, domestic spend in EGP, processor holds the PAN |
| Standard | Physical cards, clearing different from authorisation, reversals, refunds, controls (freeze, e-commerce, ATM) |
| Advanced | Foreign currency spend, force posts and negative recovery, chargebacks raised by cardholders, card fraud rules |

## Rules

### Minimum — always, never cut

- Never store or log the PAN or CVV: `Cards (Id, TenantId, CustomerId, WalletId, ProcessorCardId, Last4, ExpiryMonth, ExpiryYear, Status, Kind)`; full card details are shown through the processor's secure SDK or iframe. This keeps most of PCI DSS out of our systems; the exact scope (SAQ type) is confirmed with the processor and the sponsor bank.
- Every processor message is signature-verified (and mTLS or IP allow-list where offered) before parsing (`security/incoming-webhook-verification.md`).
- `CardAuths (TenantId, ProcessorAuthId, CardId, AmountMinor, Currency, BillingAmountMinor, Mcc, Decision, DeclineCode, HoldId, Status)` unique `(TenantId, ProcessorAuthId)`. A repeated message returns the stored decision; a new decision is never computed for the same id.
- Approve path, all in one short transaction: card `Active` and the channel allowed (e-commerce, ATM, international toggles), limits consumed (`domains/fintech/p2p-transfer-limits.md` scope `CardSpend`), hold placed by one conditional `UPDATE "Wallets" SET "Held" = "Held" + $a WHERE "Balance" - "Held" >= $a` plus a `WalletHolds` row (`domains/fintech/wallets.md` Advanced). No row back is a decline with the processor's insufficient-funds code.
- The authorisation path makes no outbound network call and answers within the processor's deadline (budget p99 300 ms); what the processor does when we do not answer (stand-in decline is the safe default) is agreed with the processor.
- Card status changes (`Active`, `Frozen` by the customer, `Blocked` by us, `Lost`, `Closed`) are guarded updates; `Lost` is final and a replacement is a new card row.

### Standard — adds

- Clearing (presentment) matches the authorisation by the processor's link id: capture the hold for the cleared amount; the remainder is released. A cleared amount above the authorisation within the scheme's tolerance (tips, fuel) is debited in full by one statement that releases the hold and debits together: `SET "Held" = "Held" - $hold, "Balance" = "Balance" - $cleared WHERE "Balance" - ("Held" - $hold) >= $cleared`; if the extra part does not fit, it is handled as a force post.
- Journal on capture: Dr `CustomerWallet` Cr `CardSettlement`; the daily settlement to the processor: Dr `CardSettlement` Cr `BankSafeguard`, matched with the processor's settlement file (`domains/fintech/reconciliation.md`).
- Reversals (full or partial) release the hold by the reversed amount, once per reversal id. A reversal after clearing is treated as a refund credit.
- Refund clearing credits the wallet: Dr `CardSettlement` Cr `CustomerWallet`, deduped by the processor's transaction id.
- Unused holds expire after the programme's days per MCC group (for example 7 days, longer for hotels and car rental) by a job with `FOR UPDATE SKIP LOCKED`; a clearing that arrives after expiry is posted as a force post.
- Customer controls (freeze, e-commerce on or off, ATM on or off, international on or off, per-card daily cap) are read in the auth path from the card row, never from a cache older than the last change.

### Advanced — adds

- Foreign currency: the processor's billing amount in EGP is what is held and debited; our FX fee is `HalfUp(BillingAmount × FxFeeBps, 10,000)` as its own `FeeRevenue` line on capture. Annual or monthly caps on foreign spend are dated rows from compliance.
- Force post without enough balance (offline transactions the scheme obliges us to honour): debit the wallet down to zero, post the shortfall Dr `CardholderReceivable` Cr `CardSettlement`, freeze the card, and recover from the next top-up first.
- Cardholder disputes become chargebacks we raise through the processor (`domains/fintech/chargebacks.md` mirrored for the issuer side), with a provisional credit only where the programme rules require it.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Twice / parallel: the same authorisation message delivered twice, or two authorisations at once that together exceed the available balance | Same `ProcessorAuthId` returns the stored decision with one hold; for two different ids the conditional `Held` update admits one and the other is declined with insufficient funds |
| Restaurant authorises 200.00 and clears 230.00 (tip) within tolerance | Debit 230.00; hold of 200.00 released into it; journal of 230.00 |
| Hotel pre-authorisation of 3,000.00, clearing 2,400.00 nine days later | Hold kept for the hotel MCC window; capture 2,400.00, release 600.00 |
| Clearing arrives after the hold expired and the balance is now 50.00 for a 120.00 charge | Force post: wallet to 0, 70.00 to `CardholderReceivable`, card frozen, next top-up recovers it first |
| Partial reversal of 40.00 on a 100.00 authorisation | Hold reduced to 60.00, once per reversal id |
| Customer froze the card one second before an authorisation | Decline with the restricted-card code; the freeze is read from the row, not a cache |
| Attacker takes over the app and creates a virtual card to spend online | New card from a new device needs OTP to the registered number and has a reduced limit for the cooling hours (`security/account-takeover-signals.md`) |
| Card testing: hundreds of small authorisations on one card id from many merchants | Velocity on `ProcessorCardId` and decline counts (`domains/fintech/fraud-velocity-rules.md`) blocks the card and alerts; responses stay the scheme's codes |
| Forged or replayed authorisation webhook | Bad signature: `401`, no hold; replay: stored decision, no second hold |
| FX fee of 3% on a 0.33 EGP billing amount | 0.99 piasters → 1 piaster by half-up; the stated rule, the same for every transaction |
| Cardholder of tenant A sends a card id of tenant B to freeze it | `404 CARD_NOT_FOUND`; lookups filter `TenantId` and `CustomerId` |
| Data at 100×: 1,500 authorisations a second at peak | Card row by unique `ProcessorCardId`, one wallet update, two inserts; no ledger sums; holds expiry job pages 1,000 at a time on `(Status, ExpiresAt)` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function Authorise(TenantId: string, Msg: TAuthMessage): Promise<TAuthAnswer> {
  return db.transaction(async (Tx) => {
    const [Seen] = await Tx.insert(CardAuths).values({ TenantId, ProcessorAuthId: Msg.AuthId, CardId: Msg.CardId, AmountMinor: Msg.BillingAmountMinor, Status: "Received" })
      .onConflictDoNothing().returning({ Id: CardAuths.Id })
    if (!Seen) {
      const [Prior] = await Tx.select({ Decision: CardAuths.Decision, DeclineCode: CardAuths.DeclineCode }).from(CardAuths)
        .where(and(eq(CardAuths.TenantId, TenantId), eq(CardAuths.ProcessorAuthId, Msg.AuthId)))
      return { Approve: Prior?.Decision === "Approve", Code: Prior?.DeclineCode ?? "05" }
    }
    const Decide = async (Approve: boolean, Code: string, HoldId: string | null) => {
      await Tx.update(CardAuths).set({ Decision: Approve ? "Approve" : "Decline", DeclineCode: Code, HoldId, Status: "Answered" })
        .where(and(eq(CardAuths.Id, Seen.Id), eq(CardAuths.TenantId, TenantId)))
      return { Approve, Code }
    }
    const [Card] = await Tx.select().from(Cards).where(and(eq(Cards.TenantId, TenantId), eq(Cards.ProcessorCardId, Msg.CardId)))
    if (!Card || Card.Status !== "Active") return Decide(false, "62", null)
    if ((Msg.Ecommerce && !Card.EcommerceOn) || (Msg.International && !Card.InternationalOn)) return Decide(false, "57", null)
    try {
      const HoldId = await Tx.transaction(async (Sp) => {
        await ConsumeLimits(Sp, TenantId, Msg.BillingAmountMinor, await CardSpendChecks(Sp, TenantId, Card))
        const Held = await Sp.update(Wallets).set({ Held: sql`${Wallets.Held} + ${Msg.BillingAmountMinor}` })
          .where(and(eq(Wallets.Id, Card.WalletId), eq(Wallets.TenantId, TenantId), eq(Wallets.Status, "Active"), sql`${Wallets.Balance} - ${Wallets.Held} >= ${Msg.BillingAmountMinor}`))
          .returning({ Id: Wallets.Id })
        if (!Held.length) throw new AppError("INSUFFICIENT_FUNDS", 409)
        const [Hold] = await Sp.insert(WalletHolds).values({ TenantId, WalletId: Card.WalletId, Amount: Msg.BillingAmountMinor, Status: "Open", ExpiresAt: HoldExpiry(Msg.Mcc) }).returning({ Id: WalletHolds.Id })
        return Hold.Id
      })
      return Decide(true, "00", HoldId)
    } catch (E) {
      if (!(E instanceof AppError)) throw E
      return Decide(false, E.Code === "INSUFFICIENT_FUNDS" ? "51" : "61", null)
    }
  })
}
```

Decline codes follow the ISO 8583 style most processors use (`51` insufficient funds, `57` not permitted, `62` restricted card); take the exact list from the processor's docs. Limits and the hold share one savepoint (`Tx.transaction` inside a transaction): a limit refusal (`61`) or a short balance (`51`) rolls back both, while the stored decline survives, so a retried message replays it instead of deciding again. `ConsumeLimits` is `domains/fintech/p2p-transfer-limits.md`; `CardSpendChecks` builds the card owner's identity `Out` day and month checks for the `CardSpend` scope from `TransferLimits`. Two parallel deliveries of one message: the second waits on the unique insert, then reads the stored answer.

Other stacks: dedupe by the processor id, one conditional hold, no outbound calls in the auth path.

## Verify

- [ ] `[M]` `grep -rniE "\bpan\b|cardnumber|card_number|cvv" src/` finds no stored or logged card numbers.
- [ ] `[M]` The same authorisation id sent three times places one hold and returns the same answer.
- [ ] `[M]` 20 parallel authorisations on a wallet covering 10: exactly 10 approved.
- [ ] `[S]` Clearing above the authorisation within tolerance debits the full cleared amount and releases the hold.
- [ ] `[S]` An expired hold is released once; a later clearing still posts.
- [ ] `[A]` A force post beyond the balance leaves the wallet at 0, the shortfall in `CardholderReceivable` and the card frozen.

## Pitfalls

- **Calling a fraud or FX service inside the auth webhook** → timeouts become stand-in decisions → everything the auth needs is in our database.
- **Debiting the wallet at authorisation** → reversals and different clearing amounts leave wrong balances → hold at auth, debit at clearing.
- **Refusing a force post because the balance is short** → scheme fines and an unreconciled settlement → post it, recover the shortfall.
- **Recomputing the decision on a retried message** → approve then decline for one purchase → store and replay the decision.

## Related

`domains/fintech/wallets.md` · `domains/fintech/wallet-double-entry.md` · `domains/fintech/fraud-velocity-rules.md` · `domains/fintech/reconciliation.md` · `domains/fintech/chargebacks.md` · `domains/fintech/fee-pricing-engine.md` · `security/incoming-webhook-verification.md` · `security/account-takeover-signals.md`
