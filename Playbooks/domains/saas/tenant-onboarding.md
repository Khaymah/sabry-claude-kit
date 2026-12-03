# Tenant onboarding

- **Situation:** "sign up a new company", creating the workspace on signup, default data for a new tenant (roles, settings, sample items), a setup wizard, "the user signed up but never finished setup", subdomain or slug selection.
- **Skip when:** tenants are created by staff only, with data imported by hand. Seed mechanics in general: `backend/data/seeding.md`.
- **Decision:** signup creates the user, the tenant, the owner membership and the required defaults in one transaction, so a tenant never exists half-made; optional setup (wizard steps, sample data, integrations) is tracked as a resumable `OnboardingSteps` state on the tenant, each step idempotent, so abandoning and coming back continues where the user stopped. Step names, slugs and codes below are defaults when the project has none; the owner's flow and existing code win. Tenant isolation, validation at the edge and idempotent signup stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Signup creates a tenant and owner; defaults seeded in the same transaction |
| Standard | Email verification, slug or subdomain, a setup wizard with saved progress, sample data, abandoned-signup follow-ups |
| Advanced | Self-serve at volume, abuse controls, provisioning external resources (DNS, storage buckets, payment accounts) per tenant |

## Rules

### Minimum — always, never cut

- One transaction: `Users` (or find the existing verified user), `Tenants`, `Memberships(Role = owner)`, and required defaults (roles and permissions, `TenantSettings` with zone `Africa/Cairo`, currency `EGP`, the VAT rate from the tax-rate table if the tenant is registered (`domains/billing/vat-egypt.md`), never a literal, numbering sequences). Any failure rolls back all of it.
- Required defaults are seeded by versioned, idempotent functions keyed by tenant (`backend/data/seeding.md`), the same functions a repair job can re-run.
- The new tenant's id comes from the server; no client-supplied `TenantId` anywhere in signup.
- Input validated at the edge: company name length, slug format, email normalised, phone E.164; duplicate email for an existing user → sign in or join flow, not a second user.

### Standard — adds

- Slug: lower-case `[a-z0-9-]`, 3–40 chars, reserved list (`www`, `api`, `admin`, `app`, `mail`, staff names), unique by index; the index decides on parallel signups (`409 SLUG_TAKEN` with suggestions).
- `Tenants.OnboardingStatus` (`created → verified → setup_in_progress → ready`) and `OnboardingSteps(TenantId, Step, CompletedAt, Data)` with unique `(TenantId, Step)`; the wizard reads the first incomplete step.
- Each step writes its data and marks itself complete in one transaction; repeating a completed step updates instead of duplicating (upsert on its natural key).
- Optional sample data is inserted with `IsSample = true` so "remove sample data" deletes exactly those rows and nothing the user created.
- Email verification required before inviting others or taking payments, not before exploring.
- External provisioning (subdomain DNS, storage prefix, payment sub-account) runs as jobs after commit, each idempotent and retried; the tenant shows "setting up" for those parts until done (`backend/reliability/background-jobs.md`).
- Abandoned setup: reminders at 1 and 3 days, each a delayed job whose handler re-reads `OnboardingSteps` and exits if the step is complete; unverified tenants with no activity are purged after N days (default 30) by a retention job (`backend/data/data-retention.md`).
- Signup is rate-limited per IP and per email (`backend/reliability/rate-limit.md`); disposable domains are blocked if the owner wants.
- A trial starts per `domains/saas/trials.md` in the same transaction if the plan has one.

### Advanced — adds

