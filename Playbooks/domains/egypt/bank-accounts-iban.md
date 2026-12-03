# Bank accounts and IBAN (Egypt and Gulf)

- **Situation:** collecting a customer's, vendor's, driver's or employee's bank account for refunds, payouts or salaries; "رقم الايبان", "IBAN غلط", the old local account number instead of the IBAN, which bank an IBAN belongs to, SWIFT/BIC for foreign transfers, Saudi, Emirati or Kuwaiti IBANs, someone changing the account to their own, masking on screens.
- **Skip when:** the payment provider collects and holds the account (we only keep its token). Payroll bank files are `domains/hr/payroll-bank-files.md`; payout flow, cooling-off and failures are `domains/fintech/payouts.md`; wallets are `domains/egypt/mobile-wallet-numbers.md`.
- **Decision:** an account is stored as a validated IBAN (country length from the SWIFT IBAN registry table, ISO 13616 mod-97 through the shared `ValidIban`, BBAN shape per country) plus the bank code parsed from its fixed position, encrypted with a keyed hash and `Last4`; we never generate an IBAN from a local account number, never treat a valid checksum as proof of ownership, and every change is a pending record approved before money moves. Codes, masks and approval rules are defaults when the project has none; the owner's payout rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | An IBAN field for refunds or occasional transfers |
| Standard | Regular payouts or salaries: bank code to bank name, encryption, hash, change approval |
| Advanced | Several countries, SWIFT transfers, bank-file adapters, provider account verification |

## Rules

### Minimum — always, never cut

- Normalise at the edge: `AsciiDigits` (`frontend/arabic-latin-numerals.md`), remove spaces and dashes, uppercase. Inputs over 64 characters → `400 VALIDATION_FAILED` before parsing.
- Validate with the shared `ValidIban` (`domains/hr/payroll-bank-files.md`): country length then mod-97 = 1. Then check the BBAN shape for the country (table below). Any failure → `400 VALIDATION_FAILED` with `Details: [{ Field: "Iban", Code: "iban_invalid" }]`, never echoing the value.
- Egyptian IBAN: `EG` + 2 check digits + 4-digit bank code + 4-digit branch code + 17-digit account = 29 characters (registry example `EG380019000500000000263180002`).
- Never compute an IBAN from a local account number: the bank's own conversion decides it. Ask the customer for the IBAN printed by the bank.
- A valid checksum proves the IBAN is well formed, not that the account exists or belongs to the person; the first payout or the bank's response is the proof.
- Store `IbanEncrypted`, `IbanHash` (keyed HMAC, for duplicates and lookups), `Last4`, `Country`, `BankCode`; never the plain IBAN in logs, URLs, analytics or errors (`security/personal-data.md`). Responses show `EG** **** … 0002`.
- Every read and write filters by `TenantId` and owner; another owner's account id → `404`.

### Standard — adds

