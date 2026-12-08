# E-invoice submission (Egypt)

- **Situation:** sending B2B tax invoices, credit and debit notes to the Egyptian Tax Authority (ETA) e-invoicing system, "الفاتورة الالكترونية", signing with the token, "الفاتورة اترفضت", invalid documents, resubmission, cancellation, storing the authority's UUID.
- **Skip when:** the tenant is not registered for e-invoicing, or a certified third-party integrator submits for it (then store the integrator's reference and status as received). Tax computation, immutability and numbering of the invoice itself are in `domains/billing/vat-egypt.md`; this file covers only the submission lifecycle.
- **Decision:** submission is a per-document state machine run by an idempotent background job: the issued invoice is serialised once, signed, stored byte-for-byte, submitted, and its authority UUID, status and raw responses are recorded against our internal id; a timeout is resolved by looking the document up, never by blindly resending. Every endpoint, version, field mapping, batch size, deadline and cancellation window is tenant/environment configuration verified against the current ETA documentation, never a constant in code. Statuses, codes and the owner's operational rules win over the defaults here. This is engineering guidance, not tax advice.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One issuer, a few documents a day, failed documents retried by a person from a list |
| Standard | Automatic job, polling, credit-note ordering, cancellation window, deadline alerts |
| Advanced | Many tenants, high volume, batching, receiver-side documents, monitoring of deadlines |

## Rules

### Minimum — always, never cut

- One `EInvoiceDocuments` row per document: `(Id, TenantId, InvoiceId, DocumentType, InternalId, Status, AuthorityUuid, AuthorityLongId, SubmissionId, SignedPayload bytea, PayloadHash, Attempts, LastError jsonb, SubmittedAt, ValidatedAt)`, unique `(TenantId, InvoiceId)` and unique `(TenantId, InternalId)`.
- `InternalId` = our issued invoice number; `AuthorityUuid` = the id the authority assigns or validates. Never use one where the other is expected; the credit note references the original's `AuthorityUuid`.
- States: `Pending` → `Signed` → `Submitting` (short claim) → `Submitted` → `Valid` | `Invalid`; from `Valid`: `CancelRequested` → `Cancelled`, and `RejectedByReceiver` when the buyer rejects. `SubmitUnknown` when the call timed out. Every move is a conditional `UPDATE … WHERE "Status" = <expected>`.
- The document is built from the issued invoice's stored lines and amounts (never recomputed), serialised in the authority's canonical form, signed, and the exact signed bytes stored; a retry sends the stored bytes, so the signature always matches.
- Signing goes through a `Signer` interface (USB token on a local signing agent, or an HSM); private keys and token PINs never live in the database or the web process' environment.
- Credentials (client id and secret), base URLs (identity and API), document version and environment (pre-production vs production) are per-tenant configuration in the secrets store; the access token is cached until its stated expiry and refreshed on 401 once.
- Outbound calls have timeouts and retries with backoff (`backend/reliability/outbound-calls.md`); a timeout sets `SubmitUnknown`, and the next attempt first looks the document up with whatever search the current ETA API offers (confirm which fields it can search by; the submission id is unknown after a timeout). Only a confirmed "not found" allows a new submit; if no lookup can confirm either way, the document waits for a person.
- Every response body is stored raw; status changes are audited (`backend/data/audit-log.md`). All queries filter by `TenantId`.

### Standard — adds

- `Invalid` documents keep the authority's validation errors per field, shown to the user mapped to our fields. A fix to master data (item code, unit, receiver tax id) produces a new signed payload and a resubmission; a fix that changes amounts means credit note and new invoice (`domains/billing/vat-egypt.md`). Whether the same `InternalId` may be reused after `Invalid` is a configured rule.
- A credit or debit note is submitted only after its original is `Valid`; it waits in `Pending` with reason `OriginalNotValid` otherwise.
- Cancellation is requested only inside the configured window after validation; outside it → 409 and the user is told to issue a credit note.
- Status of `Submitted` documents is polled by a job with backoff until final; a document still not final after a configured time alerts.
- A submission deadline per document (configured hours after issue) is monitored; documents nearing it alert finance.

### Advanced — adds

- Batches up to the configured size per call; the response is processed per document, accepted and rejected separately; one bad document never blocks the others.
- Received documents (purchases from suppliers) are pulled by a job and matched to bills (`domains/accounting/accounts-payable.md`), unique by `AuthorityUuid`.
- Per-tenant rate limits and a circuit breaker when the authority is down; queued documents drain in issue order once it returns.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Submit call times out after 30 s | `SubmitUnknown`; next attempt queries the authority first; found → record its UUID and status; not found → resubmit the stored bytes |
| Authority returns `Invalid` for a wrong item code | Errors stored and shown; item mapping fixed; new payload signed and resubmitted; invoice amounts unchanged; the same `InternalId` is reused only if the configured rule allows it after `Invalid` |
| Batch of 50 with 3 rejected | 47 move to `Submitted`/`Valid`; 3 to `Invalid` with their errors; no batch-level retry of the 47 |
| Credit note created while the original is still `Submitted` | Held `Pending`; submitted automatically when the original becomes `Valid` |
| Cancel requested after the configured window | 409 `EINVOICE_CANCEL_WINDOW_PASSED`; offer a credit note |
| Buyer rejects a `Valid` invoice | `RejectedByReceiver` with the reason; finance decides on credit note and reissue; our invoice is not edited |
| Signing token unplugged or PIN locked | Job fails retryably with `SIGNER_UNAVAILABLE`; alert; documents stay `Pending` |
| Invoice issued 23:50 Cairo, submitted 00:10 | Issue date-time in the payload is the stored issue instant, never the submit time |
| Old rows: invoices issued before e-invoicing went live | Not submitted unless the owner selects them; flagged `NotRequired` |
| Data at 100×: 200k documents at month end | Workers pick work through a partial index `(TenantId, Status) WHERE "Status" IN ('Pending', 'Signed', 'SubmitUnknown', 'Submitted')`; the queue drains with configured concurrency and batch size; polling uses one job per batch, not per document |
| Twice / parallel: two workers pick the same document, or user clicks "resend" during a running job | Conditional state update claims it (`WHERE "Status" IN ('Signed', 'SubmitUnknown')` → `Submitting`); the second matches no row and does nothing |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SubmitDocument(TenantId: string, DocId: string) {
  const [Doc] = await db.update(EInvoiceDocuments)
    .set({ Status: "Submitting", Attempts: sql`${EInvoiceDocuments.Attempts} + 1` })
    .where(and(eq(EInvoiceDocuments.TenantId, TenantId), eq(EInvoiceDocuments.Id, DocId),
      inArray(EInvoiceDocuments.Status, ["Signed", "SubmitUnknown"])))
    .returning()
  if (!Doc) return
  const Config = await EtaConfigFor(TenantId)
  if (Doc.Attempts > 1) {
    const Lookup = await Config.Client.Lookup(Doc)
    if (Lookup.Kind === "Found") return RecordResult(TenantId, DocId, Lookup.Result)
    if (Lookup.Kind === "Unknown") return MarkNeedsPerson(TenantId, DocId)
  }
  try {
    const Result = await Config.Client.Submit(Doc.SignedPayload)
    await RecordResult(TenantId, DocId, Result)
  } catch (Err) {
    const Status = IsTimeout(Err) ? "SubmitUnknown" : "Signed"
    await db.update(EInvoiceDocuments).set({ Status, LastError: SerializeError(Err) })
      .where(and(eq(EInvoiceDocuments.TenantId, TenantId), eq(EInvoiceDocuments.Id, DocId), eq(EInvoiceDocuments.Status, "Submitting")))
    throw Err
  }
}
```

`EtaConfigFor` returns a client built from the tenant's configured URLs, version and secrets; `Lookup` stands for the search the current ETA API supports, verified against its documentation, and answers `Found`, `NotFound` or `Unknown`; only `NotFound` lets the stored bytes go out again; nothing ETA-specific is a literal in the job. The failure update is guarded on `Submitting`, so it never overwrites a result `RecordResult` already stored; `SerializeError` keeps the status, code and body, never request headers (the bearer token). `Submitting` is a short claim state; a job that finds a stale one (worker crashed) treats it as `SubmitUnknown`.

## Verify

- [ ] `[M]` A grep for the authority's host names and document version in `src/` finds only configuration, not code paths.
- [ ] `[M]` A simulated timeout followed by a retry produces one document at the authority (mock records one submit).
- [ ] `[M]` The stored signed bytes are exactly what is sent on every attempt.
- [ ] `[S]` A credit note for a `Submitted` original waits and goes out after `Valid`.
- [ ] `[A]` A batch with mixed results updates each document independently.

## Pitfalls

- **Re-signing on every retry** → different payloads for one internal id, signature mismatches → sign once, store bytes.
- **Hard-coded endpoints, versions and windows** → a spec update breaks every tenant → configuration.
- **Treating a timeout as failure and resubmitting** → duplicate submission → look up first.

## Related

`domains/billing/vat-egypt.md` · `domains/accounting/credit-notes.md` · `domains/accounting/e-receipt-egypt.md` · `backend/reliability/background-jobs.md` · `backend/reliability/outbound-calls.md` · `backend/reliability/idempotency.md` · `backend/data/audit-log.md`