- Templates by industry (clinic, store, school) as versioned seed packs chosen in the wizard.
- Provisioning saga with compensating steps when an external resource fails permanently.
- Signup risk scoring before provisioning costly resources.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Seeding defaults fails after the tenant row was inserted | Whole transaction rolls back; no tenant without roles or settings |
| Two people pick the slug `cairo-dental` at the same moment | One wins on the unique index; the other gets `409 SLUG_TAKEN` with suggestions |
| Slug `admin`, `API`, `caïro`, `-x-` | `422` (reserved, case-folded, non-ASCII, bad hyphens) |
| User closes the browser on wizard step 3 of 5 | Next login opens step 3; steps 1–2 data intact |
| Step 2 submitted twice (double click, back button) | Upsert on the step's natural key; one set of rows |
| User removes sample data after editing a sample product | Removes `IsSample` rows only; an edited sample row is kept if the owner chose "edits make it real" (default: still sample) and the UI says so |
| DNS provisioning job fails for the custom subdomain | Tenant usable on the default URL; job retries; after retries exhausted, staff alerted, tenant sees status |
| Existing user (member of tenant A) signs up a new company | New tenant created with them as owner; no second user row; session switches to the new tenant explicitly |
| Old tenants created before a new default (a new role) was added | The versioned seed runs for them by a migration job; idempotent, no duplicates |
| Data at 100×: 2,000 signups an hour from a campaign | Transaction stays small (defaults only, sample data and provisioning in jobs); slug index lookups; rate limits per IP |
| Anonymous signup with the email of an existing user | No tenant is linked to that user; same "check your email" response; the real owner is emailed a sign-in link |
| Twice / parallel: the signup form is submitted twice | Unique normalised owner email for unverified pending signups (or an idempotency key from the form) returns the first tenant; never two tenants |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SignUp(Input: TSignUpInput, SessionUserId: string | null) {
  const Slug = ValidateSlug(Input.Slug)
  const Email = NormaliseEmail(Input.Email)
  return db.transaction(async (Tx) => {
    const User = SessionUserId ? await LoadUser(Tx, SessionUserId) : await CreateUserIfNew(Tx, Email, Input.Name)
    if (!User) {
      await Tx.insert(Outbox).values({ TenantId: PlatformTenantId, AggregateId: crypto.randomUUID(), Topic: "AccountExistsEmail", Payload: { Email } })
      return { Status: "CheckEmail" as const }
    }
    const [Tenant] = await Tx.insert(Tenants).values({
      Name: Input.CompanyName, Slug, OnboardingStatus: "created", TimeZone: "Africa/Cairo", Currency: "EGP",
    }).onConflictDoNothing({ target: Tenants.Slug }).returning()
    if (!Tenant) throw new AppError("SLUG_TAKEN", 409, { Suggestions: SuggestSlugs(Slug) })
    await Tx.insert(Memberships).values({ TenantId: Tenant.Id, UserId: User.Id, Role: "owner", Status: "active" })
    await SeedTenantDefaults(Tx, Tenant.Id)
    await Tx.insert(Outbox).values({ TenantId: Tenant.Id, AggregateId: Tenant.Id, Topic: "TenantCreated", Payload: { TenantId: Tenant.Id } })
    return { Status: "Created" as const, TenantId: Tenant.Id, UserId: User.Id }
  })
}

export async function CompleteStep(Tx: TTx, Step: TOnboardingStep, Raw: unknown) {
  const Data = StepSchemas[Step].parse(Raw)
  await Tx.insert(OnboardingSteps).values({ TenantId: CurrentTenantId(), Step, Data, CompletedAt: new Date() })
    .onConflictDoUpdate({ target: [OnboardingSteps.TenantId, OnboardingSteps.Step], set: { Data, CompletedAt: new Date() } })
}
```

`PlatformTenantId` is the nil UUID, reserved for outbox rows that belong to no tenant yet. The `TenantCreated` outbox row starts sample data, provisioning and the welcome email after commit. An email that already has an account is never attached to a new tenant by an anonymous request: the response is the same "check your email" as a new signup, and the real owner gets a sign-in link, so signup neither hijacks nor reveals accounts. Each step's `Data` is parsed by that step's Zod schema (bounded strings and arrays, body ≤ 64 KB).

## Verify

- [ ] `[M]` Forcing an error in `SeedTenantDefaults` leaves no tenant, membership or user created by that signup.
- [ ] `[S]` 10 parallel signups with the same slug: one tenant, nine `409`.
- [ ] `[S]` Abandon at step 3, log in again: wizard resumes at step 3.
- [ ] `[S]` "Remove sample data" leaves every user-created row.
- [ ] `[A]` A failed external provisioning step retries and the tenant remains usable meanwhile.

## Pitfalls

- **Creating the tenant, then seeding in separate requests** → half-made tenants with no roles → one transaction.
- **Provisioning DNS or buckets inside the signup transaction** → slow signups and orphan resources on rollback → jobs after commit.
- **Sample data indistinguishable from real data** → users delete their own work or keep fake rows → `IsSample`.

## Related

`backend/data/seeding.md` · `backend/data/multi-tenancy.md` · `domains/saas/trials.md` · `domains/saas/white-label.md` · `backend/auth/invitations.md` · `backend/reliability/rate-limit.md`
