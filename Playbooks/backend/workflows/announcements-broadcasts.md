# In-app announcements and broadcasts

- **Situation:** "show a banner to all users: maintenance Friday 02:00–04:00", a tenant admin announcing a new policy to their staff, announcements for one role, branch or plan, "must read and accept" notices, dismiss so it does not come back, an announcement also sent by email or push, "the banner is still showing after the maintenance ended", a banner with a script in it.
- **Skip when:** a one-to-one notification about a record (`domains/messaging/notifications.md`), a marketing campaign to customers with consent and unsubscribe (`domains/crm/email-campaigns.md`), or release notes on a static page.
- **Decision:** an announcement is a row with an owner scope (`TenantId` null for platform-wide, set for one tenant), an audience filter, a `StartsAt`/`EndsAt` window and immutable published content per revision; clients pull the active list on load (cached briefly per tenant), each user's dismissals and acknowledgements are `AnnouncementReceipts` rows tied to the revision, and any email or push copy is a separate fan-out through the outbox with a dedupe key per user. Names, caps and codes are defaults when the project has none, and the owner's or project's existing ones win; who may publish to which scope, sanitised content and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Platform banner with a window and dismiss |
| Standard | Tenant announcements, audiences by role or branch, severity, Arabic and English text, must-acknowledge notices |
| Advanced | Email and push copies, read reports per audience, scheduled series, per-plan targeting from the billing system |

## Rules

### Minimum — always, never cut

- Platform announcements need the platform-admin role; tenant admins create only with their own `TenantId` taken from the session, never from the body.
- Body is Markdown rendered to HTML with raw HTML disabled and links limited to `https:` and in-app paths (`security/xss-user-content.md`); title 1–120 characters, body up to 5,000.
- The window is stored as instants; times entered as Cairo local ("Friday 02:00") are converted at input (`backend/data/time-zones.md`); `StartsAt < EndsAt`, at most 90 days.
- The active query is `Status = 'Published' AND StartsAt <= now() AND EndsAt > now()`; nothing depends on a job to "turn off" a banner.

### Standard — adds

- `Announcements(Id, TenantId, Audience jsonb, Severity smallint, RequiresAck, StartsAt, EndsAt, Status, RevisionNo, AckRevisionNo, CreatedBy)` and `AnnouncementTexts(AnnouncementId, RevisionNo, Language, Title, Body)`; the client shows the viewer's language and falls back to the tenant default.
- `Audience` is validated on save against the tenant's real roles and branches (`{ Roles?: [], BranchIds?: [] }`, ids loaded with the tenant filter); evaluated at read for in-app display, so a user who joins mid-window sees it.
- Edits after publish create revision N+1; a typo fix keeps acknowledgements (`Material = false`), a material change asks everyone with `RequiresAck` to acknowledge again.
- Receipts: `AnnouncementReceipts(TenantId, UserId, AnnouncementId, RevisionNo, DismissedAt, AckedAt)`, upserted; a `RequiresAck` notice cannot be dismissed, only acknowledged, and the ack stores time and revision for disputes.
- At most 20 published announcements active per tenant (plus platform ones), so the active set is small enough to filter by audience in memory per request.
- The active list per tenant is cached 60 s (`backend/reliability/caching.md`); a publish or end-now invalidates it and sends a realtime hint (`backend/api/realtime-sse.md`).
- "End now" sets `EndsAt = now()` with a guarded update; deleting a published announcement is not allowed (receipts refer to it).

### Advanced — adds

