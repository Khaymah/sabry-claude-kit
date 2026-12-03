# Notification preferences

- **Situation:** the "notification settings" screen, a matrix of types by channel (in-app, push, email, SMS, WhatsApp), mandatory messages users cannot turn off, unsubscribe link in emails, quiet hours that urgent alerts ignore, tenant admins setting defaults, "قفلت الاشعارات وبرضه بتوصل".
- **Skip when:** there is one channel and no settings. Fan-out, delivery, dedupe and quiet-hour deferral at send time live in `domains/messaging/notifications.md`; this file covers how preferences are stored, resolved and changed.
- **Decision:** store only overrides (`NotificationPreferences(TenantId, UserId, Category, Channel, Enabled)`, unique on all but `Enabled`) and resolve each send in a fixed order: mandatory category → user override → tenant default → system default from the category catalog in code; quiet hours are a per-user local window that only non-urgent categories respect. Names and defaults are for projects with none; the owner's list of mandatory categories and existing settings win. Tenant filter, session-derived `UserId` and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few categories, on/off per category and channel |
| Standard | Tenant defaults, email one-click unsubscribe, quiet hours, marketing consent |
| Advanced | Digest frequency per category, per-record mute, preference history for compliance |

## Rules

### Minimum — always, never cut

- Categories are a catalog in code: `{ Key, Mandatory, Required: TChannel[], Urgent, Marketing, Defaults: { InApp, Push, Email, Sms } }`. A preference for an unknown category or channel → `400`.
- Mandatory categories (security alerts, password and OTP, legal and billing notices: the owner confirms the list) ignore user settings for the channels the catalog marks required; the API rejects turning them off with `400 PREFERENCE_LOCKED`, and the screen shows them disabled.
- Only overrides are stored; a missing row means the default. A new category added later therefore gets its default for every user with no migration.
- The `UserId` comes from the session; a settings call never takes a user id from the body (admins use a separate audited endpoint).
- Resolution happens at send time (`domains/messaging/notifications.md`), never cached on the event.

### Standard — adds

- Tenant defaults `TenantNotificationDefaults(TenantId, Category, Channel, Enabled)` sit between the user override and the catalog; a tenant admin can change defaults but never override a user's explicit choice or enable marketing for a user who opted out.
- Marketing categories default off and need an explicit opt-in per channel with source and time (`MarketingConsents`); WhatsApp needs its own opt-in (`domains/messaging/whatsapp.md`).
- Every marketing or digest email carries `List-Unsubscribe` with a one-click `POST` URL (`List-Unsubscribe-Post: List-Unsubscribe=One-Click`) holding a signed token of `(UserId, Category, Channel)`; it works without sign-in, is idempotent and cannot unsubscribe mandatory categories.
- Quiet hours per user: `QuietStart`, `QuietEnd` as local `time` plus `TimeZone` (default the tenant's, `Africa/Cairo`); a window may cross midnight (22:00–08:00). Urgent categories (OTP, security, a driver arriving) ignore it.
- `PUT /me/notification-preferences` takes the whole matrix or a list of changes, applies them in one transaction as upserts, and returns the resolved matrix.
- Changes to marketing consent are kept as history (who, when, source) for disputes.

### Advanced — adds

- Frequency per category: `Instant`, `DailyDigest`, `Off`; digests built by a scheduled job per local day (`backend/workflows/scheduled-jobs.md`).
- Per-record mute (`NotificationMutes(UserId, EntityType, EntityId)`) checked with the category preference.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User turns off email for "Security alerts" | `400 PREFERENCE_LOCKED`; nothing stored; the alert still emails |
| New category "Order delayed" released after users saved settings | Users get the catalog or tenant default; no backfill needed |
| Tenant admin sets push on for "Promotions" | Applies only to users with no override and with a marketing opt-in; opted-out users stay off |
| One-click unsubscribe POST arrives twice (mail client prefetch and the user) | Idempotent upsert to `Enabled = false`; `200` both times |
| Unsubscribe token tampered with, or for a mandatory category | `400`; nothing changes |
| Quiet hours 22:00–08:00, OTP at 23:30 | Sent now: OTP is urgent |
| Quiet hours 22:00–08:00, promo push at 07:59 Cairo | Deferred to 08:00 Cairo; at 08:00 exactly it sends (end is exclusive) |
| Quiet start equals end (both 00:00) | Treated as no quiet hours; validation rejects it with a hint, or the UI disables the window |
| `PUT` body with `UserId` of someone else | Ignored or `400`; the session user is the only target |
| Data at 100×: 5M users × 20 categories × 5 channels | Overrides only (most users have none); resolution is one indexed query per batch of recipients, not per user |
| Twice / parallel: settings saved from two devices at once | Each change is an upsert on `(TenantId, UserId, Category, Channel)`; last write per cell wins, no duplicate rows, no lost cells from the other device |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function ResolveEnabled(Cat: TCategory, Channel: TChannel, User?: boolean, Tenant?: boolean, Consent?: boolean) {
  if (Cat.Mandatory && Cat.Required.includes(Channel)) return true
  if (Cat.Marketing && !Consent) return false
  return User ?? Tenant ?? Cat.Defaults[Channel]
}

export function InQuietHours(Now: Date, Start: string, End: string, Zone: string) {
  const Local = new Intl.DateTimeFormat("en-GB", { timeZone: Zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(Now)
  if (Start === End) return false
  return Start < End ? Local >= Start && Local < End : Local >= Start || Local < End
}

Me.put("/notification-preferences", async (c) => {
  const Ctx = c.get("Ctx")
  const { Changes } = PreferencesSchema.parse(await c.req.json())
  const Locked = Changes.filter((P) => !P.Enabled && Catalog[P.Category].Mandatory && Catalog[P.Category].Required.includes(P.Channel))
  if (Locked.length) throw new AppError("PREFERENCE_LOCKED", 400, { Locked })
  await Db.insert(NotificationPreferences)
    .values(Changes.map((P) => ({ TenantId: Ctx.TenantId, UserId: Ctx.UserId, ...P })))
    .onConflictDoUpdate({ target: [NotificationPreferences.TenantId, NotificationPreferences.UserId, NotificationPreferences.Category, NotificationPreferences.Channel], set: { Enabled: sql`excluded."Enabled"` } })
  return c.json(await ResolvedMatrix(Ctx))
})
```

`PreferencesSchema` restricts `Category` to the catalog keys and `Channel` to the enum, and caps the list length.

## Verify

- [ ] `[M]` Disabling a mandatory category returns 400 and the notification still sends.
- [ ] `[M]` A category added after a user saved settings resolves to its default.
- [ ] `[S]` One-click unsubscribe works without sign-in, twice, and cannot touch mandatory categories.
- [ ] `[S]` Quiet hours across midnight defer a promo at 23:00 and 07:59, not at 08:00; OTP is never deferred.
- [ ] `[S]` A tenant default never re-enables a user's explicit "off".

## Pitfalls

- **A full row per user, category and channel created at sign-up** → new categories missing for old users → overrides only.
- **Mandatory messages respecting the user's off switch** → missed security alerts → catalog flag checked first.
- **Unsubscribe link that requires sign-in** → spam complaints and provider penalties → signed one-click token.
- **Quiet hours as UTC times** → wrong by two or three hours in Cairo → local times plus zone.

## Related

`domains/messaging/notifications.md` · `domains/messaging/email.md` · `domains/messaging/whatsapp.md` · `backend/data/time-zones.md` · `security/personal-data.md`
