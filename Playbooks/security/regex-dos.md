# Regex denial of service (ReDoS)

- **Situation:** validation regexes on emails, phones, names or URLs, "one request froze the whole server", tenants defining their own patterns (ticket routing, custom field validation, redirect rules), `new RegExp(search)`, parsing user agents or headers on every request, an `npm audit` ReDoS advisory, a pentest that sent a long string and timed the response.
- **Skip when:** no regex ever runs on input from outside. General CPU and event-loop rules: `quality/performance/event-loop-cpu.md`; `LIKE` search escaping: `security/injection.md`.
- **Decision:** every regex that touches outside input runs on a length-capped string and is linear by construction (no nested or overlapping quantifiers, enforced by lint); the length check stops the chain before the regex runs; user text is never compiled into a JavaScript regex, and features that let tenants write patterns use an RE2 engine or plain operators (equals, contains, starts with). Limits and codes are defaults when the project has none; the cap before the regex and the ban on user-compiled JS regexes stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any server that validates or parses input with regexes |
| Standard | Production: lint rule in CI, adversarial tests per validator, event-loop lag alert, header caps |
| Advanced | Tenant-defined patterns, heavy text processing, public APIs: RE2 engine, worker isolation |

## Rules

### Minimum — always, never cut

- A blocked regex freezes the whole process: request timeouts do not fire while synchronous JS runs. Prevention is the only fix.
- Cap length before matching, and make the cap stop the chain: in Zod 4, `z.string().max(254).pipe(z.string().regex(R))` (or `max(254, { abort: true })`), because by default later checks still run after a failed one.
- No nested quantifiers (`(a+)+`, `(\w+\s?)*`, `(.*)*`), no alternation of overlapping branches under a quantifier (`(a|a)*`, `(\d|\w)+`), no `.*` followed by a similar `.*` with a fixed suffix on unbounded input.
- Never `new RegExp(UserText)`. To search for user text, escape it (`EscapeRegExp`) or use `includes`; for database search use escaped `LIKE` (`security/injection.md`), never `~ ${Pattern}` with a user pattern.
- Headers parsed on every request (user agent, `Accept-Language`, cookies) are truncated (512 characters) before parsing; Nginx caps header size (`large_client_header_buffers`).
- Libraries with ReDoS advisories on request-facing paths (`path-to-regexp`, user-agent parsers, `semver`, validators) are upgraded before release (`security/dependency-supply-chain.md`).

### Standard — adds

- `eslint-plugin-regexp` with `regexp/no-super-linear-backtracking` and `regexp/no-super-linear-move` as errors in CI.
- Each validator regex has a test that feeds a 50,000-character adversarial string (a long run of the repeated character plus a failing tail) and asserts it finishes in under 50 ms.
- Event-loop lag metric with an alert at p99 above 200 ms (`quality/observability/metrics.md`).
- Sanitising or parsing large text (markdown, HTML, emails, documents) above 20 KB runs in a job, not on the request.

### Advanced — adds

