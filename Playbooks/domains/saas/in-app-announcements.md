# In-app product messages (what's new, launches, upgrade prompts)

- **Situation:** "show a What's New panel after each release", announcing a new feature only to tenants on plans that have it, "upgrade to Pro" prompts, a product tour for a new screen, "the reseller's clients saw our brand in a popup", users annoyed by popups every time they log in.
- **Skip when:** banners and maintenance notices, tenant admins announcing to their staff, must-acknowledge notices and their email copies: `backend/workflows/announcements-broadcasts.md` owns them. One-to-one notifications about a record: `domains/messaging/notifications.md`. Quota warnings: `backend/reliability/quotas-soft-limits.md`.
- **Decision:** product messages are platform-authored rows (`ProductMessages`) with a kind (`whats_new`, `launch`, `upsell`, `tour`), a brand scope and a closed targeting object evaluated on the server against the viewer's plan, entitlements, permissions, tenant age and locale, never against tenant business data; upsell goes only to live tenants' users with `Billing.Manage` and only for features the tenant lacks after add-ons, platform-branded messages never reach tenants that hide our brand, and a per-user cap allows at most one modal a day, with dismissals stored as receipts. Kinds, caps and codes are defaults when the project has none; the owner's rules win. Server-side targeting, sanitised content and the tenant brand rule stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A What's New list per release with an unread dot |
| Standard | Targeted launches and upsell prompts, frequency cap, Arabic and English texts, white-label suppression |
| Advanced | Product tours per feature version, experiment variants, conversion measurement per message |

## Rules

### Minimum — always, never cut

- Only platform staff with `ProductMessages.Publish` create them (`domains/saas/admin-console.md`); tenant users have no write route (`403`).
- Content is Markdown rendered without raw HTML, links limited to `https:` and in-app paths (`security/xss-user-content.md`); title up to 120 characters, body up to 5,000, per language.
- `StartsAt` and `EndsAt` are instants; the active query compares with `now()`, so nothing depends on a job to hide a message.
- What's New unread state is one `LastSeenWhatsNewAt` per user; a user with none starts at "30 days ago", so long-time users do not see 100 unread items.

### Standard — adds

- Targeting is a closed, validated object: `Plans`, `RequiresFeature`, `LacksFeature`, `Permission`, `MinTenantAgeDays`, `Locales`; plan keys and features are checked against the catalog at save (`400 VALIDATION_FAILED`); there is no free-form query and no targeting by tenant records.
- `RequiresFeature` and `LacksFeature` read `Entitlements(TenantId)` (plan, add-ons, overrides; `domains/saas/suite-entitlements-add-ons.md`), so nobody is told to buy what they already have.
- Upsell: only `Kind = 'live'` tenants, only viewers with `Billing.Manage`; other members never see prices or upgrade buttons.
- `BrandScope = platform` messages are hidden for tenants whose branding hides the platform (`domains/saas/white-label.md`); a reseller may switch off product messages for its whole subtree (`domains/saas/reseller-partner-hierarchies.md`).
- Frequency cap: at most one modal (launch, upsell, tour start) per user per 24 hours, highest `Priority` first; What's New items never pop up, they sit in the panel.
- Receipts `ProductMessageReceipts(TenantId, UserId, MessageId, SeenAt, DismissedAt)` with primary key `(TenantId, UserId, MessageId)`; dismissing on one device dismisses on all of that user's devices in that tenant (an upsell dismissed in one tenant still shows in another where it applies).
- The active list (at most 50 published) is cached in process for 60 s; per request one indexed receipts query for the eligible ids only.

### Advanced — adds

