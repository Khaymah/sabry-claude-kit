# Supplier master and vendor controls

- **Situation:** the supplier list (ملف الموردين): adding a supplier, tax card and commercial register, approved vendor list, blocking a supplier, "the supplier emailed that they changed their bank account" (the classic transfer fraud), the same supplier entered twice, an employee who owns or is related to a supplier (تعارض مصالح), supplier rating by delivery and quality, documents that expire.
- **Skip when:** marketplace sellers onboarding themselves (`domains/marketplace/vendor-onboarding.md`); paying suppliers (`domains/accounting/accounts-payable.md`) beyond the bank-detail rules here.
- **Decision:** a supplier is approved through `backend/workflows/approvals.md` by someone other than its creator before any PO or payment, is unique per tenant by tax registration number, and its bank account changes are separate rows that stay `Pending` until a second user verifies them by calling back a phone number already on file before the request, then wait a cooling period before any payment uses them; bank account, phone and address are matched by keyed hash against employees and other suppliers, and declared conflicts bar that employee from approving, evaluating or paying the supplier. Statuses, cooling days and codes are defaults when the project has none and the owner's policy wins; the two-person bank change, encryption of account numbers, the tenant filter and validation at the edge are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Supplier list with tax number, approval, verified bank changes |
| Standard | Conflict declarations and matching, document expiry, blocking with payment hold, duplicate detection, scorecards |
| Advanced | Supplier portal self-service, sanctions or blacklist screening, risk tiers with periodic re-verification |

## Rules

### Minimum — always, never cut

- `Suppliers(Id, TenantId, Code, LegalName, NameKey, TaxRegistrationNo, CommercialRegNo, Status, PaymentsHeld, Version)`, statuses `Draft → PendingApproval → Approved → Blocked | Inactive`; unique `(TenantId, TaxRegistrationNo)` where not null → `409 SUPPLIER_DUPLICATE` with the existing id; `NameKey` = `NameKeyV2(LegalName)` (`domains/egypt/arabic-text-search.md`) for the similar-name warning.
- POs, RFQ invites and payments require `Status = 'Approved'` checked in the same transaction (`409 SUPPLIER_NOT_APPROVED`, `409 SUPPLIER_BLOCKED`); the creator cannot approve the supplier (`403 SELF_APPROVAL_FORBIDDEN`).
- `SupplierBankAccounts(Id, TenantId, SupplierId, IbanEncrypted, IbanHash, Last4, Status, RequestedBy, Source, VerifiedBy, VerifiedVia, CallbackPhone, ConflictClearedBy, ActiveFrom, CreatedAt)`: IBAN encrypted, looked up by a keyed hash computed with the same key as `EmployeePaymentAccounts.IbanHash` (`domains/hr/payroll-bank-files.md`), shown as last 4 only (`security/personal-data.md`); partial unique indexes on `(TenantId, SupplierId)` allow one `Active` row and one row in `Pending` or `Verified` per supplier.
- A change never edits the active row: it inserts a `Pending` row, notifies the supplier's existing contacts through the outbox, and leaves payments on the old verified account.
- Verification is by a different user than the requester (`403 SELF_VERIFICATION_FORBIDDEN`), records the call-back to a phone in `SupplierContacts` that was on file at least 30 days before the request (never one from the request letter or email), and sets `ActiveFrom = now() + 72 hours`; the payment run snapshots the account it used (`domains/fintech/payouts.md` cooling rule).
- IBAN validated at the edge with the shared `ValidIban` of `domains/hr/payroll-bank-files.md` (country length, Egyptian IBANs 29 characters, mod-97 checksum) → `400 VALIDATION_FAILED`, never echoing the value; names 1–200 characters; tax number digits only after mapping Arabic-Indic digits.

### Standard — adds

