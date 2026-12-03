# Naming and structure

- **Situation:** naming a function, variable, file, table or route; deciding where a new file goes; a codebase with mixed conventions.
- **Skip when:** never; but the project's existing convention always beats this file.
- **Decision:** the codebase's existing convention first. In a new project, the owner's stack conventions (`Stacks/Bun-Hono.md` §Naming, `Stacks/NextJS.md`) apply. Names say what and why in the domain's words; structure groups by feature.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Every project |
| Standard | Code someone else will read or maintain |
| Advanced | A shared codebase with several contributors |

## Rules

### Minimum — always, never cut

- Before naming anything, read three neighbouring files and copy their convention (case, suffixes, folder placement). Don't introduce a second convention.
- Names use the business's words (`Invoice`, `Refund`, `Enrollment`), the same word everywhere: not `Order` in the API, `Purchase` in the service and `Cart` in the table.
- Functions are verbs (`CalculateTax`, `SendInvoice`); booleans read as questions (`IsPaid`, `HasAccess`, `CanRefund`); collections are plural.
- Units in names when ambiguous: `TimeoutMs`, `AmountMinor`, `SizeBytes`, `ExpiresAt` (a point in time) vs `TtlSeconds` (a duration).
- No `Data`, `Info`, `Manager`, `Helper`, `Utils`, `Temp`, `New`, `2` suffixes. Name what it is.
- Secret and personal fields use the names the logger's redaction list matches (`Password`, `PasswordHash`, `Token`, `TokenHash`, `Secret`, `Otp`, `NationalId`, `CardNumber`, `Authorization`; `quality/observability/logging.md`). A synonym (`Pwd`, `Pin`, `Code`, `Ssn`) is either renamed or added to the list in the same change, or it reaches the logs in clear.
- Functions that read or change tenant data take the tenant (or the caller context) as their first argument, so a missing scope is visible in the signature, not hidden in the body.

### Standard — adds

- One glossary line per domain term in `.agents/memory/` or the README when a term has a specific meaning ("Active member = paid in the last 30 days").
- File names match their main export; one main concept per file.
- API routes kebab-case nouns unless the project uses another style (then follow it) (`/api/v1/password-resets`), actions as sub-resources only when no noun fits (`/orders/{Id}/cancel`).

### Advanced — adds

- Lint rules enforce naming (`@typescript-eslint/naming-convention`) so reviews don't argue about it.
- Public API and event names reviewed like a contract: renaming is a versioned change.

## Edge cases

| Case | Expected behaviour |
|---|---|
| The project mixes conventions | Follow the convention of the folder you are in; list the inconsistency once in the report, don't mass-rename |
| Owner's PascalCase vs the framework's convention (Next.js `page.tsx`, `route.ts`) | Framework-required file names win; everything inside follows the owner's convention |
| External API field names (`amount_cents`) | Keep them in the adapter's provider types; map to our names at the boundary |
| Arabic business term with no good English word | Pick one English term, record the mapping in the glossary, use it everywhere |
| Abbreviations | Only universal ones (`Id`, `Url`, `Api`, `Html`); `Qty`, `Amt`, `Usr` are spelled out |
| 100×: A codebase of 500 files | Names stay findable because folders are by feature and the glossary fixes each term; `grep -rw CancelEnrollment` finds every caller in under a second because each concept has one name |
| Attacker-relevant: a new field `ResetPin` is logged with the request body | Redaction misses it because the name is not in the list → rename to `ResetOtp` or add `Pin` to the list in the same PR; a test logs a sample body and asserts `[REDACTED]` |
| Twice / parallel: Two branches name the same new concept differently | The glossary is the tie-break; the later branch renames before merge |

## Example — Standard, Bun + Hono

```ts
export async function CancelEnrollment(TenantId: string, EnrollmentId: string, CancelledBy: string, Now = new Date()) {
  const Enrollment = await GetActiveEnrollment(TenantId, EnrollmentId)
  const IsWithinRefundWindow = Now.getTime() - Enrollment.StartedAt.getTime() < REFUND_WINDOW_MS
  return IsWithinRefundWindow ? RefundAndCancel(Enrollment, CancelledBy) : CancelWithoutRefund(Enrollment, CancelledBy)
}
```

Not: `async function handle(data) { const res = await getData(data.id); const flag = … }`. `GetActiveEnrollment` filters by `TenantId` and throws `404` for an enrollment of another tenant.

## Verify

- [ ] `[M]` New files sit next to similar files and follow their case and suffixes.
- [ ] `[M]` No new identifier ends in `Data`, `Info`, `Helper`, `Manager`, `Utils`, `2`.
- [ ] `[M]` Durations and amounts carry their unit in the name.
- [ ] `[M]` A logged sample body with every secret-named field (including any new synonym) shows the censor value, not the input.
- [ ] `[S]` Every exported service function that reads tenant data takes `TenantId` (or the caller context) as its first argument.
- [ ] `[S]` The same concept has the same name in route, service, table and frontend type.
- [ ] `[A]` Naming lint rule passes in CI.

## Pitfalls

- **Renaming across the codebase "while I'm here"** → huge diff that hides the real change → separate PR, if at all.
- **Generic names** (`process`, `handle`, `data`) → every reader opens the function to learn what it does → name the outcome.
- **Secret fields under ad-hoc names** (`pwd`, `pin`, `tok`) → the redaction list misses them → standard names, or extend the list.
- **Translating the domain differently in each layer** → bugs from mismatched meanings → one glossary.

## Related

`quality/maintainability/complexity-limits.md` · `Stacks/Bun-Hono.md` §Naming · `Stacks/NextJS.md`
