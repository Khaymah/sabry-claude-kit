# JWT verification pitfalls

- **Situation:** verifying JWTs in middleware, `jose` or `jsonwebtoken`, tokens from another service or an identity provider (JWKS), `kid` and key rotation, "alg none", one token type accepted where another was meant, roles inside the token, decoding a token on the client, a pentest finding about JWT.
- **Skip when:** the app uses opaque session ids looked up in the database and issues no JWTs. Token lifetimes, refresh rotation and sign-out: `backend/auth/sessions.md`; where signing keys live and how they rotate: `security/secrets.md`.
- **Decision:** every JWT is verified with `jose` `jwtVerify` with the algorithm list, issuer, audience and `typ` pinned per token type, the key chosen by `kid` only from our own key set (or one pinned JWKS URL), and required claims enforced; the token carries identity and a permissions version, never the authority itself. The project's existing convention wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any JWT we issue or accept: pinned algorithms, iss/aud/typ, expiry, key from our own set |
| Standard | Several token types or services: distinct audiences, key ids and rotation, permissions version, JWKS caching |
| Advanced | Third-party identity providers or a public API: per-issuer config, `jti` denylist for emergencies, proof-of-possession where the client supports it |

## Rules

### Minimum — always, never cut

- Verify with `jwtVerify(Token, Key, { algorithms: [...], issuer, audience, typ, requiredClaims })`; never `decode` then trust, never `jsonwebtoken.verify` without `algorithms`.
- `algorithms` is a fixed list per token type (`["HS256"]` or `["EdDSA"]`); `none` and any algorithm of a different family are rejected by construction.
- A symmetric key is never also a public key: an HMAC secret is at least 32 random bytes; asymmetric verification uses a `KeyObject`/`CryptoKey` of the right type, so an `HS256` token signed with our public key fails.
- `exp` is required and short (access: 15 min unless the project already set one); `nbf` and `iat` are checked with a 30 s tolerance.
- Each token type has its own `typ` and `aud` (`at+jwt`/`api`, `reset+jwt`/`password-reset`, `invite+jwt`/`invite`), so a reset or invite token is rejected as an access token.
- Header fields `jku`, `x5u` and embedded `jwk` are ignored; keys come only from our map or one configured JWKS URL. `kid` is a map key, never a path, SQL value or URL.
- Any verification failure is `401 AUTH_INVALID` with no detail about which check failed; the token is never logged (log `jti` and `sub` only).
- Tokens over 8 KB are rejected before parsing (header size limit).
- Tenant and user come from verified claims plus a membership check, never from a request header or body next to the token (`backend/data/multi-tenancy.md`).

### Standard — adds

- Role and permission changes take effect without waiting for expiry: the token carries `pv` (permissions version); middleware compares it with the cached user version and rejects stale tokens on sensitive routes (`backend/auth/rbac.md`).
- Signing keys have `kid`s; two keys are valid during rotation, new tokens use the newest (`security/secrets.md`).
- Remote JWKS through `createRemoteJWKSet` with its built-in cache and cooldown, one instance per issuer, created at boot.
- Tokens issued to other services use asymmetric keys (`EdDSA` or `ES256`) so verifiers cannot mint tokens.

### Advanced — adds

- A `jti` denylist (Redis with TTL until `exp`) for emergency revocation of specific access tokens.
- Per-issuer configuration for third-party identity providers (issuer, audience, JWKS URL, allowed algorithms), never a shared default.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Header `{"alg":"none"}` with an empty signature | `401 AUTH_INVALID`; `none` is not in `algorithms` |
| `HS256` token signed with our published `EdDSA` public key | `401`; the algorithm list and key type do not match |
| `kid: "../../dev/null"` or `kid: "x' OR '1'='1"` | Map lookup misses → `401`; the value never reaches a file or a query |
| Header with `jku: "https://evil.com/keys.json"` | Ignored; key from our set or the pinned JWKS only → `401` |
| Password-reset token sent as `Authorization: Bearer` | `401`: `typ` and `aud` differ from an access token |
| `exp` 20 s ago / 40 s ago | Accepted within the 30 s tolerance / `401` |
| User demoted from admin 2 minutes after the token was issued | Sensitive routes reject the stale `pv` at once with `401`; the client refreshes and gets the new permissions |
| Cross-tenant: valid token for tenant A plus `X-Tenant-Id: B` | The header is ignored or must match a verified membership; tenant B's records are `404` |
| Unknown `kid` from a provider that rotated keys | `createRemoteJWKSet` refetches once (cooldown 30 s); still unknown → `401`; a flood of random `kid`s cannot trigger more than one fetch per cooldown |
| 12 KB token in the header | `431` or `401` before any parsing |
| Data at 100×: 5,000 requests per second | Verification is in-memory (HMAC or EdDSA, microseconds); the permissions version comes from an in-process cache with a short TTL, never a database read per request |
| Twice / parallel: the same access token used by 20 parallel requests | All verify independently; nothing is single-use; revocation is by short `exp`, `pv` or the `jti` denylist |

