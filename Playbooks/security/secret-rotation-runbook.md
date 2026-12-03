# Secret rotation runbook

- **Situation:** "a developer left, rotate everything", a key was pasted in Slack or pushed to GitHub, the yearly rotation is due, "how do we change the database password without downtime", a provider forces a new API key, a client's security questionnaire asks for the rotation procedure.
- **Skip when:** the secret is managed and rotated by a platform (a managed database with IAM auth, a secret manager with automatic rotation already wired to the app). Where secrets live and the two-valid-keys principle: `security/secrets.md`; customer API keys: `backend/auth/api-keys.md`; field encryption keys: `security/encryption-at-rest-key-rotation.md`.
- **Decision:** every secret is a row in a written inventory with its consumers and one of four procedures (overlap, dual role, re-derive, revoke-now); routine rotation uses the overlap so nothing breaks, and a leak of anything that grants access or signs tokens is revoke-now: the old value stops working at once, even if users are logged out. Intervals and the inventory format are defaults when the project has none; revoke-now on a leak stays absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any production app: inventory, leak procedure, rotation after a person with access leaves |
| Standard | Paying clients or a team: per-type procedures tested on staging, yearly schedule, `kid` on signing keys |
| Advanced | Regulated data or enterprise clients: short-lived credentials, rotation evidence for audits, quarterly drill |

## Rules

### Minimum — always, never cut

