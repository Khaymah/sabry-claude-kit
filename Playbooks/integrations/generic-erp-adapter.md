# Connecting to an in-house or legacy ERP

- **Situation:** the client's accounting or ERP system is local or home-grown (a SQL Server database in the office, an Egyptian desktop ERP, an old SOAP service, "they gave us a database login"), "send our invoices to their ERP", "read item prices and stock from it", no webhooks, no idempotency, the ERP is down during month-end closing, Arabic names turn into `????` in their database.
- **Skip when:** the ERP has a documented API we already have a playbook for (`integrations/odoo-erp-sync.md`); the mapping and quarantine rules alone (`architecture/anti-corruption-layer.md`); a nightly pull of their data into reports (`backend/reporting/etl-pipelines.md`).
- **Decision:** we integrate only through an agreed interface, never by writing into the ERP's business tables: their read-only views (or API) for what they own, and interface tables, files or the vendor's import procedure for what we send; every outbound document carries our id as its reference so a retry finds it instead of creating a second one, an `ErpExchange` row per entity version records what was sent and what the ERP did with it, and on-premise ERPs are reached through an outbound agent or a VPN, never by exposing their database to the internet. Table names and statuses are defaults when the project has none; the ERP vendor's supported interface wins; no direct writes to ERP tables and the reference-based idempotency are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One direction (we send invoices, or we read items): interface agreed in writing, reference on every document, exchange log |
| Standard | Both directions: ownership per entity, ordering of dependent records, status read-back, period-lock handling, agent or VPN |
| Advanced | Several ERPs or branches: versioned interface contracts, daily count-and-sum reconciliation, staff screen for stuck records |

## Rules

### Minimum — always, never cut

- Write the interface down with the ERP's owner before coding: per entity, who owns it (`architecture/single-source-of-truth.md`), the direction, the exact fields with types and lengths, the key on each side, the trigger (event or schedule), and how the ERP reports success or failure.
- Never insert or update the ERP's own business tables directly: it bypasses their posting logic, numbering and audit, and usually voids their support contract. Use their API, the vendor's import procedure, or interface tables their own job processes.
- Reads use a dedicated read-only login on views created for us, with only the columns agreed; the login cannot read payroll or other tables we do not need.
- Every document we send carries our reference (`InvoiceNo` or our uuid) in a field the ERP keeps and can search; before creating, the job looks it up, so a retry after a timeout never creates a second invoice. The ERP's own number is read back and stored in `ExternalRefs` (`architecture/anti-corruption-layer.md`).
- `ErpExchange (Id, TenantId, ConnectionId, Direction, EntityType, InternalId, Version, PayloadHash, Status, ErpRef, Attempts, NextAttemptAt, LastError, SentAt, ConfirmedAt)` unique `(TenantId, ConnectionId, Direction, EntityType, InternalId, Version)`; rows are created from the Outbox in the business transaction, and the ERP call happens after commit.
- All values sent are parameters, never concatenated SQL or XML (`security/injection.md`); amounts convert from minor units to the ERP's decimal scale once in the adapter (`backend/data/money.md`), and text fits the agreed lengths or the row is quarantined, never silently cut.

### Standard — adds

