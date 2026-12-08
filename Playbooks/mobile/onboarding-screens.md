# Onboarding screens in the mobile app

- **Situation:** first-run intro slides, "the welcome screens show every time", sign-up then "complete your profile", accept the new terms, choose a branch or city, ask for notifications and location at the right moment, a user opening the app from a link on first install, "users skip onboarding and the app breaks", guest browsing before sign-up.
- **Skip when:** the web app's tours and checklists (`frontend/onboarding-tours.md`); tenant setup on the server (`domains/saas/tenant-onboarding.md`). The router gate itself (`SeenOnboarding`) is in `mobile/navigation.md`.
- **Decision:** two separate things: intro slides are per install (at most 3, skippable, a local `SeenOnboarding` flag, never blocking a deep link), and required setup steps are per user and decided by the server (`GET /me/onboarding` returns `PendingSteps` derived from real data: terms version accepted, phone verified, branch chosen); the API itself refuses business endpoints with `403 ONBOARDING_REQUIRED` until the required steps are done, so a modified app that skips the screens gains nothing. Permissions are asked when the feature needs them, never as a wall of prompts on first launch. Step names, slide count and copy are defaults when the project has none; server-side enforcement of required steps is absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Intro once per install, skip button, permissions in context, required steps enforced by the API |
| Standard | Production consumer app: server-derived pending steps, terms versions, guest browse, pending deep link kept through onboarding |
| Advanced | Growth-driven apps: experiments on intro, deferred install links and referral codes, per-tenant onboarding content |

## Rules

### Minimum — always, never cut

- Intro slides: at most 3, a visible "skip" ("تخطي") on every slide, shown once per install (`SeenOnboarding` stored locally); reinstall shows them again, sign-out does not.
- Required steps (accept terms, verify phone, choose branch) are computed by the server from data, and every business endpoint behind them returns `403 ONBOARDING_REQUIRED` with `Details.Steps` until they are done; the app routes to the first pending step on that code.
- A local "onboarded" flag never unlocks anything on the server; it only decides which screen to draw first.
- Each step's endpoint validates its input like any other (`400 VALIDATION_FAILED`), takes user and tenant from the session, and is idempotent: completing a step twice changes nothing.
- Permissions (notifications, location, camera, contacts) are requested at the moment of use with a one-line reason screen first; a refusal leaves the app usable and the feature explains how to enable it later.
- Never collect what the next step does not need: sign-up asks for phone (or email) and name; national id, address and birth date only when a feature requires them (`security/personal-data.md`).

### Standard — adds

