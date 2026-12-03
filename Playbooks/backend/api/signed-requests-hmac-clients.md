# Signed requests from API clients (HMAC)

- **Situation:** a partner or bank integration must sign its requests to our API, "the bearer key alone is not enough for payouts", a contract asks for HMAC signatures, replayed requests, "the signature works in Postman but fails from their server", clock skew errors.
- **Skip when:** a bearer API key over TLS meets the need (most integrations: `backend/auth/api-keys.md`); verifying webhooks that providers send us (`security/incoming-webhook-verification.md`); signing webhooks we send (`backend/reliability/webhooks-outgoing.md`).
- **Decision:** signing is added on top of a key only for high-value writes or when a contract requires it; the client signs `METHOD\nPATH?QUERY\nTIMESTAMP\nNONCE\nSHA256_HEX(BODY)` with HMAC-SHA256 under a per-key signing secret and sends `X-Key-Id`, `X-Timestamp`, `X-Nonce`, `X-Signature`; the server checks the header formats, a ±300 s window, recomputes over the raw body bytes, compares with `timingSafeEqual`, and only then records the nonce in a unique table so a replay inside the window is refused. The secret is stored encrypted (the server must recompute), never hashed and never logged; where the partner can, an Ed25519 public key replaces the shared secret. Header names and windows are defaults when the project has none; raw-body verification, constant-time comparison, replay protection and the key's tenant are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One partner signs writes: canonical string, window, nonce, constant-time check |
| Standard | Several partners: secret rotation with overlap, test vectors in the docs, idempotency on signed writes |
| Advanced | Banks or payouts: Ed25519 public keys or mutual TLS, IP allow-lists, per-key audit |

## Rules

### Minimum — always, never cut

- The canonical string is fixed and documented byte for byte: uppercase method, the percent-encoded path and query as sent (the server reads them through `new URL`, which removes `..` segments and percent-encodes spaces and non-ASCII, so clients sign the encoded form), the timestamp in Unix seconds, the nonce, and the lowercase hex SHA-256 of the raw body (of an empty string for no body).
- Verify over the raw body bytes before any parsing; re-serialising parsed JSON changes bytes and breaks valid signatures.
- The body size is limited before hashing (`bodyLimit`, default 1 MB for signed routes).
- Header formats are checked first: timestamp 10 digits, nonce 16–64 URL-safe characters, signature exactly 64 hex characters; anything else is `401 SIGNATURE_INVALID` with no exception thrown by the comparison.
- `|now − timestamp| > 300 s` → `401 SIGNATURE_EXPIRED`; the response carries the server's `Date` header so the client can see its skew.
- Digests are compared with `timingSafeEqual` on two 32-byte buffers, never `===` on strings (`security/timing-attacks-comparisons.md`).
- The nonce is stored only after the signature verifies: `UsedNonces(KeyId, Nonce)` primary key, `INSERT … ON CONFLICT DO NOTHING RETURNING`; no row back → `401 SIGNATURE_REPLAYED`. Rows are purged after 15 minutes in batches: longer than the 600 s span a timestamp stays acceptable (±300 s), with margin for clock differences between instances.
- The signing secret is 32 random bytes, shown once, stored encrypted with the app's data key (`security/encryption-at-rest-key-rotation.md`); it never appears in logs, errors or URLs.
- Tenant, scopes and revocation come from the key row; a valid signature on a revoked key is `401`.

### Standard — adds

- Rotation: a key has at most two active secrets; the server accepts either during the overlap (default 7 days), then the old one is revoked and audited.
- Signed writes also send `Idempotency-Key`: a retry is a new request with a new nonce and timestamp, so replay protection alone does not stop duplicates (`backend/reliability/idempotency.md`).
- The docs publish test vectors (secret, request, canonical string, expected signature) and a reference snippet; most integration failures are canonicalisation mismatches.
- Nginx passes the request URI unchanged (`proxy_pass` without a URI part), so the path and query the client signed are the ones the app sees (`devops/nginx-tls.md`).
- Failures are rate-limited per key and per IP (`backend/reliability/rate-limit.md`); repeated failures raise a security event (`security/security-events.md`).

### Advanced — adds