- `Banks (Country, BankCode, NameAr, NameEn, Swift, IsActive)` is a reference table seeded by a migration from a list the owner confirms (for Egypt, the Central Bank's list); an unknown bank code saves with "bank not recognised" and a review flag, never a rejection, because new codes appear.
- Holder name is collected and compared with the party name using `domains/egypt/arabic-name-matching.md`; a weak match goes to review. Banks usually do not confirm the holder name to us in advance; confirm what the owner's bank offers.
- Changes create `PaymentAccounts` rows in `Pending`, approved by someone other than the requester, with the cooling period and notifications of `domains/fintech/payouts.md`; payouts read the approved, active row and snapshot it.
- The same `IbanHash` on two parties of the tenant is flagged for review before approval.
- SWIFT/BIC when needed: 8 or 11 characters, `^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$` (ISO 9362), country letters equal to the IBAN country.
- Display groups of 4 inside `<bdi dir="ltr">`; copy buttons copy the unspaced IBAN.

### Advanced — adds

- Account verification through the bank or provider API where one exists; the result is stored as evidence, never replaces approval.
- Foreign accounts outside the table are accepted only for countries the owner enables, with their registry length added in the same change and its tests.

## IBAN shapes (SWIFT IBAN registry, checked 2026-12)

| Country | Length | After `CCkk` |
|---|---|---|
| EG | 29 | bank 4 digits, branch 4 digits, account 17 digits |
| SA | 24 | bank 2 digits, account 18 letters or digits |
| AE | 23 | bank 3 digits, account 16 digits |
| KW | 30 | bank 4 letters, account 22 letters or digits |
| QA | 29 | bank 4 letters, account 21 letters or digits |
| BH | 22 | bank 4 letters, account 14 letters or digits |
| OM | 23 | bank 3 digits, account 16 letters or digits |

`ValidIban`'s length table in `domains/hr/payroll-bank-files.md` holds all seven; a new country is added there, with its tests, never in a second table.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `eg38 ٠٠١٩ 0005 0000 0000 2631 8000 2` | Normalised to `EG380019000500000000263180002`; valid; bank code `0019` |
| Same IBAN with one digit changed, or two digits swapped | Mod-97 fails → `400 VALIDATION_FAILED`, `iban_invalid` |
| 28-character Egyptian IBAN | Length fails → `400 VALIDATION_FAILED`, `iban_invalid` |
| Customer types a local account number | `400 VALIDATION_FAILED`, `iban_invalid`, with a hint to copy the IBAN from the bank app; never converted |
| Bank code missing from `Banks` | Saved with "bank not recognised", flagged for the admin to add the bank |
| Saudi `SA0380000000608010167519`, Kuwaiti `KW81CBKU0000000000001234560101` | Valid; bank codes `80` and `CBKU` |
| Driver changes the payout IBAN an hour before the weekly run | New row `Pending` and cooling off; this run pays the approved old account |
| Two vendors submit the same IBAN | Second flagged before approval (keyed hash match) |
| Attacker reads `/payment-accounts/{id}` of another vendor | `404`; masked values only, even for the owner |
| Data at 100×: 300,000 payees, duplicate check on every change | Lookup by indexed `("TenantId", "IbanHash")`; validation is pure CPU, microseconds per IBAN |
| Twice / parallel: the same change submitted twice | Partial unique `("TenantId", "PartyId") WHERE "Status" = 'Pending'`; the second returns the pending row |

## Example — Standard, Bun

```ts
import { AsciiDigits } from "@app/contracts/Digits"
import { ValidIban } from "@app/payments/Iban"

const Bban: Record<string, RegExp> = {
  EG: /^EG\d{2}(?<Bank>\d{4})(?<Branch>\d{4})\d{17}$/,
  SA: /^SA\d{2}(?<Bank>\d{2})[A-Z0-9]{18}$/,
  AE: /^AE\d{2}(?<Bank>\d{3})\d{16}$/,
  KW: /^KW\d{2}(?<Bank>[A-Z]{4})[A-Z0-9]{22}$/,
  QA: /^QA\d{2}(?<Bank>[A-Z]{4})[A-Z0-9]{21}$/,
  BH: /^BH\d{2}(?<Bank>[A-Z]{4})[A-Z0-9]{14}$/,
  OM: /^OM\d{2}(?<Bank>\d{3})[A-Z0-9]{16}$/,
}

export function ParseIban(Raw: string) {
  if (Raw.length > 64) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Iban", Code: "too_big", Params: { Max: 64 } }])
  const Iban = AsciiDigits(Raw).replace(/[\s-]/g, "").toUpperCase()
  const Shape = Bban[Iban.slice(0, 2)]?.exec(Iban)
  if (!Shape || !ValidIban(Iban)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Iban", Code: "iban_invalid" }])
  return { Iban, Country: Iban.slice(0, 2), BankCode: Shape.groups!.Bank, Last4: Iban.slice(-4) }
}

export const MaskIban = (Iban: string) => `${Iban.slice(0, 2)}** ${"**** ".repeat(Math.ceil((Iban.length - 8) / 4))}${Iban.slice(-4)}`
```

Checked under Bun 1.4.4 with `ValidIban` from `payroll-bank-files.md`: the registry examples for all seven countries parse (bank codes `0019`, `80`, `033`, `CBKU`, `DOHB`, `BMAG`, `018`); a changed digit, two swapped digits, a short IBAN and a German IBAN are rejected.

## Verify

- [ ] `[M]` No log line, URL or error body contains a full IBAN (grep the test logs for `EG\d{27}`).
- [ ] `[M]` No code builds an IBAN from parts.
- [ ] `[S]` A changed account cannot receive a payout before approval and the cooling period.
- [ ] `[A]` A country outside the table is refused until its row and tests are added.

## Pitfalls

- **Checksum only, no country length** → a valid-looking 28-character string accepted → registry length first.
- **Unknown bank code rejected** → customers of a new bank blocked → review flag.
- **Plain IBAN unique index** → plaintext in the database and index → keyed hash.

## Related

`domains/hr/payroll-bank-files.md` · `domains/fintech/payouts.md` · `domains/egypt/arabic-name-matching.md` · `security/personal-data.md` · `integrations/corporate-bank-payment-files.md` · `domains/egypt/mobile-wallet-numbers.md`
