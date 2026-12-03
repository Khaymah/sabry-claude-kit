# Digests and batching

- **Situation:** "send one daily email with everything instead of 40 emails", a daily or weekly summary of new comments, leads or tasks, "Ahmed and 4 others liked your post", a push storm when a busy record changes, "the digest came empty", "the digest arrived at 7 a.m. after the clock change", items missing from the digest or appearing in two digests.
- **Skip when:** each event must reach the user at once (OTP, security, payment, a driver arriving), or the volume is a few messages a day. Fan-out, channel delivery and dedupe: `domains/messaging/notifications.md`; the frequency setting itself (`Instant`, `DailyDigest`, `Off`): `backend/workflows/notification-preferences.md`.
- **Decision:** for a user whose category is set to a digest, the business transaction writes a `DigestItems` row (unique per event) instead of a notification and enqueues one `BuildDigest` job per `(User, Category, Window)` through the `Outbox` with a `DedupeKey` and a start time at the window's send instant in the user's zone; the job inserts one `Notifications` row keyed `Digest:<TenantId>:<Category>:<WindowKey>`, claims every unclaimed item created before the send instant in the same transaction, drops items whose source is gone, and skips the send when nothing is left. Window length, send hour and caps are defaults when the project has none; the owner's settings win. Claim-once, the tenant filter and urgent categories never being digested are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One daily email digest for one or two categories |
| Standard | Per-user frequency, user time zones, push coalescing, "and N more" |
| Advanced | Weekly digests, ranking of items, per-tenant digest hour, digest analytics |

## Rules

### Minimum — always, never cut

- Urgent and mandatory categories (OTP, security, billing notices, the catalog in `backend/workflows/notification-preferences.md`) are never digested, whatever the user chose.
- `DigestItems(TenantId, UserId, Category, EventKey, EntityType, EntityId, CreatedAt, DigestNotificationId)` with unique `(TenantId, UserId, Category, EventKey)`; the `EventKey` comes from the event (`Comment:<Id>:Created`), so a replayed event adds nothing.
- The item and its build job are written in the business transaction (`EnqueueMany` with `DedupeKey` `DigestBuild:<UserId>:<Category>:<WindowKey>`, `backend/reliability/background-jobs.md`); no in-memory buffer that a restart loses.
- The build is one transaction: insert the digest `Notifications` row with `ON CONFLICT DO NOTHING` (no row back → already built, return), then `UPDATE "DigestItems" SET "DigestNotificationId" = $id WHERE … AND "DigestNotificationId" IS NULL AND "CreatedAt" < $sendAt RETURNING`, then enqueue delivery. An item is therefore in exactly one digest.
- Zero live items → the digest row is `Skipped`; an empty digest is never sent.
- Every query and update carries `TenantId`; the digest key contains the `TenantId`, so a person who belongs to two tenants gets two digests, never one that mixes them.

### Standard — adds

- The window is the user's local day (zone from the user, else the tenant, else `Africa/Cairo`); the send instant is the local digest hour (default 09:00) converted in SQL from the local date plus the time `AT TIME ZONE`, so DST days still send at 09:00 local (`backend/data/time-zones.md`). An item created after today's send instant belongs to tomorrow's window.
- Items are re-checked at build: a deleted comment, a closed task or a record the user can no longer see is dropped (load the sources by id with the tenant and permission filter in one query).
- The digest shows at most 20 items, newest or most important first, plus "and N more" linking to the in-app list; the email stays under 100 KB so Gmail does not clip it.
- Digest emails carry one-click `List-Unsubscribe` for the category (`backend/workflows/notification-preferences.md`).
- Push coalescing for bursts: the first event of a kind on one entity schedules one push after a short delay (default 2 minutes) with `DedupeKey` `Coalesce:<UserId>:<EntityId>:<Bucket>`; the push counts events at send time ("Ahmed and 4 others") and uses the same `collapse_key` / `apns-collapse-id` (`domains/messaging/push.md`).
- A sweeper every hour enqueues a build for the next window for any item still unclaimed 2 hours after its window (an item that committed during the build), so no item is stranded.
- Preference changes apply at build: switched to `Instant` → pending items still go in this digest, new events go instant; switched to `Off` → pending items are claimed and the digest is `Skipped`.

### Advanced — adds