- Tenant-defined patterns compile with an RE2 engine (the `re2` package; confirm it loads under the project's runtime in CI) which has no backtracking; patterns it cannot compile (backreferences, lookaround) are rejected at save.
- Text processing that must use backtracking regexes runs in a worker that is terminated after a time budget.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Email field with a 1 MB string | `400 VALIDATION_FAILED` (`too_big`); the email regex never runs |
| `aaaa…a!` (30 characters) against a legacy `^(a+)+$` | The pattern fails lint and is replaced by `^a+$`; matching is linear |
| Tenant saves the routing rule `(x+x+)+y` | Compiled with RE2 and matched in linear time; a rule with a backreference `(a)\1` is `400 VALIDATION_FAILED` with code `regex_unsupported` |
| Search box text `.*(a|aa)*$` | Escaped and matched literally, or sent to `LIKE` escaped; never compiled |
| 8 KB `User-Agent` header | Nginx accepts it within its buffer, the app truncates to 512 before parsing |
| URL path with thousands of repeated segments against the router | Router package on a patched version; Nginx and the app cap URI length (8 KB) |
| 5 MB comment sent to the markdown sanitiser | `400 VALIDATION_FAILED` at the 20,000-character cap; longer documents go through a job |
| Cross-tenant: tenant A's routing rules applied to tenant B's tickets | Rules are loaded by `TenantId`; A's rules never evaluate B's data |
| Data at 100×: 2,000 requests/s, five regex-validated fields each | Linear patterns on at most 254 characters: microseconds per field; event-loop lag stays under the alert |
| Twice / parallel: 100 requests with adversarial strings at once | Each is capped and linear; nothing queues behind a stuck match, which is why no exception is ever made for "just this one regex" |

## Example — Standard, Bun + Hono + Zod

```ts
const EMAIL = /^[^\s@]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,8}$/
const SKU = /^[A-Z0-9][A-Z0-9-]{0,39}$/

export const EmailField = z.string().trim().max(254).pipe(z.string().regex(EMAIL))
export const SkuField = z.string().max(40).pipe(z.string().regex(SKU))

export const EscapeRegExp = (Text: string) => Text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const Operators = {
  Equals: (Value: string, Arg: string) => Value === Arg,
  Contains: (Value: string, Arg: string) => Value.includes(Arg),
  StartsWith: (Value: string, Arg: string) => Value.startsWith(Arg),
} as const

export const RoutingRule = z.object({
  Field: z.enum(["Subject", "FromEmail"]),
  Operator: z.enum(["Equals", "Contains", "StartsWith"]),
  Arg: z.string().min(1).max(200),
})

export function RuleMatches(Rule: z.infer<typeof RoutingRule>, Ticket: { Subject: string; FromEmail: string }) {
  return Operators[Rule.Operator](Ticket[Rule.Field].slice(0, 1000).toLowerCase(), Rule.Arg.toLowerCase())
}

test("email regex is linear on adversarial input", () => {
  const Input = "a".repeat(50_000) + "@"
  const Started = performance.now()
  EMAIL.test(Input)
  expect(performance.now() - Started).toBeLessThan(50)
})
```

Checked on Zod 4.6: with `.max(254).regex(R)` the regex still runs on a 1 MB string; with `.pipe(...)` or `abort: true` it does not; the email pattern answers 50,000-character adversarial inputs in well under 1 ms on Bun 1.4. The email pattern bounds every repetition and has no overlapping quantified groups; it is a sanity check, and the verification email is the real check. The adversarial test calls the raw regex on purpose, to prove linearity even if a cap is ever removed. The routing feature offers operators instead of regexes; only when the owner needs real patterns does it switch to RE2 at Advanced.

Other stacks: Go's `regexp` and Rust's `regex` are RE2-style and linear; Python `re`, Java, .NET and PHP backtrack like JS (.NET accepts a match timeout; Python has the `google-re2` binding).

## Verify

- [ ] `[M]` `grep -rn "new RegExp(" src/` lists only constant patterns or `EscapeRegExp` results.
- [ ] `[M]` Every Zod field with `.regex` has `.max` before it through `.pipe` or `abort: true`.
- [ ] `[S]` The regexp lint rules run in CI and fail on `(a+)+`.
- [ ] `[S]` The adversarial test exists for each validator regex and passes in under 50 ms.
- [ ] `[A]` A tenant pattern with a backreference is rejected at save; RE2 loads in the CI runtime.

## Pitfalls

- **`z.string().regex(R).max(254)`** → the regex runs on the 1 MB string anyway → cap first and stop the chain.
- **Copying a "perfect" email regex from the internet** → nested quantifiers, catastrophic backtracking → simple bounded pattern plus a verification email.
- **Relying on the request timeout** → it cannot interrupt a synchronous match → linear patterns only.

## Related

`quality/performance/event-loop-cpu.md` · `security/injection.md` · `backend/api/request-validation.md` · `security/dependency-supply-chain.md` · `quality/observability/metrics.md`
