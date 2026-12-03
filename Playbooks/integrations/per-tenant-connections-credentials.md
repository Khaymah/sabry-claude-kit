# Per-tenant provider connections

- **Situation:** every client (tenant) connects its own Paymob, Meta page, Zoom, ERP, bank SFTP or SMS account; "where do we store each client's API key", OAuth "Connect your account" buttons, refresh tokens that expire, "the client changed their password and everything stopped", one webhook URL per client, a client wants to disconnect, a key pasted in the wrong mode.
- **Skip when:** the app is single-tenant and holds one account per provider: keep those keys in `SystemSettings` encrypted secrets (`security/secrets.md`). Encryption mechanics: `security/encryption-at-rest-key-rotation.md`; webhook signatures: `security/incoming-webhook-verification.md`.
- **Decision:** each tenant's account at a provider is one `Connections` row (provider, mode, the provider's account id, non-secret config, one encrypted secrets blob, status), whose `Id` is the `ConnectionId` used by webhook URLs, jobs, `ExternalRefs` and `ProcessedWebhooks`; secrets are write-only, encrypted with the envelope scheme bound to the row, refreshed by one caller at a time through a lease, and a revoked or rejected credential moves the row to `NeedsAttention` instead of being retried. Column and status names are defaults when the project has none; encryption, the tenant filter and never returning a secret are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few tenants paste API keys: one row per connection, encrypted secrets, write-only API, tenant filter |
| Standard | OAuth providers or webhooks per tenant: token refresh lease, status machine, test-connection, audit, per-connection webhook URL |
| Advanced | Hundreds of tenants or regulated clients: per-tenant data keys, proactive refresh sweep, credential health dashboard, revoke on offboarding |

## Rules

### Minimum — always, never cut

- `Connections (Id, TenantId, Provider, Mode, ExternalAccountId, DisplayName, Config jsonb, SecretsEnc, Status, Version, AccessTokenExpiresAt, RefreshLeaseUntil, LastOkAt, LastErrorCode, CreatedBy, CreatedAt, UpdatedAt)`; unique `(TenantId, Provider, Mode, ExternalAccountId)`.
- `Mode` is `Sandbox` or `Live`, chosen when the connection is created and never changed in place; switching mode is a new connection (`integrations/provider-sandbox-testing.md`).
- Every secret (API key, OAuth access and refresh token, webhook secret, SFTP private key, PGP key) lives inside `SecretsEnc`, one JSON object encrypted with `EncryptField(TenantId, "Connections.SecretsEnc", Id, Json)`; `Config` holds only non-secret values (merchant id, page id, base URL, integration id).
- The `Id` is generated in the app (uuidv7) before the insert, because the AAD needs it; a reconnect that hits the unique key keeps the stored row's `Id`, so secrets are always encrypted with the `Id` of the row they are written to (upsert the row first, read its `Id` back, then encrypt and update).
- The API never returns a secret: reads show `HasSecret`, the provider's key prefix or last 4 characters, `Status` and `LastOkAt`. Updating a secret replaces the whole blob; an empty field in the form means "keep", never "clear".
- Every read and write goes through the tenant filter; another tenant's `ConnectionId` is `404 CONNECTION_NOT_FOUND`, in the API, in jobs and in webhook routes.
- Secrets never appear in logs, URLs, error bodies, job payloads or the audit diff; jobs carry `ConnectionId` and load the secret when they run.
- Inputs bounded at the edge: `DisplayName` ≤ 100, each secret ≤ 8 KB (a PEM key fits), `ExternalAccountId` ≤ 255, `Config` validated by the provider's own Zod schema; anything else is `400 VALIDATION_FAILED`.

### Standard — adds