- Weekly digests use the local week start the owner chose (Saturday or Sunday in Egypt) with the same claim rule.
- Ranking by a stored score (mentions first, then assigned items, then the rest).
- Metrics: digests built, skipped empty, items per digest, open and click rates per category.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 35 comments for one user in a day, digest hour 09:00 Cairo | One email at 09:00 local next morning with 20 items and "and 15 more" |
| A comment is deleted before the digest builds | Dropped at build; if it was the only item, the digest is `Skipped` and nothing is sent |
| Event at 09:00:30 local, after today's send instant | Item goes to tomorrow's window; today's digest never includes it |
| Item commits while today's build transaction is running | Not claimed by it (`DigestNotificationId` still null); the hourly sweeper enqueues tomorrow's build, so it goes out once |
| Last Friday of April (Egypt DST starts) | Send instant computed from local date plus 09:00 in `Africa/Cairo`, so 09:00 local, never a fixed `+02:00` |
| User switches the category to `Instant` at noon | Morning items go in the next digest; new events notify instantly; no event in both, because only digest-mode events create items |
| Same user in tenants A and B | Two digests with keys `Digest:<A>:…` and `Digest:<B>:…`; each claims only its tenant's items |
| Item points to a record in another tenant (bad producer) | The build loads sources with the user's tenant filter, finds nothing, drops the item |
| Security alert while the user has every category on digest | Sent instantly; the category is mandatory and never digested |
| Data at 100×: 1M users, 20M items a day | Builds spread over users' send hours; each build is one indexed `UPDATE` on the partial index `(TenantId, UserId, Category, CreatedAt) WHERE "DigestNotificationId" IS NULL`; claimed items deleted after 30 days by a daily job in batches of 10,000 (the table is not partitioned: a unique key on a partitioned table must contain the partition column, and the event key cannot) |
| Twice / parallel: the build job runs twice, or two workers pick it | The `Notifications` unique index `(UserId, DedupeKey, Channel)` of `domains/messaging/notifications.md` (the key carries `TenantId`) lets one insert win; the other gets no row and returns |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const DigestItems = pgTable("DigestItems", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  TenantId: uuid("TenantId").notNull(),
  UserId: uuid("UserId").notNull(),
  Category: text("Category").notNull(),
  EventKey: text("EventKey").notNull(),
  EntityType: text("EntityType").notNull(),
  EntityId: uuid("EntityId").notNull(),
  CreatedAt: timestamp("CreatedAt", { withTimezone: true }).notNull().defaultNow(),
  DigestNotificationId: uuid("DigestNotificationId"),
}, (T) => [
  uniqueIndex("DigestItemsEvent").on(T.TenantId, T.UserId, T.Category, T.EventKey),
  index("DigestItemsOpen").on(T.TenantId, T.UserId, T.Category, T.CreatedAt).where(sql`"DigestNotificationId" IS NULL`),
])

