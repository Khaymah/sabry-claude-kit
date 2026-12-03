# Injection: SQL, XSS, SSRF, paths, commands

- **Situation:** raw SQL, `sql.raw`, sorting or filtering by a user-supplied column, rendering user HTML or markdown, "fetch this URL" or webhook-URL features, link previews, file paths from user input, shelling out, a pentest finding about injection.
- **Skip when:** nothing user-controlled reaches a query, a page, a URL fetch, a path or a process (rare). File content checks: `backend/files/uploads.md`.
- **Decision:** user input is always data, never code: parameters for SQL, allowlists for anything structural (column, direction, path, command), escaping by the framework for HTML, and a resolve-then-validate fetch for any URL we call.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any app with a database or UI: parameters, allowlists, no raw HTML |
| Standard | Rich text or markdown, webhook URLs, URL import, file paths, exports |
| Advanced | Fetching arbitrary customer URLs at scale, user-supplied templates or code, multi-tenant on shared infrastructure |

## Rules

### Minimum — always, never cut

- Drizzle query builder or `sql` template for everything; interpolated values inside `sql\`\`` become placeholders. `sql.raw()` and string concatenation never receive user input.
- `ORDER BY`, column names and sort direction come from an allowlist map (`{ CreatedAt: Orders.CreatedAt }`) read with `Object.hasOwn` (or a `Map`), never from `sql.raw(Query.sort)` or a template string; on a plain object `sort=constructor` resolves to an inherited function.
- `LIKE` input escapes `%`, `_` and `\` so a user cannot turn a search into a full scan; the term is length-capped (for example 2–100 characters), the query selects listed columns with a `LIMIT`, and `%term%` on a large table is backed by a `pg_trgm` GIN index on the searched column.
- Never `dangerouslySetInnerHTML`, `innerHTML`, `v-html` or `{@html}` with user content unless it is the stored server-sanitised `*Html` column (`security/xss-user-content.md`) or went through a sanitiser (DOMPurify with a tag allowlist) in the same function.
- Markdown from users renders with raw HTML disabled, or output goes through the sanitiser; links get `rel="noopener noreferrer nofollow"` and only `http`, `https`, `mailto` schemes (`javascript:` and `data:` are rejected).
- JSON embedded in a page escapes `<` as `\u003c`; user data never lands in `<script>`, inline event handlers or `style` attributes.
- Files are never opened by a user-supplied path: take an id, look up the stored key, and build the path from that. If a name must be used, `basename` plus a check that the resolved path starts with the base directory.
- No `exec`, `child_process.exec` or `Bun.$` with user text in a shell string; use `spawn` with an argument array and an allowlist of commands. Never `eval`, `new Function` or `vm` on user input.

### Standard — adds

- Any feature that fetches a user-supplied URL (webhook target, image import, link preview, RSS, OAuth metadata) goes through one `SafeFetch`: `https` only (and `http` only if the owner says), resolve DNS first, reject private, loopback, link-local and metadata ranges (`10/8`, `172.16/12`, `192.168/16`, `127/8`, `169.254/16`, `100.64/10`, `0.0.0.0`, `::1`, `fc00::/7`, `fe80::/10`, and IPv4-mapped IPv6), then connect to the resolved IP. Ports are limited to 443 (and 80 when `http` is allowed), and NAT64 (`64:ff9b::/96`) and 6to4 (`2002::/16`) addresses are blocked like the IPv4 ranges they wrap.
- Redirects are followed manually, at most 3, each hop re-validated; response size and time are capped (`backend/reliability/outbound-calls.md`).
- Cloud metadata (`169.254.169.254`) is blocked at the network layer too; app checks alone are not the only wall.
- Egress from the app to the internal network is denied by firewall unless a service needs it.
- Stored user HTML (descriptions, comments) is sanitised on write and again on render when the sanitiser version changes.
- Escape per context: HTML body, attribute, URL, CSS and JS are different; use the framework's binding, not hand-made `replace`.

### Advanced — adds

- Fetches run in a separate worker or network segment with no route to internal services or the database.
- User-supplied templates run in a sandbox (no `constructor` access, no file or network), or are replaced by a fixed placeholder syntax.
- Trusted Types and a strict CSP (`security/headers-cors-csrf.md`) as the second layer against XSS.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `sort=CreatedAt;DROP TABLE x` or `sort=Password` (a real column the user must not sort by) | Not in the allowlist: `400 VALIDATION_FAILED` on `Sort`; a valid-looking but forbidden column is rejected the same way |
| URL `http://evil.com@127.0.0.1/` or `http://2130706433/` or `http://0x7f.1/` | Parsed with the `URL` class, hostname resolved, the resulting IP checked; never string-matched on the hostname |
| DNS rebinding: first lookup is public, the connection resolves to `127.0.0.1` | Connect to the validated IP itself (pin it, send the original `Host`/SNI); never resolve twice |
| Public URL redirects to `http://169.254.169.254/` | Each redirect hop is re-resolved and re-validated; blocked at the hop |
| `file:`, `gopher:`, `ftp:` or `javascript:` schemes | Rejected by the scheme allowlist before any fetch or render |
| Filename `../../etc/passwd`, `..%2f`, `C:\x`, or a null byte | Never used as a path; resolved path outside the base directory is a 400 |
| Markdown image `![](https://tracker/x.png)` in a comment | Allowed only if the owner accepts remote images; otherwise proxied or stripped (it leaks the reader's IP) |
| Old rows saved before sanitising existed | Sanitised at render time as well as on write, so legacy rows cannot execute |
| Data at 100×: a "fetch my feed" feature with 100k URLs | Fetches are queued as jobs with per-host concurrency (2), per-tenant limits, a 5 s timeout and a 5 MB body cap read as a stream; one slow or huge target cannot fill the workers |
| Search for `a` on 10M orders | Under the 2-character minimum → 400; longer terms use the trigram index and return at most 50 rows |
| Twice / parallel: the same URL submitted twice | Validation is stateless and runs on every call; the duplicate effect is stopped by a unique constraint or idempotency key, not by "we already checked it" |

## Example — Standard, Bun + Hono + Drizzle

```ts
const SortColumns = {
  CreatedAt: Orders.CreatedAt,
  TotalMinor: Orders.TotalMinor,
  Status: Orders.Status,
} as const

export function OrderBy(Sort: string, Dir: string) {
  if (!Object.hasOwn(SortColumns, Sort)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Sort", Code: "invalid_value" }])
  const Column = SortColumns[Sort as keyof typeof SortColumns]
  if (Dir !== "asc" && Dir !== "desc") throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Dir", Code: "invalid_value" }])
  return Dir === "asc" ? asc(Column) : desc(Column)
}

export const EscapeLike = (Value: string) => Value.replace(/[\\%_]/g, (C) => `\\${C}`)

export function SearchOrders(TenantId: string, Term: string) {
  if (Term.length < 2 || Term.length > 100) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Q", Code: Term.length < 2 ? "too_small" : "too_big" }])
  return Db.select({ Id: Orders.Id, Reference: Orders.Reference, Status: Orders.Status, CreatedAt: Orders.CreatedAt }).from(Orders)
    .where(and(eq(Orders.TenantId, TenantId), ilike(Orders.Reference, `%${EscapeLike(Term)}%`)))
    .orderBy(desc(Orders.CreatedAt)).limit(50)
}

const Blocked = new BlockList()
for (const [Net, Prefix] of [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["127.0.0.0", 8], ["169.254.0.0", 16], ["100.64.0.0", 10], ["0.0.0.0", 8], ["192.0.0.0", 24], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) Blocked.addSubnet(Net, Prefix, "ipv4")
Blocked.addSubnet("::", 128, "ipv6")
Blocked.addSubnet("::1", 128, "ipv6")
Blocked.addSubnet("ff00::", 8, "ipv6")
Blocked.addSubnet("fc00::", 7, "ipv6")
Blocked.addSubnet("fe80::", 10, "ipv6")
Blocked.addSubnet("64:ff9b::", 96, "ipv6")
Blocked.addSubnet("2002::", 16, "ipv6")

function Unmap(Address: string) {
  const Hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(Address)
  if (!Hex) return Address.replace(/^::ffff:/i, "")
  const [High, Low] = [parseInt(Hex[1], 16), parseInt(Hex[2], 16)]
  return `${High >> 8}.${High & 255}.${Low >> 8}.${Low & 255}`
}

async function Resolve(Hostname: string) {
  const Records = await dns.lookup(Hostname, { all: true })
  if (Records.length === 0) throw new AppError("FETCH_DNS_FAILED", 400)
  for (const R of Records) {
    const Mapped = Unmap(R.address)
    if (Blocked.check(Mapped, Mapped.includes(":") ? "ipv6" : "ipv4")) throw new AppError("FETCH_TARGET_FORBIDDEN", 400)
  }
  return Records[0]
}

export async function SafeFetch(Input: string, Hops = 0): Promise<Response> {
  const Url = new URL(Input)
  if (Url.protocol !== "https:" || (Url.port !== "" && Url.port !== "443") || Hops > 3) throw new AppError("FETCH_URL_INVALID", 400)
  const Target = await Resolve(Url.hostname)
  const Pinned = new URL(Url)
  Pinned.hostname = Target.family === 6 ? `[${Target.address}]` : Target.address
  const Res = await fetch(Pinned, { redirect: "manual", headers: { Host: Url.host }, signal: AbortSignal.timeout(5000), tls: { serverName: Url.hostname } })
  const Next = Res.headers.get("Location")
  if (Res.status < 300 || Res.status >= 400 || !Next) return Res
  await Res.body?.cancel()
  return SafeFetch(new URL(Next, Url).toString(), Hops + 1)
}
```

Callers read the body through a size-capped reader (stop and abort past 5 MB), never `await Res.text()` on an unknown target.

Other stacks: `ssrf-req-filter` or `Dagger`-style egress proxies (Smokescreen) do the same at the network layer; Next.js server actions and route handlers use the same `SafeFetch`. Pinning the IP while keeping SNI depends on the runtime's `fetch`; if it cannot, run the fetch through an egress proxy that does.

## Verify

- [ ] `[M]` `?sort=Password` and `?sort=CreatedAt;--` both return 400.
- [ ] `[M]` Searching for `%` or `_` matches only literal `%` and `_`.
- [ ] `[M]` Saving `<img src=x onerror=alert(1)>` as a comment and viewing it runs no script.
- [ ] `[M]` `grep -rn "sql.raw\|dangerouslySetInnerHTML\|child_process\|\.exec(" src/` lists only reviewed uses with no user input.
- [ ] `[S]` `SafeFetch` rejects `http://127.0.0.1`, `http://[::1]`, `http://169.254.169.254`, `http://2130706433`, and a public URL redirecting to them.
- [ ] `[S]` A stub DNS that answers public then private is blocked (rebinding test).
- [ ] `[A]` The fetch worker cannot reach the database host from its network.

## Pitfalls

- **`sql.raw(\`ORDER BY ${Sort}\`)`** → full SQL injection through a sort parameter → allowlist map.
- **Blocking by hostname string (`localhost`, `127.0.0.1`)** → decimal, hex, IPv6 and DNS names bypass it → resolve then check the IP.
- **Validating the URL, then fetching it (second lookup)** → rebinding window → connect to the validated address.
- **Sanitising markdown source, then rendering** → the renderer re-introduces HTML → sanitise the final HTML.
- **`path.join(Base, UserName)`** → `..` escapes the base → resolve and compare prefix, or use ids.

## Related

`backend/files/uploads.md` · `backend/files/import-export.md` · `backend/reliability/outbound-calls.md` · `security/headers-cors-csrf.md` · `Stacks/Database.md`
