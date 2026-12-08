# Prepaid recharge vouchers

- **Situation:** scratch cards or PIN vouchers that top up a prepaid balance (internet, water or gas credit, a game or service wallet): printing batches, selling cartons to dealers and shops (الموزعين), "كارت الشحن بيقول مستخدم قبل كده", a stolen carton, a customer typing the PIN by app, USSD or IVR, someone guessing PINs, voucher expiry.
- **Skip when:** codes are gift cards with partial use and a remaining balance (`domains/commerce/gift-cards.md`); we sell other operators' recharge or utility meter tokens through an aggregator (`domains/fintech/bill-payments.md`); one-off promo codes (`security/promo-coupon-abuse.md`).
- **Decision:** a voucher is single-use and full-value: a random 14-digit PIN stored only as a keyed hash (HMAC-SHA256 with a pepper held outside the database) next to a printed, non-secret serial; it moves `Generated → Printed → Distributed → Active → Redeemed`, becomes `Active` only when its dealer sale is recorded, and is redeemed by one conditional `UPDATE … WHERE "Status" = 'Active' AND "ExpiresAt" > now() RETURNING` that credits the wallet in the same transaction. PIN length, statuses, codes and the dealer flow are defaults when the project has none; the keyed hash, the single atomic redemption, the tenant filter and the attempt limits are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few thousand vouchers sold by us, redeemed in our app |
| Standard | Printed batches, dealers, activation on sale, blocking stolen ranges, USSD/IVR/SMS channels |
| Advanced | Millions of vouchers, several printers and distributors, pepper rotation, breakage and dealer commission accounting |

## Rules

### Minimum — always, never cut

- PINs are 14 digits (digits only, so keypads, USSD and IVR work) drawn from `crypto.getRandomValues` with rejection sampling; never `Math.random`, never derived from the serial or a counter.
- Store `PinHash = HMAC-SHA256(Pepper, NormalisedPin)` and nothing else of the PIN; the pepper lives in secrets (`security/secrets.md`). A plain SHA-256 of a 14-digit space is brute-forced offline in hours on one GPU after a backup leak; the pepper makes the leaked column useless.
- `Vouchers (TenantId, BatchId, SerialNo, PinHash, FaceValueMinor, Currency, Status, DealerId, ExpiresAt, RedeemedAt, RedeemedByAccountId)`, unique `(TenantId, PinHash)` and `(TenantId, SerialNo)`; money per `backend/data/money.md`.
- Redemption is one statement: `UPDATE "Vouchers" SET "Status" = 'Redeemed', … WHERE "TenantId" = $t AND "PinHash" = $h AND "Status" = 'Active' AND "ExpiresAt" > $now RETURNING`, then the wallet credit (`domains/fintech/wallets.md`: relative `Balance` update plus a `LedgerEntries` row with `IdempotencyKey = 'Voucher:<Id>'`) in the same transaction. Never `SELECT` the voucher, check it in code, then update.
- Unknown, already redeemed by someone else, blocked, expired, not yet activated and another tenant's PIN all return the same `404 VOUCHER_INVALID` body; only staff screens looking up by serial see the real status.
- The PIN never appears in logs, URLs, analytics, error messages or stored SMS/USSD bodies; channels pass it in the body and the gateway log masks it (`security/log-scrubbing-pii.md`).
- Failed redemptions are limited per account, per device and per IP (default 5 failures per hour, then `429` with `Retry-After`; 20 in a day locks redemption for the account until support clears it) (`backend/reliability/rate-limit.md`).

### Standard — adds

