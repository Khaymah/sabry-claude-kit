# Customer 360 view

- **Situation:** "عايز اشوف كل حاجة عن العميل في شاشة واحدة": profile, open deals, orders and balance, tickets, last calls and WhatsApp messages, consent, segments; the customer screen is slow for big accounts; a rep should not see the customer's balance; "the rep copied the customers' phone numbers"; opening a merged contact's old link.
- **Skip when:** the screen shows one module's data only (the timeline alone is `domains/crm/activities-timeline.md`). Generic aggregation endpoints: `backend/api/bff-aggregation.md`.
- **Decision:** the 360 view is one read endpoint that loads the contact through the CRM scope (out of scope or another tenant → `404`), then runs a fixed list of section queries in parallel, each against its own module's tables, each filtered by tenant and by its own permission, each capped (latest 5 rows plus a capped count) and time-boxed, so one slow or forbidden section returns `Unavailable` or `Hidden` instead of failing the page; headline numbers (lifetime value, open tickets, last contact) come from a `ContactSummaries` row recomputed from the source tables by idempotent jobs, never incremented by hand. Names and defaults apply when the project has none; the owner's sections and permissions win. Tenant and scope filter, per-section permission and PII masking are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Profile, open leads and last activities on one screen |
| Standard | Orders, balance, tickets, consent and segments; field permissions; summary row; phone masking |
| Advanced | Data from external systems (ERP, billing) with timeouts, key accounts with 100k+ rows, reveal auditing and export limits |

## Rules

### Minimum — always, never cut

- The contact is loaded with `InCrmScope` (`domains/crm/territories-teams.md`); not found, out of scope or another tenant → `404 NOT_FOUND`. Every section query also carries `TenantId` and the contact id, never a client-sent list of ids.
- A merged contact id resolves to its survivor (`MergedIntoId` chain, `domains/crm/contacts-dedup.md`); the response carries `MergedFrom` so the client can update its link.
- Each section returns at most 5 latest rows and a count capped at 99 (`99+`); full lists are separate paged endpoints (`backend/api/pagination.md`).
- No `SELECT *`: each section names its columns; bodies of notes and messages are not loaded in the summary.

### Standard — adds

- Sections are a fixed list in code: `Profile`, `Deals`, `Orders`, `Balance`, `Tickets`, `Activities`, `Tasks`, `Consent`, `Segments`. Each declares the permission it needs (`Orders` and `Balance` need `Customers.ViewFinance`, `Tickets` needs `Tickets.Read`); a missing permission returns `{ Status: "Hidden" }` for that section, not `403` for the page.
- Sections run in parallel, each in its own short read with `SET LOCAL statement_timeout = '800ms'`; a timeout or error returns `{ Status: "Unavailable" }` and is logged with the section name; the page still answers `200`.
- `ContactSummaries(TenantId, ContactId, OpenTickets, OpenDeals, LastContactAt, RecomputedAt)` plus `ContactLifetimeValues(TenantId, ContactId, Currency, LifetimeValueMinor)` (one row per currency, unique on all three keys) are recomputed from source rows by a job triggered from the outbox on order, payment, refund, ticket and activity events; the job sets values from a fresh query, so duplicates and reordering are harmless.
- Lifetime value = paid amounts minus refunds per currency (`backend/data/money.md`); a contact with EGP and USD orders shows two values.
- Phone and email are masked for roles without `Contacts.ViewIdentifiers` (`0101•••5678`); revealing the full value is a separate request that writes an audit row (`backend/data/audit-log.md`) and counts towards a daily reveal limit per user (default 100), the common guard against reps copying the customer list.
- Consent shows the current state per channel and purpose and the last change (`domains/crm/consent-unsubscribes.md`), read-only for reps.
- Search for the screen by phone goes through `NormalizePhone`; by name through `NameKeyV2` (`domains/egypt/arabic-text-search.md`); results use the same scope.

### Advanced — adds

- External sections (ERP balance, billing system) call the provider through `backend/reliability/outbound-calls.md` with a 1 s timeout and a 60 s cache keyed by tenant and contact; their failure is `Unavailable`, never a blocked page.
- Key accounts with very large histories read the summary row and paged endpoints only; the summary is refreshed at most once a minute per contact (debounced job key).
- Bulk export of contacts with identifiers needs its own permission, is a job, and is logged with row counts.

## Edge cases

| Case | Expected behaviour |
|---|---|
| A rep opens the 360 of a contact owned by another team, or another tenant's id | `404 NOT_FOUND`; no section runs |
| A rep without finance permission opens their own customer | `200`; `Orders` and `Balance` are `{ Status: "Hidden" }`; other sections load |
| The ERP balance call takes 5 s | That section is `Unavailable` after 1 s; the page answers within its budget |
| Old link to a contact merged twice (A → B → C) | Answers with C's view and `MergedFrom: A` |
| Contact with orders in EGP and USD and a USD refund | Two lifetime values, each net of its refunds; nothing added across currencies |
| The order event and the refund event reach the summary job in reverse order | Each run recomputes from the tables; the final summary is the same |
| A rep reveals 101 phone numbers in a day | The 101st reveal → `429 RATE_LIMITED`; all 100 earlier reveals are in the audit log |
| Old contacts with no summary row | The page computes the summary sections live once (capped) and enqueues a recompute; never shows zeros as facts |
| Data at 100×: a key account with 300k orders and 1M activities | Sections read `(TenantId, ContactId, CreatedAt DESC)` indexes with `LIMIT 5` and a capped count (`LIMIT 100` subquery); headline numbers from `ContactSummaries` |
| Twice / parallel: the summary job is enqueued 20 times during an import | `singletonKey` `Summary:<TenantId>:<ContactId>` on a `stately` queue keeps at most one queued and one running; a duplicate run writes the same values |

