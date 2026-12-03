# Signup abuse and free-tier farming

- **Situation:** "people open 50 free accounts to keep using the free plan", bots creating workspaces, free credits or free SMS farmed with new emails, a new free tenant sending spam or phishing through our domain, card testing on the signup card step, "the same person keeps coming back with Gmail dots and +tags".
- **Skip when:** there is no self-serve signup (staff create every tenant) and no free value. Trial length, conversion and `TrialClaims`: `domains/saas/trials.md`; OTP pumping on the phone step: `security/sms-pumping-otp-fraud.md`; CAPTCHA mechanics: `security/captcha-bot-defence.md`.
- **Decision:** signup itself stays cheap and open, but every piece of free value (free plan credits, free sends, trial, sample provisioning) is granted once per real-world identity through `FreeTierClaims`, a table keyed by HMAC hashes of normalised identifiers (canonical email, verified phone, card fingerprint) whose primary key decides parallel claims; risk signals (network prefix velocity, disposable domains, datacenter IPs) never block silently but degrade the signup (challenge, no free value, outbound sending held), and every new tenant starts in a low sending tier until it earns trust. Thresholds, tiers and codes are defaults when the project has none; the owner's rules win. Server-side claims, the same response for existing emails and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Self-serve signup with a free plan or trial: rate limits, canonical email, claim per identity |
| Standard | Free credits or free outbound messages: phone or card claims, sending tiers, disposable list, linked-account review |
| Advanced | Abuse at volume: risk scoring with IP reputation, cluster suspension, card-testing controls, brand look-alike review |

## Rules

### Minimum — always, never cut

- Signup is rate-limited per IPv4 `/24` and IPv6 `/64` prefix and per canonical email (`backend/reliability/rate-limit.md`), default 20 signups per prefix per hour; over it → `429 RATE_LIMITED` with `Retry-After`.
- Canonical email: trimmed, lower-cased, `+tag` removed, dots removed for `gmail.com` (and `googlemail.com` folded into it); it is the claim key, never the stored login email.
- Free value is granted by inserting one `FreeTierClaims(Kind, KeyHash, TenantId)` row per identifier inside a savepoint; any conflict rolls back the savepoint and the tenant is created without the free value. Never `SELECT` then grant.
- `KeyHash` is an HMAC-SHA256 with a server secret (`security/secrets.md`), so the table holds no raw emails or phones and cannot be joined back by someone with a database dump.
- The signup body never chooses plan, credits, limits or `TenantId`; the plan comes from the public plan list on the server, anything else is ignored (`security/mass-assignment.md`).
- An email that already has an account gets the same "check your email" response as a new one (`domains/saas/tenant-onboarding.md`), so signup is not an account-existence oracle.

### Standard — adds

- Phone claims only after OTP verification and card claims only from the provider's card fingerprint after a zero-amount verification; IP addresses and device ids are signals, never claim keys (offices share one IP).
- Disposable email domains come from a table refreshed weekly; a match → `400 VALIDATION_FAILED` with `Details: [{ Field: "Email", Code: "disposable" }]`, or "allowed without free value" if the owner prefers.
- `Tenants.SendingTier` = `new | trusted | held`: `new` tenants get daily caps on outbound email (default 200) and SMS (default 50); over the cap → `429 SEND_LIMIT_NEW_ACCOUNT` with `Retry-After` until the next local day. `trusted` after the first successful payment, or after 14 days with bounce under 5% and complaints under 0.3%.
- A complaint rate above 0.3% or a spam-trap hit moves the tenant to `held` (all outbound paused, staff alerted); sending resumes only by a staff action with a reason (`domains/saas/admin-console.md`).
- Risk outcome is one of `allow`, `challenge` (phone OTP or card verification before free value and before sending), `review` (tenant usable, no outbound, staff queue). The score and its reasons are never shown to the user.
- Signups whose claims collide are linked: staff see the cluster (tenants sharing a claim hash) in the console, not raw identifiers.
- Card verification step: at most 3 declined cards per tenant and 10 per prefix per hour, then the step is locked for 24 h and an alert fires (card testing).

### Advanced — adds

