# Customer accounts (storefront)

- **Situation:** shoppers sign up and sign in on the store ("حسابي"), login by phone and OTP, saved addresses and a default one, "my orders" list, customers who refuse COD parcels again and again, a customer deleting their account while orders and store credit exist, the same person as a customer of two stores on our platform, staff and customers mixed in one users table.
- **Skip when:** the mechanics are the problem: OTP codes `backend/auth/otp.md`, sessions `backend/auth/sessions.md`, changing the login phone `backend/auth/email-phone-change.md`, deletion grace periods `backend/auth/account-deletion.md`, address fields `domains/egypt/addresses-governorates.md`, duplicate customers `domains/crm/contacts-dedup.md`. This file is what a store adds on top.
- **Decision:** a customer is a `Customers` row per tenant (the same phone at two stores is two customers), identified by a normalised phone unique per tenant among non-deleted rows, signed in with phone OTP by default, in an auth realm separate from staff users so a customer token can never reach admin routes or another store; orders, addresses and balances hang off `CustomerId` and every customer route filters by both `TenantId` and the caller's `CustomerId`. Login method, limits and codes the project already has win over these defaults.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Phone OTP login, order history, one address |
| Standard | Address book with default, COD refusal rules, account deletion with retained orders, marketing consent |
| Advanced | Customer groups and B2B accounts, several stores per tenant sharing customers, social login |

## Rules

### Minimum — always, never cut

- `Customers(Id, TenantId, Phone, Email, Name, …)`: phone through `NormalizePhone` (`domains/egypt/phone-numbers.md`), unique `(TenantId, Phone) WHERE "IsDeleted" = false`; email optional, unique on `(TenantId, lower(Email))` among non-deleted rows.
- Customer tokens carry `TenantId` and `CustomerId` and an audience of the storefront; the admin API rejects them, and a token of store A presented at store B is `401` (`backend/data/multi-tenancy.md`).
- Every "my …" route (orders, addresses, invoices, returns, balances) filters by `TenantId` and the token's `CustomerId` in the query; another customer's id → `404`, never `403`.
- Sign-in by OTP to the phone, rate-limited per phone, per IP and per tenant; the response never says whether the phone has an account (`security/enumeration-attacks.md`).
- Editing the profile or an address never changes past orders: they keep their snapshots (`domains/commerce/cart-checkout.md`).

### Standard — adds

- Address book: up to 20 non-deleted addresses per customer (`409 ADDRESS_LIMIT_REACHED` beyond), one default by a partial unique index `(TenantId, CustomerId) WHERE "IsDefault" AND NOT "IsDeleted"`; switching the default locks the customer row, clears the old flag, then sets the new one.
- "My orders" is keyset-paginated by `(CreatedAt, Id)` with index `(TenantId, CustomerId, CreatedAt DESC, Id)`, 20 per page, from the order snapshot columns only (`backend/api/pagination.md`).
- COD refusals: a courier `ReturnToSender` on a COD order increments `CodRefusals` in the same transaction; at the tenant's threshold (default 2) `CodBlockedAt` is set and checkout offers prepaid methods only (`409 PAYMENT_METHOD_NOT_ALLOWED` for COD); staff can lift it with a reason (audited); broader signals are `domains/commerce/order-fraud-risk.md`.
- Verifying a phone also claims guest orders placed with it (`domains/commerce/guest-checkout.md`).
- Account deletion: blocked with `409 ACCOUNT_HAS_OPEN_ORDERS` while orders are not final; store credit or wallet balance must be refunded or forfeited per the owner's and lawyer's rule before deletion; then personal fields are anonymised, orders and invoices kept for the legal retention period (`backend/auth/account-deletion.md`, `security/privacy-law-egypt.md`).
- Marketing consent per channel (SMS, WhatsApp, email) with timestamp and source; ordering never implies consent (`domains/crm/email-campaigns.md`).
- Customer list and search for staff use the folded name `NameKeyV2` and the phone column, tenant-filtered (`backend/data/search.md`).

### Advanced — adds