- Terms acceptance is a row `TermsAcceptances (TenantId, UserId, Version, AcceptedAt, AppBuild)` with key `(TenantId, UserId, Version)`; a new terms version (a dated `SystemSettings` value set with the owner's lawyer) puts `AcceptTerms` back in the pending steps for everyone at the next request.
- `PendingSteps` is part of the bootstrap response (`/me`), so the app needs no extra request on start; the step order is fixed by the server.
- Guest browse when the owner wants it: catalogue screens work signed out; sign-up is asked at the first action that needs an account (add to cart, book), and the user returns to that action afterwards.
- A deep link opened on first launch is kept (`mobile/push-deep-links.md` pending link) through intro, sign-in and required steps, then opened.
- Partially completed steps survive app kill: each step is saved on the server when submitted, and the app resumes at the first pending one.
- Every slide and step meets `mobile/accessibility-mobile.md` and `mobile/rtl-localisation-mobile.md` (swipe direction follows RTL; progress dots run right to left in Arabic).

### Advanced — adds

- Deferred links and referral codes on install (Play Install Referrer, a link service's SDK) are validated by the server like any code: format, expiry, tenant, single use where it matters (`domains/growth/referrals-affiliates.md`).
- Intro variants run as experiments with a server-assigned variant and the funnel measured from server step completion, not from slide swipes (`backend/reporting/funnels.md`).
- Per-tenant onboarding content (white-label logos and copy) comes from the tenant config with a bundled fallback.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User kills the app on slide 2 | Next launch shows the intro again from slide 1 (it is short); after "skip" or the last slide it never shows again on this install |
| Modified app sets `SeenOnboarding` and calls `POST /orders` without accepting terms | `403 ONBOARDING_REQUIRED` with `Details.Steps: ["AcceptTerms"]`; nothing created |
| New terms version published while the user is mid-checkout | Next business request returns `403 ONBOARDING_REQUIRED`; the app shows the terms, then retries the checkout with the same idempotency key |
| Accept terms posted with an old version number | `409 TERMS_VERSION_OUTDATED`; the app reloads the current terms text |
| First install opened from a WhatsApp link to a product | Intro skipped or shown, then the product opens; the link is not lost at sign-up |
| User denies notification permission at the first booking | Booking completes; a banner later offers settings; no repeated system prompts |
| Attacker posts another user's id or tenant in the step body | Ignored: user and tenant come from the session; the body has no such fields (`security/mass-assignment.md`) |
| Old rows: users created before terms acceptance was stored | No acceptance row → `AcceptTerms` pending at their next request; they accept once and continue |
| Data at 100×: 100,000 sign-ups on a campaign day | `PendingSteps` is one primary-key lookup on `(TenantId, UserId, Version)` plus fields already loaded with the user, folded into `/me`; the terms version setting is cached in memory; intro slides are bundled images, no server cost |
| Twice / parallel: "accept" tapped twice, or sent from two devices | Primary key on `(TenantId, UserId, Version)` with `ON CONFLICT DO NOTHING`; one row; both requests return the same pending steps |

## Example — Standard, Bun + Hono + Drizzle (server-derived steps)

```ts
type TStep = "AcceptTerms" | "VerifyPhone" | "SelectBranch"

export async function PendingSteps(User: TUser): Promise<TStep[]> {
  const Version = await GetSetting("Legal.TermsVersion")
  const [Accepted] = await db.select({ One: sql<number>`1` }).from(TermsAcceptances)
    .where(and(eq(TermsAcceptances.UserId, User.Id), eq(TermsAcceptances.TenantId, User.TenantId), eq(TermsAcceptances.Version, Version))).limit(1)
  const Steps: TStep[] = []
  if (!Accepted) Steps.push("AcceptTerms")
  if (!User.PhoneVerifiedAt) Steps.push("VerifyPhone")
  if (!User.BranchId) Steps.push("SelectBranch")
  return Steps
}

export const RequireOnboarded: MiddlewareHandler<TEnv> = async (c, next) => {
  const Steps = await PendingSteps(c.get("User"))
  if (Steps.length) return c.json(ErrorBody("ONBOARDING_REQUIRED", { Steps }), 403)
  await next()
}

export const OnboardingRoutes = new Hono<TEnv>()
  .get("/me/onboarding", RequireAuth, async (c) => c.json({ Data: { Steps: await PendingSteps(c.get("User")) } }))
  .post("/me/terms-acceptances", RequireAuth, zValidator("json", z.object({ Version: z.number().int().min(1).max(100_000) })), async (c) => {
    const User = c.get("User")
    const { Version } = c.req.valid("json")
    if (Version !== (await GetSetting("Legal.TermsVersion"))) return c.json(ErrorBody("TERMS_VERSION_OUTDATED"), 409)
    const Build = c.req.header("X-App-Build")
    await db.insert(TermsAcceptances)
      .values({ UserId: User.Id, TenantId: User.TenantId, Version, AppBuild: Build && /^\d{1,9}$/.test(Build) ? Build : null })
      .onConflictDoNothing()
    return c.json({ Data: { Steps: await PendingSteps(User) } })
  })
```

Typechecked with `hono` 4, `@hono/zod-validator`, `drizzle-orm` 0.45 and `zod` 4; `db`, `GetSetting`, `RequireAuth`, `ErrorBody`, `TUser`, `TEnv` and the `TermsAcceptances` table (primary key `(TenantId, UserId, Version)`) are the project's own. `RequireOnboarded` is mounted after `RequireAuth` on every business route group, not on `/me`, the step routes, sign-out or account deletion. `RequireAuth` loads `PhoneVerifiedAt` and `BranchId` with the user, so the middleware adds one primary-key lookup. On the app, the API client maps `403 ONBOARDING_REQUIRED` to a navigation to the first step in `Details.Steps`.

Other stacks: Flutter with `go_router` `redirect` reading the same `PendingSteps`; Laravel middleware with the same codes.

## Verify

- [ ] `[M]` With `SeenOnboarding` forced true and terms not accepted, a business endpoint returns `403 ONBOARDING_REQUIRED`.
- [ ] `[M]` Fresh install: the first launch asks for no permission before the user reaches a feature that needs it.
- [ ] `[S]` Raising `Legal.TermsVersion` makes existing users accept again on their next request, once.
- [ ] `[S]` A link opened on first install lands on its target after sign-up.
- [ ] `[A]` A referral code from the install referrer is validated on the server and applied once.

## Pitfalls

- **Onboarding completion stored only on the device** → skipped by a patched app or lost on reinstall → server-derived steps.
- **All permission prompts on the first screen** → most users tap "deny" and never see the prompt again → ask at the moment of use.
- **Intro slides that block a deep link** → campaign traffic lands on slide 1 and leaves → keep the pending link.
- **Long sign-up forms** → drop-off and personal data nobody uses → ask for the minimum, collect more when needed.

## Related

`mobile/navigation.md` · `mobile/push-deep-links.md` · `frontend/onboarding-tours.md` · `domains/saas/tenant-onboarding.md` · `security/personal-data.md` · `security/mass-assignment.md` · `mobile/accessibility-mobile.md`