- IP reputation (datacenter, VPN, Tor) and ASN velocity from a cached lookup done before the transaction, never inside it.
- Brand look-alike check on slug and display name (`paypa1`, `instapay-support`) sends the tenant to `review`; its public pages carry `noindex` and a "report abuse" link while `new`.
- Cluster suspension: confirmed abuse suspends every unpaid tenant in the cluster (`suspended`, `domains/saas/tenant-offboarding.md`), never a paying one without review; data is kept.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `ali.m+2@gmail.com` signs up after `alim@gmail.com` | Same canonical key; tenant is created on the free plan with `FreeTierGranted: false` and an offer of the paid plan; no credits |
| Two signups with the same verified phone at the same moment | Primary key `(Kind, KeyHash)`: one savepoint inserts, the other conflicts and rolls back only its claim; one tenant gets free value |
| 300 signups in an hour from one `/24` | The 21st and later get `429 RATE_LIMITED` with `Retry-After`; already created tenants stay but are flagged for review |
| 30 employees of one company sign up from the office IP | Corporate domain already verified by a tenant → "ask to join" flow instead of new workspaces; the prefix limit still applies |
| `user@mailinator.com` | `400 VALIDATION_FAILED` with `Code: disposable` (or allowed without free value per the owner) |
| New free tenant tries to send 5,000 emails on day one | First 200 go; the rest `429 SEND_LIMIT_NEW_ACCOUNT`; nothing is sent from our domain past the cap |
| Signup body includes `Plan: "Enterprise"`, `Credits: 100000`, `TenantId` of another tenant | Ignored; the tenant is created on the server-chosen plan with a server-generated id |
| 8 different cards declined on the card step within 10 minutes | Step locked after 3 per tenant (10 per prefix) for 24 h; alert; no further provider calls |
| One card fingerprint behind 12 free tenants | Claim allows the first only; the cluster appears in the console; unpaid members suspended after review, data kept |
| Old tenants created before claims existed | Backfill job inserts their claims with `ON CONFLICT DO NOTHING`; collisions are reported, nobody loses access or credits retroactively |
| Data at 100×: 20k signups a day from a campaign | Each signup adds 2–3 primary-key inserts; reputation lookups cached and done before the transaction; no table scan on claims |
| Twice / parallel: the signup form submitted twice | Onboarding idempotency returns the first tenant; if a second tenant slips through, its claim insert waits on the first, conflicts, returns `false`, and that tenant gets no free value |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const FreeTierClaims = pgTable("FreeTierClaims", {
  Kind: text("Kind").notNull(),
  KeyHash: text("KeyHash").notNull(),
  TenantId: uuid("TenantId").notNull(),
  ClaimedAt: timestamp("ClaimedAt", { withTimezone: true }).notNull().defaultNow(),
}, (T) => [primaryKey({ columns: [T.Kind, T.KeyHash] }), index("FreeTierClaimsTenant").on(T.TenantId)])

export function CanonicalEmail(Raw: string) {
  const Trimmed = Raw.trim().toLowerCase()
  const At = Trimmed.lastIndexOf("@")
  if (At < 1 || Trimmed.length > 254) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Email", Code: "invalid" }])
  const Domain = Trimmed.slice(At + 1).replace(/^googlemail\.com$/, "gmail.com")
  const Local = Trimmed.slice(0, At).split("+")[0]
  return { Key: `${Domain === "gmail.com" ? Local.replaceAll(".", "") : Local}@${Domain}`, Domain }
}

export async function ClaimFreeTier(Tx: TTx, TenantId: string, Keys: { Kind: TClaimKind; Value: string }[]) {
  const Rows = Keys.map((K) => ({ Kind: K.Kind, KeyHash: HmacKey(`${K.Kind}:${K.Value}`), TenantId }))
    .sort((A, B) => `${A.Kind}:${A.KeyHash}`.localeCompare(`${B.Kind}:${B.KeyHash}`))
  try {
    await Tx.transaction(async (Sp) => {
      const Inserted = await Sp.insert(FreeTierClaims).values(Rows).onConflictDoNothing().returning({ Kind: FreeTierClaims.Kind })
      if (Inserted.length !== Rows.length) throw new AppError("FREE_TIER_ALREADY_CLAIMED", 409)
    })
    return true
  } catch (E) {
    if (E instanceof AppError && E.Code === "FREE_TIER_ALREADY_CLAIMED") return false
    throw E
  }
}
```

`ClaimFreeTier` runs inside the signup transaction after the tenant row exists; it returns `false` instead of failing the signup, and the caller grants credits (ledger entry, `backend/data/money.md`) only on `true`. Drizzle's nested `transaction` is a savepoint, so a conflict undoes only the claims; rows are sorted so two signups sharing two identifiers lock them in the same order (no deadlock). `FreeTierClaims` is a platform table on purpose: its key has no `TenantId` because one identity must collide across tenants, and the app reads it only through this function and the staff console. `HmacKey` uses a secret from `SystemSettings`; rotating it means rehashing claims in a job.

## Verify

- [ ] `[M]` 10 parallel signups with dotted and `+tag` variants of one Gmail address: one tenant has free value.
- [ ] `[M]` A signup body with `Plan` or `Credits` creates the default free tenant only.
- [ ] `[S]` A `new` tenant cannot send email 201 on its first day; a complaint spike moves it to `held`.
- [ ] `[S]` `FreeTierClaims` contains no plaintext email or phone.
- [ ] `[A]` Suspending a cluster leaves paying tenants untouched and keeps all data.

## Pitfalls

- **Checking "has this email used the free tier" with a `SELECT`** → parallel signups both win → primary key plus savepoint.
- **Blocking by IP address** → whole offices and mobile carriers locked out → IP as a rate-limit signal, identities as claims.
- **Full sending rights on day one** → our domain blacklisted by one spammer → sending tiers.
- **Telling the user why they were flagged** → abusers tune around the rules → generic outcome, reasons for staff only.

## Related

`domains/saas/trials.md` · `domains/saas/tenant-onboarding.md` · `security/captcha-bot-defence.md` · `security/sms-pumping-otp-fraud.md` · `security/business-logic-abuse.md` · `devops/email-deliverability-dns.md` · `backend/reliability/rate-limit.md`