- Status machine: `Pending` (OAuth started) → `Active` → `NeedsAttention` (the provider answered `401`, `invalid_grant`, a revoked token or a permission removed) → `Active` after the tenant reconnects; `Disconnected` is final. Jobs skip a connection that is not `Active` and record why.
- A provider auth failure is not retried: the job sets `NeedsAttention` with a conditional update on `Version`, writes one outbox row with `DedupeKey = Connection:<Id>:NeedsAttention:<Version>`, and the tenant admin gets one notification, not one per failed job.
- Token refresh is single-flight: take a lease with `UPDATE … SET "RefreshLeaseUntil" = now() + interval '30 seconds' WHERE "Id" = $1 AND "TenantId" = $2 AND ("RefreshLeaseUntil" IS NULL OR "RefreshLeaseUntil" < now()) RETURNING`; only the winner calls the provider, outside any transaction, then stores the new tokens with `WHERE "Version" = $v`. Losers wait briefly and re-read. Providers that rotate refresh tokens invalidate the old one on use, so two parallel refreshes would disconnect the tenant.
- Refresh ahead of expiry: a sweep picks `Active` rows with `AccessTokenExpiresAt < now() + interval '10 minutes'` from the index `(Status, AccessTokenExpiresAt)`, in batches of 200.
- "Test connection" makes one cheap read call to the provider, sets `LastOkAt` or `LastErrorCode`, and checks the key's mode where the provider shows it (a sandbox key saved on a `Live` connection is `400 CONNECTION_MODE_MISMATCH`).
- Webhook URLs carry the `ConnectionId` (`/webhooks/<provider>/<ConnectionId>`), never a secret; the verifier uses that connection's secrets (`security/incoming-webhook-verification.md`).
- Connect, reconnect, secret change, mode and disconnect are audited without values (`backend/data/audit-log.md`); only roles with the integration permission manage connections (`backend/auth/rbac.md`).
- Disconnect revokes the token at the provider where it offers revocation (after commit, from a job), sets `SecretsEnc = NULL` and `Status = 'Disconnected'`, and keeps the row so `ExternalRefs`, reports and old webhooks still resolve.

### Advanced — adds

