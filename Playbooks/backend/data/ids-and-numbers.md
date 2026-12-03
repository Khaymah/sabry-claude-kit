# Ids and human-facing numbers

- **Situation:** choosing the primary key type, uuid or auto-increment, "order number like ORD-2026-000123", invoice or receipt numbering per branch, ids in URLs, short codes for links or vouchers, a tracking page anyone can open with a number, client-generated ids for offline apps, bigint ids breaking in JavaScript.
- **Skip when:** legal gapless numbering for tax documents: `domains/billing/vat-egypt.md` and `domains/accounting/journal-entries.md` own it; this file links to them.
- **Decision:** keep the project's primary key type; new tables in a new project use UUIDv7 (`Stacks/Database.md`). Primary keys are never shown as business numbers and never act as secrets: human-facing numbers are a separate column, unique per tenant, from a per-tenant counter row; anything that grants access without login (tracking, share, voucher) is a separate random token. Number formats and prefixes are defaults when the project has none; tenant-scoped lookups, ids validated at the edge and random secrets for public access are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Keys and numbers kept separate, unique per tenant, validated ids |
| Standard | Counter rows per tenant, kind and year; short codes; client-generated ids for offline |
| Advanced | Gapless legal series, per-device series, prefixed public ids (`ord_…`) for a public API |

## Rules

### Minimum — always, never cut

- One id type per project. Existing `serial`/`bigint` keys stay; never rewrite primary keys to change style.
- `bigint` ids are strings on the wire and `BigInt` in code; JSON numbers above 2^53 change value silently (`backend/api/request-validation.md`).
- Every lookup by id or number carries the tenant filter; not found or not yours → `404`, so sequential numbers cannot be probed.
- Sequential ids and numbers are not secrets: a page reachable without login (order tracking, invoice view, referral) needs a random token of at least 128 bits, or the number plus a second factor the customer has (last 4 digits of the phone).
- UUIDv7 embeds its creation time to the millisecond: fine for records, not for ids whose creation time is sensitive; use a random v4 token there.

### Standard — adds

- Human numbers (`OrderNumber`, `TicketNumber`) come from `DocumentCounters(TenantId, Kind, Year, Last)` with `INSERT … ON CONFLICT DO UPDATE SET "Last" = "Last" + 1 RETURNING` in the same transaction as the insert; `UNIQUE ("TenantId", "Number")` on the document table is the real guard.
- The year (or month) in a number is taken in the tenant's zone (`backend/data/time-zones.md`), never UTC: an order at 00:30 Cairo on 1 January is in the new year.
- Gaps from rolled-back transactions are acceptable for operational numbers; documents that must be gapless follow `domains/billing/vat-egypt.md`.
- Short codes (vouchers, invite codes, Fawry-style references) use Crockford base32 from `crypto.getRandomValues`, length from the collision budget (10 chars = 50 bits), a unique index and up to 3 retries on conflict.
- Offline or mobile clients may generate the UUID of a new record so retries are idempotent; the server validates the format, scopes uniqueness by tenant, and answers the same `201` body when the existing row has the same content, `409 ID_CONFLICT` when it differs.
- Numbers are formatted once (`ORD-2026-000123`) and stored; searches by number hit the unique index, not a computed expression.

### Advanced — adds