- `infra/secrets-inventory.md` lists each secret: name, where stored, every consumer (app, worker, CI, backup script, a client's system), owner, procedure, last rotated. No values, ever.
- Leak or suspected leak of a credential that grants access (database password, provider API key, cloud or DNS token, SSH key, deploy key): create the new value, deploy it, revoke the old one at the source immediately. A short outage is acceptable; an attacker's working key is not.
- Leak of a token-signing secret (JWT, session, cookie signing, OTP HMAC): the old key is removed from the verifiers in the same deploy, with no overlap; every session ends and users sign in again.
- A person with production access leaves: rotate every secret they could read, their SSH keys and accounts are removed, the same day.
- Rotation never prints a value to a terminal log, chat or ticket; values move through the secret store or the provider's dashboard only.
- After every rotation, `last rotated` in the inventory is updated and a check proves the old value is rejected (a request with it returns `401`, a `psql` login with it fails).

### Standard — adds

- **Overlap** (JWT and session signing, outgoing webhook secrets, provider keys that allow two at once): add the new value to verifiers everywhere, deploy, switch signing to it, keep the old in verifiers for the longest lifetime of anything it signed, then remove it. Signed tokens carry a `kid` so the verifier picks the key, not trial and error.
- **Dual role** (Postgres passwords): two login roles (`app_rw_a`, `app_rw_b`) are members of one `NOLOGIN` role that holds the grants; switch the app's `DATABASE_URL` to the idle login with a fresh password, restart with a graceful drain, then `ALTER ROLE … PASSWORD NULL` on the other. No `ALTER ROLE` on the login in use.
- **Re-derive** (keyed lookup hashes, field encryption data keys): a new key means every stored hash or ciphertext must be recomputed: add a column or `KeyId`, write both during a batched backfill, switch reads, then drop the old (`security/encryption-at-rest-key-rotation.md`). Never just swap the key.
- **Revoke-now** applies also to keys that cannot overlap at the provider (some gateways allow one active key): rotate in a low-traffic window with the deploy ready, and sends during the gap retry through the outbox.
- Incoming webhook secrets: verify with both values until the provider shows the new one active (`security/incoming-webhook-verification.md`); OTP HMAC secret: accept both for 10 minutes so codes already sent still work.
- Schedule: signing keys and database passwords yearly, provider keys when the provider or the owner requires; each procedure is rehearsed on staging once before its first production use.

### Advanced — adds

- Short-lived credentials where the platform allows (database IAM auth, cloud workload identity) so most rotation disappears.
- Each rotation leaves evidence: who, when, which secret, the check that the old value fails, kept for audits.
- Quarterly drill: rotate one secret of each procedure type in production and time it.

## Edge cases

| Case | Expected behaviour |
|---|---|
| JWT signing key leaked on GitHub | New key deployed, old one removed from every verifier in the same release; all users sign in again; no overlap window |
| Routine yearly JWT key rotation | Overlap: verifiers accept both `kid`s for the refresh-token lifetime (30 days); no one is logged out |
| Database password change while 40 pooled connections are open | Dual role: new connections use the other login; old connections drain on restart; the old login's password is removed only after `pg_stat_activity` shows no sessions for it |
| Lookup-hash key (used to find customers by national id or phone) rotated by swapping the value | Every search misses; the correct path is re-derive: dual hash column, backfill, switch reads, drop the old column |
| Backup encryption key pair replaced | New backups use the new public key; the old private key stays in the password manager until the last backup made with it expires (`devops/backups-restore.md`) |
| A password pepper (`security/password-storage-hashing.md`) needs rotating | Cannot re-derive without the passwords: new hashes use the new pepper with a `PepperId`, old ones are re-hashed at each user's next sign-in |
| Tenant B calls `POST /webhook-endpoints/{id}/rotate-secret` with tenant A's endpoint id | The lookup carries B's `TenantId` → `404`; A's secret is unchanged |
| An admin pastes a new provider key that is 8 characters or contains whitespace | `400 VALIDATION_FAILED` with `Details` on the field; minimum length and character set come from the provider's format; the value is never echoed back |
| 100×: re-deriving a lookup hash over 20 million rows | Keyset batches of 5,000 by `Id`, each its own short transaction, throttled to keep replica lag under a second; resumable from the last `Id`; reads use the new column only after the backfill count matches |
| Twice / parallel: two operators start the same rotation, or the deploy runs twice | Each step is idempotent (adding a verifier that exists changes nothing); `SystemSettings` writes use the `Version` check, so the second operator gets `409 EDIT_CONFLICT` instead of overwriting the new value |

## Example — Standard, Bun + jose + SQL

```ts
type TSigningKey = { Kid: string; Secret: Uint8Array }

const Keys: TSigningKey[] = Config.JwtKeys.map((K) => ({ Kid: K.Kid, Secret: new TextEncoder().encode(K.Secret) }))
const ByKid = new Map(Keys.map((K) => [K.Kid, K.Secret]))
const Signer = Keys.find((K) => K.Kid === Config.JwtActiveKid)!

export const SignAccess = (UserId: string) =>
  new SignJWT({}).setProtectedHeader({ alg: "HS256", kid: Signer.Kid }).setSubject(UserId)
    .setIssuer(Config.JwtIssuer).setAudience(Config.JwtAudience).setIssuedAt().setExpirationTime("15m").sign(Signer.Secret)

export async function VerifyAccess(Token: string) {
  const Kid = (() => { try { return decodeProtectedHeader(Token).kid } catch { return undefined } })()
  const Secret = Kid ? ByKid.get(Kid) : undefined
  if (!Secret) throw new AppError("AUTH_INVALID_TOKEN", 401)
  return jwtVerify(Token, Secret, { algorithms: ["HS256"], issuer: Config.JwtIssuer, audience: Config.JwtAudience })
    .catch(() => { throw new AppError("AUTH_INVALID_TOKEN", 401) })
}
```

```sql
CREATE ROLE app_rw NOLOGIN NOBYPASSRLS;
CREATE ROLE app_rw_a LOGIN NOBYPASSRLS INHERIT IN ROLE app_rw;
CREATE ROLE app_rw_b LOGIN NOBYPASSRLS INHERIT IN ROLE app_rw;
```

`Config.JwtKeys` is a validated array (each secret at least 32 bytes) and `JwtActiveKid` must name one of them, checked at boot. Routine rotation: add the new key to `JwtKeys` and deploy; switch `JwtActiveKid` and deploy; remove the old key after 30 days. A leak: replace the array with only the new key in one deploy. Grants go to `app_rw` only, and both logins inherit them, so switching logins changes no permission; the app never creates objects, so nothing ends up owned by a login role. Passwords are set outside migrations with `\password app_rw_b` in `psql`, so they never land in shell history or the migration log.

Other stacks: Vault's database secrets engine and cloud IAM database auth issue short-lived logins and replace the dual-role procedure; AWS Secrets Manager's rotation Lambdas follow the same alternating-user idea.

## Verify

- [ ] `[M]` The inventory lists every variable in the production env and every key in the secret store; a diff script prints nothing.
- [ ] `[M]` After a leak drill, the old value returns `401` (token) or a login failure (database) within the hour.
- [ ] `[S]` On staging, a routine JWT rotation keeps a signed-in browser signed in; removing the old `kid` then returns 401 for an old token.
- [ ] `[S]` Switching the app from `app_rw_a` to `app_rw_b` during a load test produces no 5xx.
- [ ] `[S]` A lookup-hash rotation finds the same customer by phone before, during and after the backfill.
- [ ] `[A]` Rotation evidence for each secret type exists for the last quarter.

## Pitfalls

- **Keeping the leaked signing key as `Previous` "to avoid logouts"** → the attacker keeps forging tokens → revoke-now for leaks.
- **`ALTER ROLE app PASSWORD …` on the login in use** → every new pooled connection fails until the env catches up → dual role.
- **Swapping an HMAC lookup key** → every lookup and unique check silently misses → re-derive with a backfill.
- **Rotating the value but not the consumer list** → the backup script or a client integration breaks a week later → inventory consumers first.

## Related

`security/secrets.md` · `security/encryption-at-rest-key-rotation.md` · `backend/auth/api-keys.md` · `backend/reliability/webhooks-outgoing.md` · `security/incoming-webhook-verification.md` · `security/jwt-pitfalls.md` · `security/least-privilege-db-roles.md`
