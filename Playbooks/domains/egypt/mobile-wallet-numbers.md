# Mobile wallet numbers and InstaPay addresses

- **Situation:** paying out to a driver's or seller's Vodafone Cash, Orange Cash, e& (Etisalat) Cash, WE Pay or bank wallet; refunds to a wallet; "رقم المحفظة", "ابعتلي على فودافون كاش", an InstaPay address (`name@instapay`), the wallet number differing from the login phone, a wallet on a number that was ported or recycled, "التحويل رجع المحفظة مش موجودة".
- **Skip when:** customers pay into our account with a wallet or InstaPay receipt (`domains/payments-egypt/wallets-instapay.md`) or through a gateway prompt (`domains/payments-egypt/gateway-checkout.md`). The phone number as identity and OTP target is `domains/egypt/phone-numbers.md`; bank IBANs are `domains/egypt/bank-accounts-iban.md`.
- **Decision:** a wallet destination is a typed record `(Kind, Provider, Address)` where a mobile wallet's address is the Egyptian mobile E.164 from `NormalizePhone` (type `Mobile` only), the provider is chosen by the user, never derived from the prefix, and an InstaPay address is stored lower-cased as typed; it is approved like any payout account (pending, cooling-off, snapshot on each payout) and proven only by a successful disbursement. Limits and fees are dated rows confirmed with the provider and the owner's accountant. Kinds, codes and limits below are defaults when the project has none; the owner's payout rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Occasional manual payouts or refunds to a wallet number |
| Standard | Regular disbursements through a provider API, approval and cooling-off, failure handling |
| Advanced | Several disbursement providers, routing per provider, limits per wallet per day and month, reconciliation |

## Rules

### Minimum — always, never cut

- Mobile wallet address: run `NormalizePhone` (`domains/egypt/phone-numbers.md`); only `Type = "Mobile"` and Egyptian numbers are accepted; failures are `400 VALIDATION_FAILED` on `Address` with `Code: "phone_not_mobile"` (landline) or `"country_not_supported"` (foreign number). No second phone parser.
- `Provider` is picked from a list (`VodafoneCash`, `OrangeCash`, `EtisalatCash`, `WePay`, `BankWallet`, `Other`); never inferred from `010`/`011`/`012`/`015`: numbers move between operators, and bank wallets work on any operator.
- The wallet number may differ from the account's login phone; it is a separate field, and the login phone is never assumed to be a wallet.
- InstaPay address (IPA): trimmed and lower-cased, must end in `@instapay` with 1–64 characters of letters, digits, `.`, `_` or `-` before it; anything else → `400 VALIDATION_FAILED` with `Code: "instapay_address_invalid"`. This shape matches the addresses in use; the exact allowed characters were not found in published Central Bank or InstaPay material (2026-12), so keep the rule loose and confirm with the bank.
- Wallet addresses are personal data: masked in lists (`010****5678`), never in URLs, logs or analytics (`security/personal-data.md`); reads and writes filter by `TenantId` and owner; another owner's id → `404`.
- A wallet's PIN or OTP is never asked for or stored; disbursement goes through the provider's API or a person, never by "logging in" to a wallet.

### Standard — adds