- On every bank, phone or address change, the keyed hashes are compared with employees' payroll accounts and contacts (`domains/hr/payroll-bank-files.md`) and with other suppliers; a match with an employee → `409 BANK_ACCOUNT_CONFLICT` until compliance clears it with a reason; a match with another supplier flags both as linked (used by `domains/procurement/rfq-tendering.md`).
- `ConflictDeclarations(TenantId, UserId, SupplierId, Relation, DeclaredAt)` from an annual declaration and per-RFQ declarations; the approval eligibility check of `domains/procurement/approval-limits.md` reads it.
- A contact change (phone, email) has its own 30-day age before it can serve as a call-back number, so a fraudster cannot change the phone and the bank account in one go.
- Documents (tax card, commercial register, VAT certificate) carry expiry dates with reminders as in `domains/hr/employee-documents.md`; an expired commercial register blocks new POs (`409 SUPPLIER_DOCUMENTS_EXPIRED`) unless the owner makes it a warning.
- Blocking stops new POs and invites at once; `PaymentsHeld` (set when blocking for fraud) also stops payment runs from claiming its bills; unblocking needs a reason, both audited (`backend/data/audit-log.md`).
- Scorecards are computed, never typed: on-time delivery from GRN dates against PO promised dates, rejection rate from `domains/inventory/receiving-quality-inspection.md`, price variance from `domains/procurement/three-way-match.md`, stored as monthly rows.

### Advanced — adds

