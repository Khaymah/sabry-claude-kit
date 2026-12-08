# Server components and server actions

- **Situation:** Next.js App Router code that runs on the server: server components that read the database, `"use server"` actions called from forms or buttons, `revalidatePath`, `use cache`, "the action works from the UI, is it safe?", "the page shows another user's data after deploy".
- **Skip when:** the app is a pure client SPA that talks to a separate API (then `data-fetching.md` and the backend playbooks apply), or the project has no server actions.
- **Decision:** every server action is a public POST endpoint: it re-checks the session, permission and tenant, validates its input with Zod and returns a typed result, exactly like an API route. Server components pass the client only the fields it renders (a DTO), never a raw database row. The project's existing action wrapper, result shape and error codes win over the defaults below; the session, tenant and validation checks stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few actions behind login, one tenant per user |
| Standard | Production, multi-tenant, actions that write money or permissions, cached pages |
| Advanced | Several apps or proxies in front, strict data-classification, high write volume |

## Rules

### Minimum — always, never cut

- Each action starts with `RequireUser(Permission)` (`auth-ui.md`). A hidden button, a layout check or middleware is not a check for an action: anyone can POST its id.
- Validate every argument with a Zod schema at the top (`.safeParse`); ids are UUIDs, strings have a max length, numbers have bounds, amounts are integer minor units (`backend/data/money.md`).
- The tenant and user come from the session, never from an action argument or a hidden form field. Every query, UPDATE and DELETE inside the action carries the tenant filter (`backend/data/multi-tenancy.md`).
- Data-access files start with `import "server-only"`, so a client import fails the build instead of shipping the query code or a secret.
- Pass DTOs to client components: pick the rendered fields. Every prop crossing the server-to-client boundary is serialised into the page payload and readable in the browser.
- Return `{ Ok: true, Data } | { Ok: false, Code, Details? }`, with `Details` shaped as in `backend/api/error-format.md` (`[{ Field, Code }]` for `VALIDATION_FAILED`, `{ Current }` for an edit conflict). Never return raw errors, stack traces or SQL; never throw for an expected business error (production hides the message behind a digest anyway).
- Secrets live in server-only env vars (no `NEXT_PUBLIC_` prefix). Grep for `NEXT_PUBLIC_.*(SECRET|KEY|TOKEN)` finds nothing.

### Standard — adds

- One `Action(Schema, Permission, Handler)` wrapper does session, permission, parse, tenant context and error mapping, so no action can skip a step; a test lists every exported action and asserts it is wrapped.
- Money-moving or create actions take an `IdempotencyKey` from the form (created once per form open) and dedupe on the server (`backend/reliability/idempotency.md`).
- Closure values captured by an inline action are encrypted but still sent to the browser and back: never capture a secret or an authorisation decision; re-derive it inside the action.
- After a write, expire the affected tenant-scoped tag (`Orders:<TenantId>`), not `revalidatePath("/", "layout")`: `revalidateTag(Tag)` in Next.js 15; in Next.js 16 `updateTag(Tag)` inside the action (read-your-writes) or `revalidateTag(Tag, "max")`. Check your version.
- Per-user or per-tenant data is never cached without the scope in the key: `use cache` / `unstable_cache` keys include `TenantId` and, for user data, `UserId`; pages that read `cookies()` stay dynamic.
- Parallelise independent reads in a server component with `Promise.all`; never await one query per child component in a loop (N+1 across components); pass the parent's data down or batch with a per-request `cache()` loader.
- Keep `serverActions.bodySizeLimit` at the default 1 MB; files go through presigned uploads (`file-upload-ui.md`), never through an action body.
- Behind a proxy or a second domain, set `serverActions.allowedOrigins` to the exact hosts; never disable the Origin check.

### Advanced — adds