- `PayoutDestinations (TenantId, PartyId, Kind, Provider, Address, AddressHash, Status, ApprovedBy, ActiveFrom, LastSucceededAt)`: changes are `Pending`, approved by someone other than the requester, active after the cooling period, and snapshotted on each payout (`domains/fintech/payouts.md`).
- A destination counts as verified only after one successful disbursement (`LastSucceededAt`); the first payout to a new destination may be capped (default: the owner's amount) until then.
- Provider errors are mapped to stable codes on the payout: `WalletNotFound`, `WalletLimitExceeded`, `WalletSuspended`, `ProviderTimeout`; a not-found or suspended wallet moves the destination to `NeedsUpdate` and notifies the payee; the money returns to their balance.
- Per-wallet limits (per transaction, per day, per month) and fees are `SystemSettings` rows with `EffectiveFrom`, confirmed with the provider; a payout above the limit is split only if the owner allows splitting, otherwise held with `WALLET_LIMIT_EXCEEDED`.
- The same `AddressHash` on two parties of a tenant is flagged before approval.

### Advanced — adds

- Several disbursement providers behind one interface; routing by `Provider` and by provider health; each call carries the payout id as its idempotency key (`backend/reliability/outbound-calls.md`).
- Daily reconciliation of disbursements against the provider's report (`domains/fintech/reconciliation.md`).
- Recycled numbers: a destination unused for the policy period (default 12 months) is re-confirmed by the payee before the next payout (`domains/egypt/phone-numbers.md` Advanced).

## Facts to confirm (dated)

| Fact | Status (2026-12) |
|---|---|
| Wallet transaction, daily and monthly limits | Set by the Central Bank and each provider, changed several times: dated rows per provider |
| Disbursement fees | Contract with the provider: dated rows |
| IPA allowed characters and length | Not found in published material: loose rule above |
| Whether a provider returns the holder's name before transfer | Ask the provider; most disbursement APIs we know of do not |

## Edge cases

| Case | Expected behaviour |
|---|---|
| `٠١٠١٢٣٤٥٦٧٨` as a Vodafone Cash wallet | `NormalizePhone` → `+201012345678`, `Mobile`; provider as chosen |
| `011…` number chosen as Vodafone Cash | Accepted: the prefix proves nothing; a provider `WalletNotFound` later moves it to `NeedsUpdate` |
| Landline `0223456789` | `400 VALIDATION_FAILED`, `phone_not_mobile` |
| `Ahmed.Ali@InstaPay ` | Stored `ahmed.ali@instapay` |
| `ahmed@gmail.com` or `@instapay` alone | `400 VALIDATION_FAILED`, `instapay_address_invalid` |
| Payout above the provider's daily limit with splitting off | Held `WALLET_LIMIT_EXCEEDED`; payee told; nothing sent |
| Provider times out on a disbursement | Payout stays `Submitted`; resolved by status lookup with the same idempotency key, never re-sent as new |
| Seller changes the wallet an hour before the weekly run | New destination pending; this run pays the approved one |
| Attacker submits another party's destination id in a payout request | `404`; destination loaded with `TenantId` and owner |
| Data at 100×: 40,000 driver payouts every Thursday | One provider batch per chunk of the provider's batch size; destinations read by index `("TenantId", "PartyId", "Status")`; no per-payout lookup query in a loop |
| Twice / parallel: payout job runs twice for the same period | Unique `(TenantId, RecipientId, Currency, PeriodKey)` on payouts: one payout; the provider sees one idempotency key |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { NormalizePhone } from "@app/contracts/Phone"

const WalletProviders = ["VodafoneCash", "OrangeCash", "EtisalatCash", "WePay", "BankWallet", "Other"] as const

const Invalid = (Code: string) => new AppError("VALIDATION_FAILED", 400, [{ Field: "Address", Code }])

export function ParseWalletDestination(Kind: "MobileWallet" | "InstaPay", Provider: (typeof WalletProviders)[number] | null, Input: string) {
  if (Input.length > 80) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Address", Code: "too_big", Params: { Max: 80 } }])
  if (Kind === "InstaPay") {
    const Address = Input.trim().toLowerCase()
    if (!/^[a-z0-9._-]{1,64}@instapay$/.test(Address)) throw Invalid("instapay_address_invalid")
    return { Kind, Provider: "InstaPay", Address }
  }
  if (!Provider || !WalletProviders.includes(Provider)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Provider", Code: "invalid_value" }])
  const { Phone, Type } = NormalizePhone(Input, "Address")
  if (Type === "Foreign") throw Invalid("country_not_supported")
  if (Type !== "Mobile") throw Invalid("phone_not_mobile")
  return { Kind, Provider, Address: Phone }
}
```

Checked under Bun 1.4 with `NormalizePhone` from `phone-numbers.md` and `libphonenumber-js/max`: `٠١٠١٢٣٤٥٦٧٨` gives `+201012345678`; a Cairo landline gives `phone_not_mobile`; `+966501234567` gives `country_not_supported`; `Ahmed.Ali@InstaPay ` gives `ahmed.ali@instapay`; `ahmed@gmail.com` and `@instapay` are refused.

## Verify

- [ ] `[M]` No code maps a phone prefix to a wallet provider.
- [ ] `[M]` Wallet numbers in logs and responses are masked.
- [ ] `[S]` A new destination cannot be paid before approval and cooling-off; the first successful payout sets `LastSucceededAt`.
- [ ] `[A]` A replayed disbursement call with the same idempotency key creates one transfer at the provider (sandbox test).

## Pitfalls

- **Provider from prefix** → payouts fail after number porting or for bank wallets → user's choice.
- **Using the login phone as the wallet** → money sent to a number with no wallet, or to the wrong person after a number change → separate field, approved.
- **Retrying a timed-out disbursement as new** → paid twice → same idempotency key, status lookup.

## Related

`domains/egypt/phone-numbers.md` · `domains/fintech/payouts.md` · `domains/payments-egypt/wallets-instapay.md` · `domains/egypt/bank-accounts-iban.md` · `domains/fintech/reconciliation.md` · `backend/reliability/outbound-calls.md`