- Ed25519: the partner uploads a public key and signs the same canonical string; the server verifies with `crypto.verify(null, Data, PublicKey, Signature)` and holds no secret.
- Mutual TLS at Nginx for banks that require it, with the certificate fingerprint bound to the key row.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Valid client, server parsed the JSON and re-stringified it before verifying | Must not happen: verification reads the raw bytes, so key order and spacing do not matter |
| Client clock 7 minutes fast | `401 SIGNATURE_EXPIRED`; the `Date` header shows the server time |
| Attacker replays a captured request 30 s later | Signature valid, nonce already stored → `401 SIGNATURE_REPLAYED`; nothing executed |
| Attacker changes the amount in the body and keeps the signature | Body hash differs → `401 SIGNATURE_INVALID` |
| `X-Signature` of 63 characters, uppercase hex or base64 | `401 SIGNATURE_INVALID` from the format check; `timingSafeEqual` never sees unequal lengths |
| Timestamp sent in milliseconds (13 digits) | Fails the 10-digit format → `401 SIGNATURE_INVALID`; the docs state seconds |
| A proxy reorders query parameters | Mismatch → `401`; Nginx is configured not to rewrite, and the docs say "sign the query exactly as sent" |
| Valid signature by tenant A's key for `GET /orders/<tenant B id>` | `404 ORDER_NOT_FOUND`: the key's tenant scopes the query |
| Body of 20 MB on a signed route | `413` before hashing |
| Data at 100×: 2,000 signed requests/s | HMAC costs microseconds; decrypted secrets cached in memory for 60 s; one primary-key insert per request into `UsedNonces` (about 1.8M live rows at 15 minutes), purged every minute in batches of 10,000 (or Redis `SET NX EX 900`) |
| Twice / parallel: the same signed request arrives twice at the same moment on two instances | The nonce insert succeeds once; the other gets `401 SIGNATURE_REPLAYED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const UsedNonces = pgTable("UsedNonces", {
  KeyId: uuid("KeyId").notNull(),
  Nonce: text("Nonce").notNull(),
  CreatedAt: timestamp("CreatedAt", { withTimezone: true }).notNull().defaultNow(),
}, (T) => [primaryKey({ columns: [T.KeyId, T.Nonce] }), index("IdxUsedNoncesCreated").on(T.CreatedAt)])

const SignatureHeaders = z.object({
  KeyId: z.uuid(),
  Timestamp: z.string().regex(/^\d{10}$/),
  Nonce: z.string().regex(/^[0-9A-Za-z_-]{16,64}$/),
  Signature: z.string().regex(/^[0-9a-f]{64}$/),
})

export const VerifySignedRequest = createMiddleware<AppEnv>(async (c, Next) => {
  const H = SignatureHeaders.safeParse({ KeyId: c.req.header("X-Key-Id"), Timestamp: c.req.header("X-Timestamp"), Nonce: c.req.header("X-Nonce"), Signature: c.req.header("X-Signature") })
  if (!H.success) throw new AppError("SIGNATURE_INVALID", 401)
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(H.data.Timestamp)) > 300) throw new AppError("SIGNATURE_EXPIRED", 401)
  const Key = await SigningKeyCache.fetch(H.data.KeyId)
  if (!Key) throw new AppError("SIGNATURE_INVALID", 401)
  const Body = new Uint8Array(await c.req.arrayBuffer())
  const Url = new URL(c.req.url)
  const Canonical = [c.req.method.toUpperCase(), Url.pathname + Url.search, H.data.Timestamp, H.data.Nonce, createHash("sha256").update(Body).digest("hex")].join("\n")
  const Given = Buffer.from(H.data.Signature, "hex")
  const Valid = Key.Secrets.some((Secret) => timingSafeEqual(createHmac("sha256", Secret).update(Canonical).digest(), Given))
  if (!Valid) throw new AppError("SIGNATURE_INVALID", 401)
  const [Fresh] = await db.insert(UsedNonces).values({ KeyId: Key.Id, Nonce: H.data.Nonce }).onConflictDoNothing().returning({ Nonce: UsedNonces.Nonce })
  if (!Fresh) throw new AppError("SIGNATURE_REPLAYED", 401)
  c.set("Principal", { Type: "ApiKey", Id: Key.Id, TenantId: Key.TenantId, Scopes: new Set(Key.Scopes) })
  await Next()
})
```

Routes: `PayoutsRoutes.post("/", bodyLimit({ maxSize: 1024 * 1024 }), VerifySignedRequest, RequireScope("Payouts.Create"), zValidator("json", PayoutBody), …)`; `zValidator` reads the body Hono already cached from `arrayBuffer()`. `SigningKeyCache` is an LRU (60 s) that loads the key row and decrypts its one or two active secrets into `Buffer`s, returning `null` for unknown, revoked or expired keys, so revocation takes effect within the TTL. A purge job (systemd timer or pg-boss schedule) runs `DELETE … WHERE "CreatedAt" < now() - interval '15 minutes'` in batches of 10,000.

Other stacks: the client side in any language is `HMAC_SHA256(secret, canonical)` in hex; Python `hmac.compare_digest`, Go `hmac.Equal`, PHP `hash_equals` on the server.

## Verify

- [ ] `[M]` The published test vector verifies; changing one body byte, the path or the timestamp fails with 401.
- [ ] `[M]` Sending the same signed request twice: the first succeeds, the second returns `SIGNATURE_REPLAYED`.
- [ ] `[M]` A signature of the wrong length returns 401, not 500.
- [ ] `[M]` `grep` of logs and error bodies shows no secret, signature or canonical string.
- [ ] `[S]` During rotation both secrets verify; after revocation only the new one does.

## Pitfalls

- **Storing the signing secret as a hash like an API key** → the server cannot recompute the HMAC → encrypted at rest, decrypted into a short cache.
- **Nonce stored before the signature is checked** → attackers fill the table with junk → store it only after verifying.
- **Signing the parsed and re-serialised JSON** → valid partners fail at random → sign and verify raw bytes.

## Related

`backend/auth/api-keys.md` · `security/incoming-webhook-verification.md` · `security/timing-attacks-comparisons.md` · `security/encryption-at-rest-key-rotation.md` · `backend/api/public-vs-internal-api.md` · `backend/reliability/idempotency.md`