- Batches are created by one user and approved by another (`backend/auth/rbac.md`); generation runs as a job in chunks of 10,000 rows with `INSERT … ON CONFLICT DO NOTHING`, regenerating the PINs that collided, until the batch count is exact.
- Plain PINs exist only once: in the encrypted print file the job writes for the printer, downloaded through a single short-lived link (`backend/files/signed-urls-storage.md`), then deleted. Status moves to `Printed` when the printer confirms; nobody can export PINs again.
- Cartons go to dealers by serial range (`Distributed`, `DealerId` set); a voucher becomes `Active` when the dealer's sale or payment for that range is recorded, so cartons stolen from a warehouse or a van are worth nothing.
- A stolen or lost range is blocked with one guarded update: `SET "Status" = 'Blocked' WHERE "TenantId" = $t AND "SerialNo" BETWEEN $from AND $to AND "Status" IN ('Printed', 'Distributed', 'Active')`; redeemed vouchers in the range are untouched and listed for the investigation.
- Expiry, extension and refund of unredeemed value are the owner's lawyer's call (consumer protection); `ExpiresAt` is set per batch and the expiry job moves `Active` past `ExpiresAt` to `Expired` in batches.
- Sold-but-unredeemed value is a liability, not revenue; dealer discount, the revenue moment, breakage and taxes are configured by the owner's accountant (`domains/accounting/journal-entries.md`).
- A retry by the same account after a timeout returns the original result with `Idempotent-Replayed: true`, found by `RedeemedByAccountId`, never a second credit.

### Advanced — adds

- `PinHash` carries a `PepperVersion`; lookup hashes with every live version; new batches use the newest; a version is retired when no `Active` voucher uses it.
- A tenant-wide failure-rate alert (failed redemptions per minute above a baseline) catches distributed guessing that per-account limits miss (`security/enumeration-attacks.md`).
- Dealer commissions and settlement per range follow `domains/logistics/cod-settlement.md` style ledgers when dealers pay after selling.

## Edge cases

| Case | Expected behaviour |
|---|---|
| PIN typed `"1234 5678-9012 34"` or in Arabic-Indic digits `"١٢٣٤…"` | Normalised (digits mapped, spaces and dashes removed) before hashing; redeemed |
| 13 or 15 digits, letters, or a 5 KB string | `404 VOUCHER_INVALID` without a database call (body capped at the edge); counts as a failure |
| Same account taps "Redeem" again after a timeout | Update matches no row; the lookup finds it redeemed by this account; `200` with the first result and `Idempotent-Replayed: true`; balance credited once |
| Twice / parallel: two accounts redeem the same PIN at the same second | Row lock on the conditional update: one gets `200` and the credit, the other `404 VOUCHER_INVALID`; never two credits |
| Carton stolen from a dealer's van (`Distributed`, not yet `Active`) | Every PIN in it is `404 VOUCHER_INVALID`; the range is blocked; redeemed ones in the range are listed |
| Voucher past `ExpiresAt` before the expiry job ran | The `ExpiresAt > $now` condition refuses it: `404 VOUCHER_INVALID`; the job flips the status later |
| Wallet closed, or the wallet's currency differs from the voucher's | Credit update matches nothing → transaction rolls back, voucher stays `Active`; `404 WALLET_NOT_FOUND` |
| Tenant B's PIN entered in tenant A's app | Tenant in the `WHERE`: `404 VOUCHER_INVALID`, identical to a typo |
| Attacker: 100,000 guesses spread over 5,000 accounts | Per-account and per-IP limits stop each; with 10M live PINs in 10^14 a guess hits with probability 10^-7; the tenant failure-rate alert fires |
| Database backup leaked | `PinHash` cannot be reversed without the pepper; rotate the pepper only if secrets leaked too |
| Data at 100×: 50M vouchers, 300 redemptions/s at month start | Index scan on unique `(TenantId, PinHash)` per redemption (one row locked, a few ms); generation and expiry in 10,000-row chunks; no scan by status without a partial index `(ExpiresAt) WHERE "Status" = 'Active'` |
| Generation job crashes after 600,000 of 1M rows | Rerun continues: counts existing rows of the batch and inserts the rest; collisions regenerated; batch stays `Generated` until the count matches |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function NewPin() {
  const Digits: number[] = []
  while (Digits.length < 14) {
    for (const B of crypto.getRandomValues(new Uint8Array(32))) if (B < 250 && Digits.length < 14) Digits.push(B % 10)
  }
  return Digits.join("")
}

export function HashPin(Raw: string) {
  const Pin = Raw.replace(/[٠-٩]/g, (D) => String(D.charCodeAt(0) - 0x0660)).replace(/[\s-]/g, "")
  if (!/^\d{14}$/.test(Pin)) return null
  return new Bun.CryptoHasher("sha256", Env.VoucherPepper).update(Pin).digest("hex")
}