export async function NextSendAt(Tx: TTx, Now: Date, Zone: string, LocalTime: string) {
  const [Row] = await Tx.execute<{ SendAt: string }>(sql`
    WITH L AS (SELECT (${Now.toISOString()}::timestamptz AT TIME ZONE ${Zone})::date AS D)
    SELECT CASE WHEN ((L.D + ${LocalTime}::time) AT TIME ZONE ${Zone}) > ${Now.toISOString()}::timestamptz
      THEN ((L.D + ${LocalTime}::time) AT TIME ZONE ${Zone})
      ELSE (((L.D + 1) + ${LocalTime}::time) AT TIME ZONE ${Zone}) END AS "SendAt" FROM L`)
  const SendAt = new Date(Row.SendAt)
  const WindowKey = new Intl.DateTimeFormat("en-CA", { timeZone: Zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(SendAt)
  return { SendAt, WindowKey }
}

export async function AddDigestItem(Tx: TTx, Item: TDigestItem, User: { Id: string; TimeZone: string; DigestAt: string }, Now: Date) {
  await Tx.insert(DigestItems).values({ ...Item, UserId: User.Id }).onConflictDoNothing()
  const W = await NextSendAt(Tx, Now, User.TimeZone, User.DigestAt)
  await EnqueueMany(Tx, Item.TenantId, [{
    Name: "BuildDigest",
    Data: { TenantId: Item.TenantId, UserId: User.Id, Category: Item.Category, WindowKey: W.WindowKey, SendAt: W.SendAt.toISOString() },
    DedupeKey: `DigestBuild:${User.Id}:${Item.Category}:${W.WindowKey}`,
    StartAfterSeconds: Math.max(0, Math.ceil((W.SendAt.getTime() - Now.getTime()) / 1000)),
  }])
}

export async function BuildDigest(D: { TenantId: string; UserId: string; Category: string; WindowKey: string; SendAt: string }) {
  await Db.transaction(async (Tx) => {
    const [Note] = await Tx.insert(Notifications).values({ TenantId: D.TenantId, UserId: D.UserId, Channel: "Email", Category: D.Category,
      DedupeKey: `Digest:${D.TenantId}:${D.Category}:${D.WindowKey}`, Payload: {} }).onConflictDoNothing().returning({ Id: Notifications.Id })
    if (!Note) return
    const Claimed = await Tx.update(DigestItems).set({ DigestNotificationId: Note.Id })
      .where(and(eq(DigestItems.TenantId, D.TenantId), eq(DigestItems.UserId, D.UserId), eq(DigestItems.Category, D.Category),
        isNull(DigestItems.DigestNotificationId), lt(DigestItems.CreatedAt, new Date(D.SendAt))))
      .returning({ EntityType: DigestItems.EntityType, EntityId: DigestItems.EntityId, CreatedAt: DigestItems.CreatedAt })
    const Live = (await StillVisible(Tx, D.TenantId, D.UserId, Claimed)).sort((A, B) => B.CreatedAt.getTime() - A.CreatedAt.getTime())
    const Frequency = await DigestFrequency(Tx, D.TenantId, D.UserId, D.Category)
    const InThisTenant = and(eq(Notifications.TenantId, D.TenantId), eq(Notifications.Id, Note.Id))
    if (Live.length === 0 || Frequency === "Off") {
      await Tx.update(Notifications).set({ Status: "Skipped" }).where(InThisTenant)
      return
    }
    await Tx.update(Notifications).set({ Payload: { Total: Live.length, Items: Live.slice(0, 20) } }).where(InThisTenant)
    await EnqueueMany(Tx, D.TenantId, [{ Name: "DeliverNotification", Data: { NotificationId: Note.Id }, DedupeKey: `Deliver:${Note.Id}` }])
  })
}
```

`StillVisible` loads the sources by `EntityType` and `inArray` of ids with the tenant and the user's permission filter, one query per type. The local date plus the time is converted `AT TIME ZONE` in SQL; adding `interval '1 day'` to a `timestamptz` would add 24 hours in the session zone and drift by an hour on DST days. `NextSendAt`'s SQL was run on PostgreSQL 16 with the session zone `America/New_York`: 08:00Z on 2026-04-23 gives 06:00Z on the 24th (09:00 Cairo after DST starts), 06:59Z gives 07:00Z the same day, 07:30Z on 2026-10-29 gives 07:00Z on the 30th (DST over). The Outbox `DedupeKey` carries the `WindowKey`, so it is unique per window and never blocks the next day's build.

## Verify

- [ ] `[M]` Replaying the same event 3 times creates one `DigestItems` row.
- [ ] `[M]` Running `BuildDigest` twice sends one email; a window whose items were all deleted sends nothing.
- [ ] `[S]` With `TZ=America/New_York` on the test runner, a Cairo user's digest is scheduled for 09:00 Cairo on the DST change day.
- [ ] `[S]` An item inserted during a running build appears in the next digest and in no other.
- [ ] `[S]` Five likes in one minute produce one push saying "and 4 others".
- [ ] `[A]` Weekly digest starts on the owner's chosen weekday.

## Pitfalls

- **Buffering events in memory or Redis without a row** → a restart loses a day of items → `DigestItems` in the business transaction.
- **Selecting items, sending, then marking them** → a crash between sends twice or loses items → claim with one `UPDATE … RETURNING` in the build transaction.
- **Digest key without the tenant** → a user in two tenants gets one mixed digest, or the second is swallowed → `Digest:<TenantId>:…`.
- **`now() + interval '1 day'` for "tomorrow 09:00"** → one hour off twice a year → local date plus time `AT TIME ZONE`.

## Related

`domains/messaging/notifications.md` · `backend/workflows/notification-preferences.md` · `domains/messaging/push.md` · `domains/messaging/email.md` · `backend/reliability/background-jobs.md` · `backend/data/time-zones.md`