- Email or push copy: on publish, a job snapshots the audience at that moment and enqueues per-user deliveries in batches of 1,000 with `DedupeKey = Announcement:<Id>:<Rev>:<UserId>:<Channel>`, respecting notification preferences (`backend/workflows/notification-preferences.md`).
- Read and acknowledgement reports per role or branch, from receipts.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Maintenance banner for Friday 02:00–04:00 Cairo, user opens the app at 04:05 | Not returned: the query compares `EndsAt` with `now()` |
| Tenant admin sends `TenantId` of another tenant, or tries a platform announcement | Body `TenantId` ignored (session wins); platform scope → `403 FORBIDDEN` |
| Audience lists a role id from another tenant | `400 VALIDATION_FAILED`; nothing saved |
| Body contains `<script>` or `[x](javascript:alert(1))` | Raw HTML not rendered; the link is dropped; stored text unchanged |
| Must-acknowledge policy fixed for a typo after 300 acknowledgements | Revision 2, `Material = false`: the 300 stay acknowledged |
| Same policy changed materially | Revision 2, `Material = true`: everyone sees it again until they acknowledge revision 2 |
| New employee added after publish, within the window | Sees it on next load: in-app audience is evaluated at read |
| User dismisses on phone and on laptop | One receipt row (upsert on `(TenantId, UserId, AnnouncementId)`); dismissed everywhere |
| Data at 100×: 200k users open the app at 09:00 | Active set from the 60 s cache per tenant; one indexed receipts query per user (`("TenantId", "UserId", "AnnouncementId")`); email copies go out by jobs, never in the publish request |
| Twice / parallel: Publish clicked twice | Guarded `Draft → Published` matches once; the email fan-out is deduped per user and channel, so nobody gets two emails |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ActiveAnnouncementsFor(Ctx: TCtx) {
  const Active = await Cached(`v1:t:${Ctx.TenantId}:announcements`, 60_000, 60_000, () =>
    Db.select().from(Announcements).where(and(
      or(eq(Announcements.TenantId, Ctx.TenantId), isNull(Announcements.TenantId)),
      eq(Announcements.Status, "Published"), lte(Announcements.StartsAt, sql`now()`), gt(Announcements.EndsAt, sql`now()`)))
      .orderBy(desc(Announcements.Severity), desc(Announcements.StartsAt)).limit(50))
  const Now = Date.now()
  const Mine = Active.filter((A) => new Date(A.EndsAt).getTime() > Now && InAudience(A.Audience, Ctx))
  if (Mine.length === 0) return []
  const Receipts = await Db.select().from(AnnouncementReceipts).where(and(
    eq(AnnouncementReceipts.TenantId, Ctx.TenantId), eq(AnnouncementReceipts.UserId, Ctx.UserId),
    inArray(AnnouncementReceipts.AnnouncementId, Mine.map((A) => A.Id))))
  const ById = new Map(Receipts.map((R) => [R.AnnouncementId, R]))
  return Mine.filter((A) => {
    const R = ById.get(A.Id)
    if (A.RequiresAck) return !(R?.AckedAt && R.RevisionNo >= A.AckRevisionNo)
    return !R?.DismissedAt
  })
}

export const Acknowledge = (Ctx: TCtx, A: { Id: string; RevisionNo: number }) =>
  Db.insert(AnnouncementReceipts)
    .values({ TenantId: Ctx.TenantId, UserId: Ctx.UserId, AnnouncementId: A.Id, RevisionNo: A.RevisionNo, AckedAt: sql`now()` })
    .onConflictDoUpdate({ target: [AnnouncementReceipts.TenantId, AnnouncementReceipts.UserId, AnnouncementReceipts.AnnouncementId], set: { RevisionNo: A.RevisionNo, AckedAt: sql`now()` } })
```

`AckRevisionNo` is the last revision marked `Material`, so a typo fix does not reset acknowledgements. Receipts for platform announcements are stored under the viewer's tenant. `Acknowledge` is called after loading the announcement through `ActiveAnnouncementsFor`, so an id outside the viewer's tenant, audience or window is `404 ANNOUNCEMENT_NOT_FOUND`. The in-memory `EndsAt` check stops a cached banner from outliving its window; a start can show about a minute late (fresh plus stale time), and a tenant publish invalidates its key. `Cached` is the helper of `quality/performance/cache-stampede.md` (fresh 60 s, stale 60 s; rows come back JSON-decoded, hence `new Date(A.EndsAt)`); the key needs no permission part because audience filtering happens after it. A platform-wide publish cannot invalidate every tenant's key at once and shows within the cache time.

Other stacks: the same tables; a hosted in-app messaging tool only if it supports tenant scoping and acknowledgement records.

## Verify

- [ ] `[M]` A tenant admin cannot create a platform announcement or one for another tenant.
- [ ] `[M]` A banner disappears within a minute of `EndsAt` with no job running.
- [ ] `[M]` Script tags and `javascript:` links in the body do not execute.
- [ ] `[S]` A material revision asks for acknowledgement again; a typo revision does not.
- [ ] `[S]` Publishing twice sends one email per user.
- [ ] `[A]` The acknowledgement report counts per role match the receipts.

## Pitfalls

- **A job that flips banners on and off** → late jobs leave banners up or missing → window compared at read.
- **Raw HTML in announcements** → stored XSS across the whole tenant or platform → Markdown without HTML.
- **Email blast inside the publish request** → timeouts and duplicates on retry → outbox fan-out with dedupe.
- **Acknowledgement without revision** → users "accepted" text they never saw → receipt stores the revision.

## Related

`domains/messaging/notifications.md` · `backend/workflows/notification-preferences.md` · `security/xss-user-content.md` · `backend/api/realtime-sse.md` · `domains/saas/admin-console.md`