- Public APIs expose prefixed ids (`ord_01J…`) mapped in the serializer; prefixes make support logs readable and catch ids pasted into the wrong endpoint.
- PostgreSQL 18 `uuidv7()` as the column default where the database version allows; otherwise the app generates it.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two orders created at the same moment in one tenant | The counter row's upsert serialises them; numbers 124 and 125; never a duplicate |
| Attacker: walks `ORD-2026-000124`, `…125` on the public tracking page | Not found without the matching phone suffix or token; same `404` and rate limit for every miss |
| Another tenant's order id in `GET /orders/:Id` | `404 ORDER_NOT_FOUND` |
| Order at 00:30 Cairo on 2027-01-01 (22:30 UTC on 31 Dec) | Number `ORD-2027-000001` |
| Bigint id `9007199254740993` sent as a JSON number | `400`; sent as a string it stays exact |
| Transaction rolls back after taking number 126 | Gap at 126 for operational numbers; gapless series use their own playbook |
| Offline app retries a create with the same client UUID | Same `201` and body; a different body under that UUID → `409 ID_CONFLICT` |
| Short code collision on insert | Unique index rejects it; a new code is drawn, at most 3 times, then `500` with an alert |
| Existing table with `serial` keys, new table added | New table follows the project's existing type, not UUIDv7 |
| Data at 100×: 50M rows, 2,000 inserts/s | UUIDv7 or `bigint identity` keep inserts at the right edge of the B-tree; random v4 keys would split pages and bloat the index; the counter row per tenant, kind and year is the hot spot: its lock is held until commit, so the number is taken as the last statement before commit, and one tenant's kind tops out near one commit per lock hold (a few hundred numbers/s at 2–3 ms commits); past that, a Postgres sequence per tenant and kind (gaps allowed) |
| Twice / parallel: the same create request retried after a timeout | Idempotency key (`backend/reliability/idempotency.md`) returns the first order and its number; no second number taken |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const DocumentCounters = pgTable("DocumentCounters", {
  TenantId: uuid("TenantId").notNull().references(() => Tenants.Id),
  Kind: text("Kind").notNull(),
  Year: integer("Year").notNull(),
  Last: integer("Last").notNull(),
}, (T) => [primaryKey({ columns: [T.TenantId, T.Kind, T.Year] })])

export async function NextNumber(Tx: TTx, TenantId: string, Kind: string, Year: number) {
  const [Row] = await Tx.insert(DocumentCounters)
    .values({ TenantId, Kind, Year, Last: 1 })
    .onConflictDoUpdate({ target: [DocumentCounters.TenantId, DocumentCounters.Kind, DocumentCounters.Year], set: { Last: sql`${DocumentCounters.Last} + 1` } })
    .returning({ Last: DocumentCounters.Last })
  return Row.Last
}

export const TenantYear = (At: Date, Zone: string) => Number(new Intl.DateTimeFormat("en-CA", { timeZone: Zone, year: "numeric" }).format(At))

export async function CreateOrder(Tx: TTx, TenantId: string, Zone: string, Now: Date, Input: TNewOrder) {
  const Year = TenantYear(Now, Zone)
  const Seq = await NextNumber(Tx, TenantId, "Order", Year)
  const OrderNumber = `ORD-${Year}-${String(Seq).padStart(6, "0")}`
  const [Order] = await Tx.insert(Orders).values({ ...Input, TenantId, Number: OrderNumber, TrackingToken: RandomToken() }).returning({ Id: Orders.Id, Number: Orders.Number })
  return Order
}

const Crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
export const ShortCode = (Length = 10) => Array.from(crypto.getRandomValues(new Uint8Array(Length)), (B) => Crockford[B & 31]).join("")
export const RandomToken = () => Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url")
```

`Orders` has `UNIQUE ("TenantId", "Number")` and `UNIQUE ("TrackingToken")`. In the order's transaction, stock checks and other slow work run before `CreateOrder`, so the counter row stays locked only from the number to the commit. `B & 31` is unbiased because 256 is a multiple of 32.

## Verify

- [ ] `[M]` 50 parallel creates in one tenant produce 50 distinct consecutive numbers.
- [ ] `[M]` The public tracking route never resolves by number alone.
- [ ] `[S]` An order created at 22:30 UTC on 31 December gets next year's number.
- [ ] `[S]` A bigint id above 2^53 round-trips exactly through the API.
- [ ] `[S]` Replaying an offline create with the same UUID and body returns the same record.

## Pitfalls

- **`MAX("Number") + 1` in JS** → duplicates under concurrency → counter row upsert plus a unique index.
- **Primary key as invoice number** → gaps and cross-tenant sequences visible to customers → separate per-tenant number.
- **Tracking link `/track/ORD-2026-000124`** → anyone reads every order → random token or a second factor.
- **Year from `getFullYear()` on a UTC server** → New Year orders numbered in the old year → tenant zone.

## Related

`Stacks/Database.md` · `domains/billing/vat-egypt.md` · `domains/accounting/journal-entries.md` · `backend/data/multi-tenancy.md` · `backend/reliability/idempotency.md` · `backend/data/time-zones.md`