- Supplier portal: suppliers edit contacts and request bank changes themselves after login with a second factor; the same pending, call-back and cooling flow applies.
- Screening against the owner's blacklist or sanctions list at creation and on each change, re-run when the list updates.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Email "our bank changed", from a look-alike domain, with a signed letter | Row stays `Pending`; call-back goes to the phone on file; nothing is paid to the new IBAN |
| The clerk who entered the change tries to verify it | `403 SELF_VERIFICATION_FORBIDDEN` |
| Payment run 10 hours after verification | Uses the old verified account (or waits if none) until `ActiveFrom` passes |
| New IBAN equals an employee's payroll IBAN | `409 BANK_ACCOUNT_CONFLICT`; compliance alerted; supplier not payable to it |
| Phone changed yesterday, bank change today, call-back to the new phone | Refused: the call-back phone must be on file 30 days before the request |
| Second supplier with the same tax number | `409 SUPPLIER_DUPLICATE { ExistingId }` |
| "شركة النور للتوريدات" vs "شركه النور للتوريدات" | Same `NameKey` → warning with the existing supplier; saving needs a reason |
| PO raised for a `Blocked` supplier, or its bill in a payment run while `PaymentsHeld` | `409 SUPPLIER_BLOCKED`; the run skips the bill and reports it |
| IBAN `EG38001900050000000026318000` (28 characters) or a bad checksum | `400 VALIDATION_FAILED` on `Iban` |
| Supplier id of another tenant | `404 SUPPLIER_NOT_FOUND` |
| Data at 100×: 50k suppliers, 20k employees, matching on every change | Lookups by the indexed keyed-hash columns (`("TenantId", "IbanHash")` on both tables), never decrypt-and-scan |
| Twice / parallel: two bank change requests for one supplier at once | Partial unique `("TenantId", "SupplierId") WHERE "Status" IN ('Pending', 'Verified')`: one row; the other's `23505` (read with `PgCode`) → `409 BANK_CHANGE_PENDING` |
| Twice / parallel: verification clicked twice | Guarded `Pending → Verified` update: one verification, one audit row; the second returns the current state |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function VerifyBankChange(Ctx: TCtx, SupplierId: string, AccountId: string, Input: { CallbackPhone: string; SpokeWith: string }) {
  return db.transaction(async (Tx) => {
    const [Account] = await Tx.select().from(SupplierBankAccounts)
      .where(and(eq(SupplierBankAccounts.TenantId, Ctx.TenantId), eq(SupplierBankAccounts.SupplierId, SupplierId), eq(SupplierBankAccounts.Id, AccountId))).for("update")
    if (!Account) throw new AppError("BANK_ACCOUNT_NOT_FOUND", 404)
    if (Account.Status !== "Pending") return { Status: Account.Status }
    if (Account.RequestedBy === Ctx.UserId) throw new AppError("SELF_VERIFICATION_FORBIDDEN", 403)
    const [Phone] = await Tx.select({ Id: SupplierContacts.Id }).from(SupplierContacts)
      .where(and(eq(SupplierContacts.TenantId, Ctx.TenantId), eq(SupplierContacts.SupplierId, SupplierId), eq(SupplierContacts.Phone, NormalizePhone(Input.CallbackPhone)),
        lte(SupplierContacts.CreatedAt, sql`${Account.CreatedAt.toISOString()}::timestamptz - interval '30 days'`), isNull(SupplierContacts.RemovedAt)))
    if (!Phone) throw new AppError("CALLBACK_PHONE_NOT_TRUSTED", 409)
    const [Employee] = await Tx.select({ Id: EmployeePaymentAccounts.EmploymentId }).from(EmployeePaymentAccounts)
      .where(and(eq(EmployeePaymentAccounts.TenantId, Ctx.TenantId), eq(EmployeePaymentAccounts.IbanHash, Account.IbanHash))).limit(1)
    if (Employee && !Account.ConflictClearedBy) throw new AppError("BANK_ACCOUNT_CONFLICT", 409)
    await Tx.update(SupplierBankAccounts)
      .set({ Status: "Verified", VerifiedBy: Ctx.UserId, VerifiedVia: "CallBack", CallbackPhone: NormalizePhone(Input.CallbackPhone), ActiveFrom: sql`now() + interval '72 hours'` })
      .where(and(eq(SupplierBankAccounts.TenantId, Ctx.TenantId), eq(SupplierBankAccounts.Id, AccountId), eq(SupplierBankAccounts.Status, "Pending")))
    await WriteAudit(Tx, { TenantId: Ctx.TenantId, ActorId: Ctx.UserId, Action: "SupplierBank.Verified", EntityType: "Supplier", EntityId: SupplierId, Changes: { AccountId, Last4: Account.Last4, SpokeWith: Input.SpokeWith.slice(0, 200) } })
    await Enqueue(Tx, Ctx.TenantId, "NotifySupplierBankChange", { SupplierId, AccountId })
    return { Status: "Verified" }
  })
}
```

`Account.CreatedAt` is a `Date`, so it is passed as `toISOString()` with `::timestamptz` (the driver throws on a `Date` in a raw `sql` template). A job promotes `Verified` rows whose `ActiveFrom` has passed: in one transaction it retires the current `Active` row and activates the new one, so the partial unique index never sees two. The notification goes to the contacts that existed before the request, never to new ones. `NormalizePhone` is `domains/egypt/phone-numbers.md`.

## Verify

- [ ] `[M]` The requester of a bank change cannot verify it; a call-back phone added after the request is refused.
- [ ] `[M]` A payment run inside the cooling window pays the old account or skips the bill.
- [ ] `[M]` No API response or log line contains a full IBAN.
- [ ] `[S]` A supplier IBAN equal to an employee's payroll IBAN returns 409 and alerts compliance.
- [ ] `[S]` A declared conflict removes that user from the supplier's approvals and RFQ committees.
- [ ] `[A]` A blacklist update re-screens existing suppliers and blocks a match.

## Pitfalls

- **Bank details edited in place on the supplier form** → one compromised email redirects every payment → pending row, call-back, cooling.
- **Call-back to the number in the change request** → the fraudster answers → a number on file before the request.
- **Plain IBAN in a unique index or log** → data exposure and no safe matching → keyed hash plus encryption.

## Related

`domains/fintech/payouts.md` · `domains/accounting/accounts-payable.md` · `domains/procurement/approval-limits.md` · `domains/procurement/rfq-tendering.md` · `security/personal-data.md` · `domains/marketplace/vendor-onboarding.md`