- Tours keyed `TourKey@Version`; a new screen version restarts the tour only for users who completed the old one if the owner chooses.
- Variants per message with a stable hash of `UserId`; clicks and upgrades attributed to the message within 7 days (`backend/reporting/event-tracking.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Reseller client whose branding hides our name opens the app | Platform-branded launch message not returned; neutral What's New items only, or none if the reseller switched them off |
| Member without `Billing.Manage` on a Basic plan | "Upgrade to Pro" never shown to them |
| Tenant bought the Reports add-on; upsell targets `LacksFeature: Feature.Reports` | Entitlements include the add-on: not shown |
| Two modals eligible today | Higher `Priority` shown; the other is eligible tomorrow |
| Launch scheduled for Thursday 09:00 Cairo | Stored as the UTC instant with the current Cairo offset (DST-aware); appears at 09:00 local |
| Body with `<img onerror=…>` or `javascript:` link | Raw HTML not rendered; link dropped |
| Tenant admin calls `POST /product-messages` | `403`; product messages are platform-only |
| Sandbox tenant | No upsell; What's New and tours allowed |
| Targeting references a deleted plan key | `400 VALIDATION_FAILED` at save; published messages with it are re-validated on plan retirement |
| Data at 100×: 200k users open the app at 09:00 | Active list from the 60 s cache; one receipts query on the primary key for at most 50 ids; one count on the index `(UserId, SeenAt)` for the cap |
| Twice / parallel: "Dismiss" clicked on two devices | Upsert on `(TenantId, UserId, MessageId)`: one receipt |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const ProductMessages = pgTable("ProductMessages", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  Kind: text("Kind").notNull(),
  BrandScope: text("BrandScope").notNull(),
  Targeting: jsonb("Targeting").$type<TTargeting>().notNull(),
  Priority: integer("Priority").notNull().default(0),
  StartsAt: timestamp("StartsAt", { withTimezone: true }).notNull(),
  EndsAt: timestamp("EndsAt", { withTimezone: true }).notNull(),
  Status: text("Status").notNull(),
})

export const ProductMessageReceipts = pgTable("ProductMessageReceipts", {
  UserId: uuid("UserId").notNull(),
  MessageId: uuid("MessageId").notNull(),
  TenantId: uuid("TenantId").notNull(),
  SeenAt: timestamp("SeenAt", { withTimezone: true }).notNull().defaultNow(),
  DismissedAt: timestamp("DismissedAt", { withTimezone: true }),
}, (T) => [primaryKey({ columns: [T.TenantId, T.UserId, T.MessageId] }), index("ReceiptsUserSeen").on(T.UserId, T.SeenAt)])

const Matches = (T: TTargeting, C: TMsgCtx) =>
  (!T.Plans || T.Plans.includes(C.PlanKey)) && (!T.RequiresFeature || C.Features.has(T.RequiresFeature)) &&
  (!T.LacksFeature || !C.Features.has(T.LacksFeature)) && (!T.Permission || C.Permissions.has(T.Permission)) &&
  (!T.MinTenantAgeDays || C.TenantAgeDays >= T.MinTenantAgeDays) && (!T.Locales || T.Locales.includes(C.Locale))

export async function MessagesFor(C: TMsgCtx) {
  const Active = await Cache.GetOrLoad("ProductMessages:active", 60, () =>
    db.select().from(ProductMessages).where(and(eq(ProductMessages.Status, "Published"),
      sql`${ProductMessages.StartsAt} <= now()`, sql`${ProductMessages.EndsAt} > now()`)).orderBy(desc(ProductMessages.Priority)).limit(50))
  const Now = Date.now()
  const Eligible = Active.filter((M) => M.EndsAt.getTime() > Now && Matches(M.Targeting, C)
    && !(M.BrandScope === "platform" && C.HidesPlatformBrand)
    && !(M.Kind === "upsell" && (C.TenantKind !== "live" || !C.Permissions.has("Billing.Manage"))))
  if (Eligible.length === 0) return { Modal: null, WhatsNew: [] }
  const Receipts = await db.select().from(ProductMessageReceipts)
    .where(and(eq(ProductMessageReceipts.TenantId, C.TenantId), eq(ProductMessageReceipts.UserId, C.UserId), inArray(ProductMessageReceipts.MessageId, Eligible.map((M) => M.Id))))
  const Seen = new Map(Receipts.map((R) => [R.MessageId, R]))
  const [Recent] = await db.select({ N: sql<number>`count(*)::int` }).from(ProductMessageReceipts)
    .where(and(eq(ProductMessageReceipts.UserId, C.UserId), gte(ProductMessageReceipts.SeenAt, new Date(Now - 86_400_000))))
  const Open = Eligible.filter((M) => !Seen.get(M.Id)?.DismissedAt).sort((A, B) => B.Priority - A.Priority)
  const Modal = (Recent?.N ?? 0) === 0 ? Open.find((M) => M.Kind !== "whats_new" && !Seen.has(M.Id)) : undefined
  return { Modal: Modal ?? null, WhatsNew: Open.filter((M) => M.Kind === "whats_new") }
}
```

`TMsgCtx` is built from the session and cached entitlements, never from the request. The cap counts any product message seen in the last 24 hours, in any tenant of that user; receipts are written when the client reports the modal as shown. `Cache` is an in-process LRU, so `Date` values survive; a shared cache must revive them.

## Verify

- [ ] `[M]` A tenant user cannot create or edit product messages.
- [ ] `[S]` A white-labelled tenant never receives a `BrandScope = platform` message.
- [ ] `[S]` A member without `Billing.Manage` never receives an upsell; a tenant with the add-on never receives its upsell.
- [ ] `[S]` A user gets at most one modal in 24 hours across devices.
- [ ] `[A]` A tour restarts after a new `TourKey` version only for the users the owner chose.

## Pitfalls

- **Targeting evaluated in the browser** → hidden upsell and launch plans leak in the bundle → server-side filter.
- **Upsell from plan alone** → customers told to buy an add-on they already pay for → full entitlements.
- **Our logo in a reseller's app** → the reseller's client discovers the platform → brand scope.
- **No frequency cap** → a modal on every login and users stop reading anything → one modal a day.

## Related

`backend/workflows/announcements-broadcasts.md` · `domains/saas/feature-flags.md` · `domains/saas/plans-limits.md` · `domains/saas/white-label.md` · `domains/saas/suite-entitlements-add-ons.md` · `backend/reporting/event-tracking.md`