- Per-tenant data keys (`security/encryption-at-rest-key-rotation.md`), so tenant offboarding crypto-erases its connections too.
- An operator dashboard: connections by status, oldest `NeedsAttention`, refresh failures per provider.
- The same `ExternalAccountId` connected by two tenants raises an anomaly for review (a pasted API key may belong to someone else's business).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Cross-tenant: tenant A calls `GET /connections/<B's id>` or a job payload names B's connection with A's tenant | `404 CONNECTION_NOT_FOUND`; the lookup is `WHERE "Id" = $1 AND "TenantId" = $2` |
| Attacker with SQL write access copies tenant A's `SecretsEnc` into B's row | AAD mismatch → `500 DATA_DECRYPT_FAILED` and a security event; B's jobs fail, nothing leaks |
| Two jobs find the access token expired at the same moment | One wins the lease and refreshes; the other sees a fresh token on re-read; the refresh token is used once |
| Refresh answers `invalid_grant` (user changed password, app removed) | `NeedsAttention`, one notification, no retry; jobs for that connection pause until reconnect |
| Admin opens the edit form and saves without retyping the key | Blank secret fields keep the stored values; the blob is not replaced with empty strings |
| Sandbox key pasted into a `Live` connection | Test-connection detects it where the provider shows the mode → `400 CONNECTION_MODE_MISMATCH`; otherwise the first live call fails and the row goes to `NeedsAttention` |
| 20 KB string pasted as an API key | `400 VALIDATION_FAILED`; nothing encrypted or stored |
| Tenant disconnects while jobs for that connection are queued | Jobs load the row, see `Disconnected`, finish as skipped; no call with a wiped secret |
| Old rows: single-tenant keys still in `SystemSettings` from before multi-tenancy | A migration creates one `Connections` row for the first tenant, encrypts, verifies a test call, then deletes the settings key |
| Data at 100×: 10,000 tenants × 5 connections, tokens expiring hourly | Sweep reads due rows by `(Status, AccessTokenExpiresAt)` in batches of 200 with a per-provider concurrency cap; decrypted keys cached minutes per tenant |
| Twice / parallel: the tenant clicks "Connect" twice and both OAuth callbacks return | Unique `(TenantId, Provider, Mode, ExternalAccountId)`: the second upserts the same row (same `Id`), encrypts its tokens with that `Id` and bumps `Version`; never a duplicate connection, never a blob bound to a discarded `Id` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function LoadConnection(TenantId: string, ConnectionId: string) {
  const [Row] = await db.select().from(Connections)
    .where(and(eq(Connections.Id, ConnectionId), eq(Connections.TenantId, TenantId)))
  if (!Row) throw new AppError("CONNECTION_NOT_FOUND", 404)
  if (Row.Status !== "Active") throw new AppError("CONNECTION_NOT_ACTIVE", 409, { Status: Row.Status })
  const Secrets = Row.SecretsEnc ? JSON.parse(await DecryptField(TenantId, "Connections.SecretsEnc", Row.Id, Row.SecretsEnc)) : {}
  return { ...Row, Secrets }
}

export async function FreshAccessToken(TenantId: string, ConnectionId: string, Refresh: (RefreshToken: string) => Promise<TTokenSet>) {
  for (let Attempt = 0; Attempt < 5; Attempt++) {
    const Conn = await LoadConnection(TenantId, ConnectionId)
    if (!Conn.AccessTokenExpiresAt || Conn.AccessTokenExpiresAt.getTime() > Date.now() + 60_000) return Conn.Secrets.AccessToken as string
    const [Lease] = await db.update(Connections).set({ RefreshLeaseUntil: sql`now() + interval '30 seconds'` })
      .where(and(eq(Connections.Id, ConnectionId), eq(Connections.TenantId, TenantId), eq(Connections.Version, Conn.Version),
        sql`("RefreshLeaseUntil" IS NULL OR "RefreshLeaseUntil" < now())`))
      .returning({ Version: Connections.Version })
    if (!Lease) { await Bun.sleep(500); continue }
    const Tokens = await Refresh(Conn.Secrets.RefreshToken)
    const SecretsEnc = await EncryptField(TenantId, "Connections.SecretsEnc", ConnectionId, JSON.stringify({ ...Conn.Secrets, ...Tokens.Secrets }))
    await db.update(Connections).set({ SecretsEnc, AccessTokenExpiresAt: Tokens.ExpiresAt, RefreshLeaseUntil: null, Version: Conn.Version + 1, LastOkAt: new Date() })
      .where(and(eq(Connections.Id, ConnectionId), eq(Connections.TenantId, TenantId), eq(Connections.Version, Conn.Version)))
    return Tokens.Secrets.AccessToken
  }
  throw new AppError("CONNECTION_REFRESH_BUSY", 503)
}
```

`Refresh` is the provider adapter's call through `OutboundFetch`; when it throws the provider's auth error, the caller marks the row `NeedsAttention` (conditional on `Version`) instead of retrying. The error middleware adds `Retry-After` to the `503`. The lease is a column, not a transaction lock, because the provider call must not run inside a transaction.

Other stacks: the same table works with Laravel's encrypted casts or EF Core value converters only if the row binding (AAD) is added; a cloud secret manager per tenant is an alternative when the client mandates it, with the row holding only the secret's name.

## Verify

- [ ] `[M]` `GET /connections/:id` never contains a secret value; a grep of logs after a test run finds no key.
- [ ] `[M]` Tenant A reading B's connection id returns 404.
- [ ] `[S]` 20 parallel calls to `FreshAccessToken` with an expired token call the provider's refresh once.
- [ ] `[S]` A stubbed `invalid_grant` sets `NeedsAttention` and sends exactly one notification across 50 failing jobs.
- [ ] `[A]` After tenant offboarding, a restored backup cannot decrypt that tenant's `SecretsEnc`.

## Pitfalls

- **Secrets in `Config` jsonb "for now"** → they show up in API responses, exports and logs → everything secret goes in `SecretsEnc`.
- **Refreshing tokens from every worker** → rotating refresh tokens invalidate each other and the tenant is disconnected → one lease per connection.
- **Retrying a `401` like a `503`** → the provider locks the account → `NeedsAttention`, no retry.
- **Deleting the row on disconnect** → old webhooks and `ExternalRefs` dangle → wipe secrets, keep the row.

## Related

`security/encryption-at-rest-key-rotation.md` · `security/incoming-webhook-verification.md` · `security/secrets.md` · `backend/data/multi-tenancy.md` · `backend/reliability/outbound-calls.md` · `architecture/anti-corruption-layer.md`