- `experimental_taintObjectReference` / `taintUniqueValue` on user rows and tokens where the project enables taint, so passing them to the client fails loudly.
- Rate-limit costly actions per user (`backend/reliability/rate-limit.md`); actions are as reachable as any route.
- Audit-log permission and money actions with the action name and actor (`backend/data/audit-log.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker replays the action POST with another tenant's `OrderId` | Query scoped by the session's tenant finds nothing; result `{ Ok: false, Code: "ORDER_NOT_FOUND" }`, same as a missing id |
| Attacker adds `TenantId` or `Role` to the form data, or sends `AmountMinor: "1e30"` | Extra keys ignored: the schema strips them, tenant and role come from the session; the amount fails the 15-digit rule → `VALIDATION_FAILED`, nothing written |
| Staff user without `Orders.Refund` calls the refund action directly | `{ Ok: false, Code: "FORBIDDEN" }`; nothing written |
| Server component passes the full `Users` row to a client avatar | Caught in review: the DTO carries `Name` and `AvatarUrl` only; `PasswordHash` and `Email` never appear in the page source |
| Comment text `<img src=x onerror=…>` returned by an action and rendered | Rendered as text by React; never `dangerouslySetInnerHTML` without a sanitiser |
| Action called with a 5 MB JSON body | Rejected by the body size limit before the handler runs |
| Old tab posts to an action id removed by a new deploy | Action not found; the client shows "the page was updated, reload" and reloads once |
| `use cache` on a function that reads `TenantId` from a closure but not its arguments | Bug: cache key misses the tenant; the tenant id is an explicit argument so it is part of the key |
| Data at 100×: a page of 100 orders (the list cap), each row a server component that loads its customer | Two queries in all: the page (`LIMIT 100`) and one `inArray` batch (or a join) for its customers through a per-request `cache()` loader; never 100 queries |
| Twice / parallel: refund action fired twice by a double click | Second call returns the stored result of the first by `IdempotencyKey`; one refund row |

## Example — Standard, Next.js + Drizzle

```ts
"use server"
import "server-only"

const RefundInput = z.object({
  OrderId: z.string().uuid(),
  AmountMinor: z.string().regex(/^[1-9]\d{0,14}$/).transform(BigInt),
  IdempotencyKey: z.string().uuid(),
})

export function Action<S extends z.ZodTypeAny, R>(Schema: S, Permission: string, Handler: (Input: z.infer<S>, Session: Session) => Promise<R>) {
  return async (Raw: unknown): Promise<ActionResult<R>> => {
    const Session = await GetSession()
    if (!Session) return { Ok: false, Code: "AUTH_REQUIRED" }
    if (!Session.Permissions.includes(Permission)) return { Ok: false, Code: "FORBIDDEN" }
    const Parsed = Schema.safeParse(Raw)
    if (!Parsed.success) return { Ok: false, Code: "VALIDATION_FAILED", Details: Parsed.error.issues.slice(0, 50).map((I) => ({ Field: I.path.join("."), Code: I.code })) }
    try {
      return { Ok: true, Data: await Handler(Parsed.data, Session) }
    } catch (Err) {
      if (Err instanceof AppError) return { Ok: false, Code: Err.Code, Details: Err.Details }
      Logger.error({ Permission, TenantId: Session.TenantId, Name: Err instanceof Error ? Err.name : "Unknown", Code: PgCode(Err) }, "action failed")
      return { Ok: false, Code: "INTERNAL" }
    }
  }
}

export const RefundOrder = Action(RefundInput, "Orders.Refund", async (Input, Session) => {
  const [Order] = await Db.select({ Id: Orders.Id })
    .from(Orders)
    .where(and(eq(Orders.Id, Input.OrderId), eq(Orders.TenantId, Session.TenantId)))
  if (!Order) throw new AppError("ORDER_NOT_FOUND")
  const Refund = await CreateRefund({ ...Input, TenantId: Session.TenantId, ActorId: Session.UserId })
  revalidateTag(`Orders:${Session.TenantId}`)
  return { RefundId: Refund.Id }
})
```

`CreateRefund` locks the order and checks the refundable amount inside one transaction and dedupes on `IdempotencyKey` (`backend/data/money.md`, `backend/data/concurrency.md`). `PgCode` is the helper of `backend/data/advisory-locks.md`; the raw error is never logged (a `DrizzleQueryError` message holds the SQL and its values). A `"use server"` file may export only async functions, so `Action` lives in its own `server-only` module and only the actions are exported from the `"use server"` file; the example shows both together for brevity. Other stacks: Remix actions and SvelteKit form actions are the same public POST: same wrapper, same rules.

## Verify

- [ ] `[M]` Call an action with `curl` and no cookie: `AUTH_REQUIRED`, nothing written.
- [ ] `[M]` Search the HTML and RSC payload of a page for `PasswordHash`, `Email` of other users, or any secret: none.
- [ ] `[S]` A test enumerates exported actions and fails on any not built by `Action(…)`.
- [ ] `[S]` Tenant A's session with tenant B's id on every write action: the `*_NOT_FOUND` code of a missing id.
- [ ] `[S]` Two users of different tenants load the same cached page: each sees only their own data.
- [ ] `[A]` Passing a tainted user object to a client component fails in development.

## Pitfalls

- **Auth checked in the page, not the action** → the action is callable by anyone → check inside every action.
- **`select()` with no columns passed to a client component** → whole row in the browser → DTO.
- **`revalidatePath("/", "layout")` after every write** → whole app re-renders and refetches → tenant tag.
- **Module-level cache of the current user** → shared between requests → `cache()` per request or the session helper.
- **Throwing `new Error("Insufficient balance: 120")`** → message hidden in production, user sees a generic crash → return a code.

## Related

`frontend/auth-ui.md` · `frontend/data-fetching.md` · `frontend/forms.md` · `security/headers-cors-csrf.md` · `backend/data/multi-tenancy.md` · `backend/auth/rbac.md` · `backend/reliability/idempotency.md`