export async function RedeemVoucher(TenantId: string, AccountId: string, WalletId: string, RawPin: string, Now: Date) {
  const Hash = HashPin(RawPin)
  if (!Hash) throw new AppError("VOUCHER_INVALID", 404)
  return db.transaction(async (Tx) => {
    const [V] = await Tx.update(Vouchers)
      .set({ Status: "Redeemed", RedeemedAt: Now, RedeemedByAccountId: AccountId })
      .where(and(eq(Vouchers.TenantId, TenantId), eq(Vouchers.PinHash, Hash), eq(Vouchers.Status, "Active"), gt(Vouchers.ExpiresAt, Now)))
      .returning({ Id: Vouchers.Id, FaceValueMinor: Vouchers.FaceValueMinor, Currency: Vouchers.Currency })
    if (!V) {
      const [Mine] = await Tx.select({ Id: Vouchers.Id, FaceValueMinor: Vouchers.FaceValueMinor }).from(Vouchers)
        .where(and(eq(Vouchers.TenantId, TenantId), eq(Vouchers.PinHash, Hash), eq(Vouchers.Status, "Redeemed"), eq(Vouchers.RedeemedByAccountId, AccountId)))
      if (Mine) return { VoucherId: Mine.Id, CreditedMinor: Mine.FaceValueMinor, Replayed: true }
      throw new AppError("VOUCHER_INVALID", 404)
    }
    const [W] = await Tx.update(Wallets).set({ Balance: sql`${Wallets.Balance} + ${V.FaceValueMinor}` })
      .where(and(eq(Wallets.TenantId, TenantId), eq(Wallets.Id, WalletId), eq(Wallets.OwnerId, AccountId), eq(Wallets.Currency, V.Currency), ne(Wallets.Status, "Closed")))
      .returning({ Balance: Wallets.Balance })
    if (!W) throw new AppError("WALLET_NOT_FOUND", 404)
    await Tx.insert(LedgerEntries).values({ TenantId, WalletId, Amount: V.FaceValueMinor, BalanceAfter: W.Balance, ReferenceType: "Voucher", ReferenceId: V.Id, IdempotencyKey: `Voucher:${V.Id}` })
    return { VoucherId: V.Id, CreditedMinor: V.FaceValueMinor, Replayed: false }
  })
}
```

`B < 250` drops the bytes that would bias `% 10`. The route caps the body, applies the failure limiter (a `404` counts as a failure) and returns `Idempotent-Replayed: true` when `Replayed`. A throw after the voucher update (closed wallet) rolls the redemption back with it. `Vouchers` has a `CHECK (("Status" = 'Redeemed') = ("RedeemedAt" IS NOT NULL))`.

Other stacks: the same single `UPDATE … RETURNING` in any ORM (Laravel `where(...)->update()` and check the affected count, then read by id); HMAC with the platform's crypto library.

## Verify

- [ ] `[M]` 10 parallel redemptions of one PIN by 10 accounts: exactly one credit, nine `404`.
- [ ] `[M]` `SELECT` on `Vouchers` shows no column from which a PIN can be read; `grep` of logs after a test redemption finds no PIN.
- [ ] `[M]` Unknown, expired, blocked and other-tenant PINs return byte-identical responses.
- [ ] `[S]` A `Distributed` voucher fails until the dealer sale is recorded; blocking a range leaves its redeemed vouchers unchanged.
- [ ] `[S]` The sixth failed attempt within an hour returns `429` with `Retry-After`.
- [ ] `[A]` After adding a pepper version, vouchers hashed with the old one still redeem.

## Pitfalls

- **Unkeyed SHA-256 or bcrypt of the PIN** → offline brute force of a 10^14 space, or no indexed lookup → HMAC with a pepper.
- **Read the voucher, check status in code, then update** → two accounts both credited → one conditional `UPDATE`.
- **Vouchers active from printing** → a stolen carton is spendable → activate on the dealer sale.
- **"Already used" vs "invalid" messages** → attackers learn which guesses were real PINs → one `404`.

## Related

`domains/fintech/wallets.md` · `domains/commerce/gift-cards.md` · `backend/data/concurrency.md` · `security/enumeration-attacks.md` · `backend/reliability/rate-limit.md` · `domains/utilities/isp-subscriptions-quota.md` · `backend/data/money.md`