## Example — Standard, Bun + Hono + jose

```ts
import { SignJWT, jwtVerify, errors, type JWTPayload } from "jose"

const Keys = new Map(Config.Jwt.Keys.map((K) => [K.Id, new TextEncoder().encode(K.Secret)]))
const Access = { typ: "at+jwt", audience: "api", algorithms: ["HS256"], maxAge: "15m" } as const

export async function IssueAccess(UserId: string, TenantId: string, PermissionsVersion: number) {
  return new SignJWT({ tid: TenantId, pv: PermissionsVersion })
    .setProtectedHeader({ alg: "HS256", kid: Config.Jwt.CurrentKeyId, typ: Access.typ })
    .setSubject(UserId).setIssuer(Config.Jwt.Issuer).setAudience(Access.audience)
    .setIssuedAt().setExpirationTime(Access.maxAge).setJti(crypto.randomUUID())
    .sign(Keys.get(Config.Jwt.CurrentKeyId)!)
}

export async function VerifyAccess(Token: string): Promise<JWTPayload & { tid: string; pv: number }> {
  if (Token.length > 8192) throw new AppError("AUTH_INVALID", 401)
  try {
    const { payload } = await jwtVerify(Token, (Header) => {
      const Key = Keys.get(Header.kid ?? "")
      if (!Key) throw new errors.JWKSNoMatchingKey()
      return Key
    }, {
      algorithms: [...Access.algorithms], issuer: Config.Jwt.Issuer, audience: Access.audience, typ: Access.typ,
      clockTolerance: 30, maxTokenAge: Access.maxAge, requiredClaims: ["sub", "exp", "iat", "jti", "tid", "pv"],
    })
    return payload as JWTPayload & { tid: string; pv: number }
  } catch (E) {
    if (E instanceof errors.JOSEError) throw new AppError("AUTH_INVALID", 401)
    throw E
  }
}

export const RequireFreshPermissions = createMiddleware(async (C, Next) => {
  const Claims = C.get("Claims")
  if (Claims.pv !== (await GetPermissionsVersion(Claims.sub!))) throw new AppError("AUTH_INVALID", 401)
  return Next()
})
```

`Config.Jwt.Keys` holds the current and previous keys during rotation; removing the previous one ends its tokens. `GetPermissionsVersion` reads an in-process cache invalidated when roles change. A third-party issuer uses `createRemoteJWKSet(new URL(Issuer.JwksUrl))` in place of the key function, with its own `issuer`, `audience` and `algorithms`.

Other stacks: `jsonwebtoken.verify(T, Key, { algorithms: ["HS256"], issuer, audience })` — never omit `algorithms`; Hono's `hono/jwt`: confirm which claims your version checks (`aud`, `typ`); check the missing ones yourself or use `jose`.

## Verify

- [ ] `[M]` A token with `alg: none`, one with a wrong `aud`, one with a wrong `typ`, and one expired 60 s ago all return 401.
- [ ] `[M]` `grep -rnE "jwt\.decode|decodeJwt|atob\(.*split\('\.'\)" src/` finds no use that grants access.
- [ ] `[M]` Logs of a failed request contain no token string.
- [ ] `[S]` After demoting a user, their next request to an admin route returns 401 without waiting 15 minutes.
- [ ] `[S]` Tokens signed with the previous key verify during rotation and fail after it is removed.
- [ ] `[A]` A `jti` on the denylist is rejected within one second on every instance.

## Pitfalls

- **Verify without `algorithms`** → `alg` confusion or `none` → pinned list per token type.
- **One audience for every token type** → reset and invite tokens work as logins → `typ` + `aud` per type.
- **Roles read from the token for 15 minutes** → a fired admin keeps power → `pv` check on sensitive routes.
- **`kid` used to read a key file** → path traversal to a known file as the key → map lookup only.

## Related

`backend/auth/sessions.md` · `security/secrets.md` · `backend/auth/rbac.md` · `backend/auth/oauth.md` · `backend/auth/password-reset.md`
