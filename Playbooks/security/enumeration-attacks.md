# Enumeration outside sign-in

- **Situation:** "someone can tell which phones have accounts", walking order or invoice numbers, `403` vs `404` reveals that a record exists, invite or share dialogs saying "this user is already registered", username or shop-name availability checks, mention search listing other companies' users, guessable file or tracking links, a pentest finding about enumeration.
- **Skip when:** the endpoint answers nothing about objects or people it does not already show the caller. Sign-in, reset and sign-up enumeration and timing: `security/timing-attacks-comparisons.md`; guessing coupon and gift codes: `security/promo-coupon-abuse.md` and `domains/commerce/gift-cards.md`.
- **Decision:** any answer to "does X exist" is identical for missing, deleted, another tenant's and not-allowed-to-see (`404`, same body, same headers); anything reachable without login is found by a random token, not a guessable key; and each caller's misses are counted so probing hits a limit and raises an alert. Codes and limits are defaults when the project has none; the tenant filter and the identical miss response stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any app with records or people: identical 404s, no existence hints in messages, tokens for public links |
| Standard | Production: miss counters with alerts and 429, scoped people search, availability checks limited |
| Advanced | Public APIs and high-value data: honey ids, uniform response timing on public lookups |

## Rules

### Minimum — always, never cut

- Missing, soft-deleted, other tenant's and outside the caller's scope all return the same `404 <ENTITY>_NOT_FOUND`. `403` only when the caller can already see the object but may not perform the action (`backend/auth/rbac.md`).
- The same rule for `HEAD`, `If-None-Match`, `OPTIONS` and error bodies: no `ETag`, `Content-Length` class or header differs between "exists but hidden" and "does not exist".
- Messages never name another tenant, a deactivated user, or "belongs to another account". Ids in error `Details` are only the ids the caller sent.
- Inviting a teammate by email answers "invitation sent" whether or not the address has an account anywhere; only "already a member of this workspace" may be said, because the inviter can already see the member list.
- Guest checkout with a phone or email that has an account continues through the same OTP step, without a "you already have an account" banner before the code is verified.
- Pages that work without login (order tracking, invoice view, certificate check) look up a random token of at least 128 bits, or the number plus a second factor the customer has (`backend/data/ids-and-numbers.md`).
- People search (mentions, assignee pickers) runs inside the caller's tenant and scope, needs at least 2 characters, returns at most 20 rows, and returns only `Id` and display name, never email or phone.

### Standard — adds

- Every object lookup miss calls `CountMiss`: an atomic counter per user (or per IP when anonymous) per 5 minutes; each miss logs `Access.ReferenceNotFound` (`security/security-events.md`), and past 200 misses the caller gets `429 RATE_LIMITED` with `Retry-After`.
- Availability checks (username, shop slug, subdomain) are signed-in or behind CAPTCHA, limited to 30 per minute per user, and never exist for emails, phones or national ids.
- GraphQL or OpenAPI for private clients: introspection and docs off in production; field suggestions in error messages off.
- Bulk lookup endpoints (`POST /contacts/match` with 1,000 phones) exist only for roles that own the data, are tenant-scoped, and return matches inside the tenant only.

### Advanced — adds

- Honey records (ids that no real flow references) alert on first access.
- Public lookups pad to a fixed minimum duration so hits and misses take the same time.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `GET /orders/{id}` with another tenant's real order id | `404 ORDER_NOT_FOUND`, body and headers identical to a random uuid |
| The same for a soft-deleted order of the caller's tenant | `404 ORDER_NOT_FOUND` |
| `GET /orders/not-a-uuid` | `400 VALIDATION_FAILED` for the format; this reveals nothing about existence |
| Invite `ahmed@x.com`, who has an account in another tenant | `200` "invitation sent"; nothing about the other account |
| Guest checkout with a phone that has an account | OTP sent and the same screen shown; the account is linked only after the code is verified |
| Attacker walks `/track/ORD-2026-000124`, `…125` | `404` without the token or phone suffix; misses counted, `429` after the limit |
| Mention search `@a` | `400 VALIDATION_FAILED`; `@ah` returns up to 20 members of the caller's tenant with name only |
| `HEAD /files/{id}` for another tenant's file | `404`, same as `GET`; no `ETag` or size |
| Signed-in user sends 500 sequential ids in 2 minutes | 500 events; the IDOR alert fires once; requests past 200 misses get `429` until the window ends |
| Data at 100×: 10,000 probes a minute from 500 IPs | Each miss is one primary-key lookup plus one Redis `INCR`; Nginx limits per IP; the alert carries the top IPs |
| Twice / parallel: two requests probe the same id at once | Both `404`; both counted, because the counter is an atomic `INCR` |

## Example — Standard, Bun + Hono + Drizzle

```ts
const IdParam = z.object({ Id: z.uuid() })

OrderRoutes.get("/:Id", zValidator("param", IdParam), async (C) => {
  const { Id } = C.req.valid("param")
  const Scope = C.get("Scope")
  const [Row] = await db.select(OrderOutputColumns).from(Orders)
    .where(and(eq(Orders.TenantId, Scope.TenantId), eq(Orders.Id, Id), NotDeleted(Orders), OrderVisibleTo(Scope)))
    .limit(1)
  if (!Row) {
    await CountMiss(C, "Order")
    throw new AppError("ORDER_NOT_FOUND", 404)
  }
  return C.json(Row)
})

export async function CountMiss(C: Context<AppEnv>, Entity: string) {
  const Who = C.get("UserId") ?? `ip:${C.get("ClientIp")}`
  const Key = `miss:${Who}:${Math.floor(Date.now() / 300_000)}`
  const Result = await Redis.multi().incr(Key).expire(Key, 300, "NX").exec().catch(() => null)
  const Count = Number(Result?.[0]?.[1] ?? 0)
  LogSecurityEvent(C, "Access.ReferenceNotFound", { Entity })
  if (Count > GetSetting("Enumeration.MaxMisses")) {
    C.header("Retry-After", "300")
    throw new AppError("RATE_LIMITED", 429)
  }
}
```

`OrderVisibleTo` applies branch or owner scope (`backend/auth/scoped-access.md`) inside the same `WHERE`, so a hidden order and a missing one take the same path. A Redis failure counts nothing and lets the request through; the `404` itself never depends on Redis.

Other stacks: Laravel `findOrFail` inside a tenant-scoped query gives the same 404; Django `get_object_or_404(Order.objects.filter(tenant=...), pk=...)`.

## Verify

- [ ] `[M]` Another tenant's id, a deleted id and a random id return byte-identical responses (status, body, headers except date and request id).
- [ ] `[M]` Inviting an email registered in another tenant shows the same message as a new email.
- [ ] `[M]` Mention search returns no email or phone fields and no other tenant's users.
- [ ] `[S]` 201 misses in 5 minutes return 429 with `Retry-After`.
- [ ] `[S]` Production GraphQL introspection query is refused.
- [ ] `[A]` Reading a honey id raises an alert within a minute.

## Pitfalls

- **`403 Forbidden` for another tenant's record** → confirms it exists → `404`.
- **Checkout banner "this phone already has an account, sign in"** → a free phone-number oracle → OTP first, identical flow.
- **Assignee picker that searches all users globally** → lists every company's staff → tenant and scope in the query.

## Related

`security/timing-attacks-comparisons.md` · `security/idor-object-access.md` · `backend/auth/rbac.md` · `backend/data/ids-and-numbers.md` · `security/security-events.md` · `backend/reliability/rate-limit.md`