## Example — Standard, Bun + Hono + Drizzle

```ts
const PgCode = (E: unknown) => { const C = (E as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (E as { code?: string }).code }

type TSection<T> = { Status: "Ok"; Data: T } | { Status: "Hidden" } | { Status: "Unavailable" }

async function RunSection<T>(Allowed: boolean, Name: string, Load: (Tx: TTx) => Promise<T>): Promise<TSection<T>> {
  if (!Allowed) return { Status: "Hidden" }
  try {
    const Data = await db.transaction(async (Tx) => {
      await Tx.execute(sql`SET LOCAL statement_timeout = '800ms'`)
      return Load(Tx)
    }, { accessMode: "read only" })
    return { Status: "Ok", Data }
  } catch (Err) {
    Logger.warn({ Section: Name, Code: PgCode(Err) ?? "unknown" }, "customer 360 section failed")
    return { Status: "Unavailable" }
  }
}

export async function Customer360(Ctx: TCrmCtx, RequestedId: string) {
  const Contact = await ResolveSurvivor(Ctx, RequestedId)
  if (!Contact) throw new AppError("NOT_FOUND", 404)
  const T = Ctx.TenantId
  const [DealsPart, OrdersPart, TicketsPart, SummaryPart] = await Promise.all([
    RunSection(true, "Deals", (Tx) => Tx.select({ Id: Leads.Id, StageId: Leads.StageId, AmountMinor: Leads.AmountMinor, Currency: Leads.Currency })
      .from(Leads).where(and(eq(Leads.TenantId, T), eq(Leads.ContactId, Contact.Id), eq(Leads.Status, "open"))).orderBy(desc(Leads.CreatedAt)).limit(5)),
    RunSection(Ctx.Can("Customers.ViewFinance"), "Orders", (Tx) => Tx.select({ Id: Orders.Id, Number: Orders.Number, TotalMinor: Orders.TotalMinor, Currency: Orders.Currency, CreatedAt: Orders.CreatedAt })
      .from(Orders).where(and(eq(Orders.TenantId, T), eq(Orders.ContactId, Contact.Id))).orderBy(desc(Orders.CreatedAt)).limit(5)),
    RunSection(Ctx.Can("Tickets.Read"), "Tickets", (Tx) => Tx.select({ Id: Tickets.Id, Number: Tickets.Number, Status: Tickets.Status })
      .from(Tickets).where(and(eq(Tickets.TenantId, T), eq(Tickets.ContactId, Contact.Id))).orderBy(desc(Tickets.CreatedAt)).limit(5)),
    RunSection(true, "Summary", (Tx) => Tx.select().from(ContactSummaries).where(and(eq(ContactSummaries.TenantId, T), eq(ContactSummaries.ContactId, Contact.Id)))),
  ])
  return { Contact: MaskIdentifiers(Contact, Ctx), MergedFrom: Contact.Id === RequestedId ? null : RequestedId, Deals: DealsPart, Orders: OrdersPart, Tickets: TicketsPart, Summary: SummaryPart }
}
```

The log line carries the section and the PostgreSQL code (`57014` is the timeout) from `Err.cause`, never the raw error, whose message holds the SQL and the contact id. `ResolveSurvivor` follows `MergedIntoId` (at most 10 hops) with `InCrmScope` on every hop. Deals are visible to whoever can see the contact here; a project where deals have their own team scope adds `InCrmScope(Leads, …)` to that section. Each section takes its own pooled connection, so the pool must allow the parallel count; with a small pool, run them in one read-only transaction in sequence with the same caps.

## Verify

- [ ] `[M]` Another team's contact id returns `404`, and the response time does not reveal that it exists.
- [ ] `[S]` Without finance permission, the response has `Orders: { Status: "Hidden" }` and no amounts anywhere.
- [ ] `[S]` Killing the orders query with a lock makes that section `Unavailable` while the page returns `200`.
- [ ] `[S]` Replaying the same order event 10 times leaves the same lifetime value.
- [ ] `[A]` The 101st reveal in a day returns `429` and every reveal is audited.

## Pitfalls

- **One giant join across all modules** → slow page and a single failure breaks it → parallel capped sections.
- **Counters incremented by each event** → drift after retries and merges → recompute from source.
- **Section permission checked only in the UI** → finance data in the JSON for every rep → server returns `Hidden`.

## Related

`domains/crm/contacts-dedup.md` · `domains/crm/territories-teams.md` · `domains/crm/activities-timeline.md` · `backend/api/bff-aggregation.md` · `security/personal-data.md` · `backend/data/audit-log.md`