- Dependencies are ordered: a customer or item must be `Confirmed` in the ERP before an invoice that references it is sent; the invoice row waits with `BlockedBy` instead of failing repeatedly.
- Updates are versioned: the job sends only the newest version per `(EntityType, InternalId)` and skips older ones; an older version arriving after a newer one is a no-op.
- Status read-back: interface tables or the ERP's API expose a processing status (`New`, `Posted`, `Error` with a message); a poller copies it into `ErpExchange`, and rows still `Sent` past the agreed time (default 2 hours) alert.
- Posted documents are never deleted or edited in the ERP from our side: a cancellation is sent as a credit note or reversal the ERP understands (`domains/accounting/credit-notes.md`).
- Period locks: an ERP that rejects postings into a closed period returns a known error; the row becomes `HeldPeriodClosed`, finance is told once, and it is resent after they decide the posting date; never redate silently.
- Text encoding: SQL Server `varchar` columns with a non-Arabic collation turn Arabic into `?`; agree on `nvarchar` (or the ERP's Unicode fields) and test one Arabic name end to end before go-live.
- On-premise ERP: an agent on their network with an outbound connection to us (the pattern of `integrations/escpos-receipt-printers.md`), or a site-to-site VPN to a fixed address; the ERP's database port is never opened to the internet. The agent authenticates with a key scoped to one tenant and connection.
- Credentials (database login, API user, agent key) live in the connection's encrypted secrets (`integrations/per-tenant-connections-credentials.md`).

### Advanced — adds

- Versioned interface contracts (`ContractVersion` on the connection); an ERP upgrade that changes fields ships a new mapper version, tested against recorded samples before switching.
- Daily reconciliation per tenant: count and sum of invoices, receipts and credit notes per day on both sides; a difference lists the documents missing on either side (`domains/fintech/reconciliation.md` pattern).
- A staff screen for `Error`, `HeldPeriodClosed` and overdue `Sent` rows with retry and "mark handled" actions, audited.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Timeout after sending an invoice; did the ERP create it? | Retry looks up our reference first; found → store its number and mark `Confirmed`; not found → create |
| Invoice references a customer the ERP has not confirmed yet | Invoice row `Blocked` until the customer row is `Confirmed`; no error storm |
| Customer edited twice quickly; version 3 is sent, then the job for version 2 runs | Version 2 skipped as older; ERP holds version 3 |
| ERP rejects the posting because March is closed | `HeldPeriodClosed`, one notification to finance, resent with the date they choose |
| Arabic customer name stored as `????` in the ERP | Caught by the go-live test on an Arabic sample; interface column switched to Unicode before launch |
| Our invoice cancelled after the ERP posted it | A credit note is sent referencing the original; the posted invoice is never deleted |
| Customer name contains `'; DROP TABLE` | Sent as a parameter; stored literally |
| Cross-tenant: agent key of tenant A requests tenant B's pending rows | `404`; the agent sees only its connection's rows |
| ERP down for its nightly backup between 01:00 and 03:00 | Calls fail fast, rows back off and resume; no alert inside the declared maintenance window |
| Data at 100×: 50,000 invoices to send after a migration | Batches of 500 per call or interface insert, ordered by dependency; throughput capped at the rate the ERP team agrees; progress shown |
| Twice / parallel: two workers pick the same exchange row | Claim by conditional update on `Status`; the reference lookup would still prevent a second ERP document |

## Example — Standard, Bun + Drizzle

```ts
export async function SendInvoiceToErp(TenantId: string, ExchangeId: string, Erp: TErpPort) {
  const [Row] = await db.update(ErpExchange).set({ Status: "Sending", Attempts: sql`${ErpExchange.Attempts} + 1` })
    .where(and(eq(ErpExchange.Id, ExchangeId), eq(ErpExchange.TenantId, TenantId), inArray(ErpExchange.Status, ["Pending", "Retry"])))
    .returning()
  if (!Row) return
  const Invoice = await LoadInvoiceSnapshot(TenantId, Row.InternalId, Row.Version)
  const Blocker = await UnconfirmedDependency(TenantId, Row.ConnectionId, Invoice)
  if (Blocker) {
    await db.update(ErpExchange).set({ Status: "Blocked", LastError: `WAITING_${Blocker}` }).where(and(eq(ErpExchange.Id, Row.Id), eq(ErpExchange.TenantId, TenantId)))
    return
  }
  const Existing = await Erp.FindInvoiceByReference(Invoice.Number)
  const Result = Existing ?? await Erp.CreateInvoice(MapInvoiceToErp(Invoice))
  await db.transaction(async (Tx) => {
    await Tx.update(ErpExchange).set({ Status: Result.Posted ? "Confirmed" : "Sent", ErpRef: Result.ErpNumber, SentAt: new Date() })
      .where(and(eq(ErpExchange.Id, Row.Id), eq(ErpExchange.TenantId, TenantId)))
    await Tx.insert(ExternalRefs).values({ TenantId, System: `Erp:${Row.ConnectionId}`, EntityType: "Invoice", ExternalId: Result.ErpNumber, InternalId: Row.InternalId })
      .onConflictDoNothing()
  })
}
```

`TErpPort` is implemented once per ERP (API client, interface-table writer through the agent, or file writer); `MapInvoiceToErp` converts minor units to the ERP's scale and checks text lengths, throwing a quarantine error instead of truncating. Errors from `Erp` are mapped: connection failures → `Retry` with backoff, the ERP's validation or period errors → `Error` or `HeldPeriodClosed`. A row stuck in `Sending` after a crash is reset to `Retry` by a sweeper after 10 minutes; the reference lookup makes that safe.

Other stacks: for SQL Server ERPs, `mssql` (Node), `pyodbc` or ADO.NET with parameters; for SOAP ERPs a generated client from their WSDL, still behind the same port.

## Verify

- [ ] `[M]` Killing the job after the ERP call and rerunning it leaves one invoice in the ERP.
- [ ] `[M]` The integration login cannot write to any ERP business table (checked with the ERP's DBA).
- [ ] `[S]` An Arabic customer name round-trips unchanged.
- [ ] `[S]` A posting into a closed period ends `HeldPeriodClosed` and notifies once.
- [ ] `[A]` Daily reconciliation reports zero differences on a test day and lists a deliberately deleted invoice.

## Pitfalls

- **Inserting straight into the ERP's invoice table** → no posting, broken numbering, lost support → interface tables or their API.
- **Retrying a create without a lookup** → duplicate invoices in the books → our reference, searched first.
- **Opening their SQL port to our server** → their database on the internet → agent or VPN.
- **Deleting a posted document to "undo"** → the books no longer match → credit note.

## Related

`architecture/anti-corruption-layer.md` · `architecture/single-source-of-truth.md` · `integrations/odoo-erp-sync.md` · `backend/reporting/etl-pipelines.md` · `integrations/per-tenant-connections-credentials.md` · `domains/accounting/credit-notes.md`