- Customer groups (`Retail`, `Wholesale`, `VIP`) select price lists and payment terms (`domains/commerce/b2b-price-lists-credit-terms.md`); a B2B customer has several users under one company account with roles.
- Several storefronts of one tenant share `Customers` by design, with `StoreId` on orders (`domains/commerce/multi-store-multi-currency.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Same phone signs up at store A and store B on our platform | Two customer rows, one per tenant; no data visible across stores |
| Customer token of store A calls store B's API or an admin route | `401`; nothing returned |
| Customer requests `/orders/{id}` of another customer of the same store | `404 ORDER_NOT_FOUND` |
| Signup with a phone that belongs to a soft-deleted customer | Allowed by the partial unique index; the new account sees none of the old orders |
| Customer refuses the second COD parcel with threshold 2 | `CodBlockedAt` set in the same transaction as the status change; next checkout offers card or wallet only |
| Deletion requested with an order in `Shipped` | `409 ACCOUNT_HAS_OPEN_ORDERS`; retry after it is final |
| 21st address | `409 ADDRESS_LIMIT_REACHED`; nothing inserted |
| Old customers imported with phones in mixed formats and duplicates | Normalised in a migration; duplicates sent to the merge queue, never auto-merged (`domains/crm/contacts-dedup.md`) |
| Data at 100× (3M customers, 40 order-history reads/s) | Customer by unique `(TenantId, Phone)`; history by `(TenantId, CustomerId, CreatedAt DESC, Id)` keyset, 20 rows; no `COUNT(*)` of all orders per page |
| Twice / parallel: two "set default address" taps on different addresses | Customer row lock serialises them; the last one wins; never two defaults and never a unique-violation `500` |
| Twice / parallel: the same refusal webhook delivered twice | The shipment event dedupe stops the second (`domains/commerce/shipping.md`); `CodRefusals` rises once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Customers = pgTable("Customers", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  TenantId: uuid("TenantId").notNull(),
  Phone: text("Phone").notNull(),
  Email: text("Email"),
  Name: text("Name").notNull(),
  CodRefusals: integer("CodRefusals").notNull().default(0),
  CodBlockedAt: timestamp("CodBlockedAt", { withTimezone: true }),
  IsDeleted: boolean("IsDeleted").notNull().default(false),
}, (T) => [
  uniqueIndex("CustomersPhoneUq").on(T.TenantId, T.Phone).where(sql`${T.IsDeleted} = false`),
  uniqueIndex("CustomersEmailUq").on(T.TenantId, sql`lower(${T.Email})`).where(sql`${T.IsDeleted} = false AND ${T.Email} IS NOT NULL`),
])

export async function SetDefaultAddress(Tx: TTx, TenantId: string, CustomerId: string, AddressId: string) {
  await Tx.select({ Id: Customers.Id }).from(Customers).where(and(eq(Customers.TenantId, TenantId), eq(Customers.Id, CustomerId))).for("update")
  const [Mine] = await Tx.select({ Id: CustomerAddresses.Id }).from(CustomerAddresses)
    .where(and(eq(CustomerAddresses.TenantId, TenantId), eq(CustomerAddresses.CustomerId, CustomerId), eq(CustomerAddresses.Id, AddressId), eq(CustomerAddresses.IsDeleted, false)))
  if (!Mine) throw new AppError("ADDRESS_NOT_FOUND", 404)
  await Tx.update(CustomerAddresses).set({ IsDefault: false })
    .where(and(eq(CustomerAddresses.TenantId, TenantId), eq(CustomerAddresses.CustomerId, CustomerId), eq(CustomerAddresses.IsDefault, true)))
  await Tx.update(CustomerAddresses).set({ IsDefault: true })
    .where(and(eq(CustomerAddresses.TenantId, TenantId), eq(CustomerAddresses.CustomerId, CustomerId), eq(CustomerAddresses.Id, AddressId)))
}

export async function RecordCodRefusal(Tx: TTx, TenantId: string, CustomerId: string, Threshold: number, Now: Date) {
  const [Row] = await Tx.update(Customers).set({
    CodRefusals: sql`${Customers.CodRefusals} + 1`,
    CodBlockedAt: sql`CASE WHEN ${Customers.CodRefusals} + 1 >= ${Threshold} THEN COALESCE(${Customers.CodBlockedAt}, ${Now.toISOString()}::timestamptz) ELSE ${Customers.CodBlockedAt} END`,
  }).where(and(eq(Customers.TenantId, TenantId), eq(Customers.Id, CustomerId)))
    .returning({ CodRefusals: Customers.CodRefusals, CodBlockedAt: Customers.CodBlockedAt })
  return Row ?? null
}
```

`CustomerAddresses` is the table of `domains/egypt/addresses-governorates.md` plus `IsDefault` and the partial unique index from the rules. `RecordCodRefusal` runs in the transaction that applies the courier's `ReturnToSender` for a COD order.

Other stacks: Laravel or Django apps keep customers in their own guard/realm, never in the staff `users` table with a role flag.

## Verify

- [ ] `[M]` A storefront token calling an admin endpoint returns 401.
- [ ] `[M]` Customer B reading customer A's order or invoice id gets 404.
- [ ] `[S]` Two parallel default-address switches leave exactly one default.
- [ ] `[S]` The threshold-th COD refusal blocks COD at the next checkout.
- [ ] `[A]` A wholesale customer sees wholesale prices only after the group is assigned.

## Pitfalls

- **Customers and staff in one users table with a role column** → a customer token passes an admin check by mistake → separate realm and audience.
- **Global unique phone across tenants** → a shopper of store A cannot sign up at store B → unique per tenant.
- **Hard-deleting a customer** → orders and invoices lose their buyer, tax records broken → anonymise, keep orders.
- **"Phone not registered" on the login form** → account enumeration → same response either way.

## Related

`backend/auth/otp.md` · `backend/auth/account-deletion.md` · `domains/egypt/addresses-governorates.md` · `domains/commerce/guest-checkout.md` · `domains/crm/contacts-dedup.md` · `security/privacy-law-egypt.md`
