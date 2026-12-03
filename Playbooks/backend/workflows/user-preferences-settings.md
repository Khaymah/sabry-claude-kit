# User preferences and settings

- **Situation:** the "my settings" screen: language (Arabic or English), time zone, date and number format, theme, default branch or warehouse, page size, landing page; tenant admins setting defaults for everyone; "I changed the language on my phone and my laptop reset my theme", emails arriving in the wrong language, a default branch the user no longer has access to.
- **Skip when:** notification settings (`backend/workflows/notification-preferences.md`); operator or tenant configuration such as provider keys and limits (`SystemSettings`, `security/secrets.md`); pure screen state like column widths that may stay in the browser.
- **Decision:** preferences are a typed catalog in code (key, Zod schema, default, whether a tenant may set a default); only overrides are stored, one row per key in `UserPreferences(TenantId, UserId, Key, Value jsonb)` upserted per key, and resolved user → tenant default → catalog default; a preference that names data (default branch) is a hint re-checked against current permissions every time it is used. Keys and defaults apply when the project has none, and the owner's or project's existing ones win; session-derived `UserId`, per-key validation and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Language and theme per user |
| Standard | Time zone and formats, tenant defaults, default branch, server-side language for emails and PDFs |
| Advanced | Admin-locked preferences, per-device overrides, preference export with the user's data |

## Rules

### Minimum — always, never cut

- Every key is in the catalog; an unknown key or a value failing the key's schema → `400 VALIDATION_FAILED` with the key in `Details`. `Value` at most 4 KB.
- Endpoints are `/me/preferences`: the user comes from the session; an admin changing someone else's preference uses a separate permissioned and audited route.
- `PATCH /me/preferences` takes only the keys being changed and upserts each one; it never replaces the whole set, so two devices changing different keys both win.
- Reading a stored value that no longer matches its schema (after a release) returns the default and logs once; it is never a `500`.

### Standard — adds

- Language is stored server-side because the server needs it without a browser: emails, SMS, WhatsApp templates and PDFs use the recipient's resolved language.
- A user time zone changes how instants are shown to that user; business-day boundaries (reports, "today's sales", due dates) keep the tenant zone (`backend/data/time-zones.md`).
- Tenant defaults `TenantPreferenceDefaults(TenantId, Key, Value)` only for keys marked `TenantDefault` in the catalog, set by `Settings.Manage`; they never overwrite a user's override.
- Data-pointing preferences (`DefaultBranchId`, `DefaultWarehouseId`) are validated with the tenant filter and the user's scope on save (`backend/auth/scoped-access.md`) and again on use: no longer allowed → ignored and the first allowed value used, without deleting the stored row.
- `GET /me/preferences` returns the resolved set (value and source: `User`, `Tenant`, `Default`); the client keeps it with the session and refreshes on change.
- Resolved preferences are loaded once per session refresh and cached per user with a version bumped on change; a request never reads preferences key by key (`quality/performance/round-trips.md`).
- Removing a key from the catalog: stop reading it, then purge its rows in a later migration.

### Advanced — adds

- `Locked` tenant defaults (an admin forces Arabic for a government client): the user's override is ignored and the setting shows as locked.
- Per-device overrides keyed by device id for display-only keys (theme, density).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Phone sets `Language = en` while laptop sets `Theme = dark` at the same moment | Two upserts on different keys; both kept |
| Two devices set `Theme` at the same moment | One row per key; last write wins, no duplicate rows |
| `Language = fr` (not offered), `TimeZone = "Mars/Base"`, `PageSize = 10000` | `400 VALIDATION_FAILED` with `Details` per key; nothing saved for those keys |
| `PATCH` body carries `UserId` or `TenantId` | Rejected by the strict schema (`400`); the session decides the target |
| `DefaultBranchId` of a branch the user lost access to, or of another tenant | On save: `400`; on use after access was removed: ignored, first allowed branch used |
| Tenant admin sets default language Arabic | Users without an override switch to Arabic on next load; users with `en` keep English |
| Password-reset email for a user whose language is English in an Arabic tenant | Sent in English: the server resolves the recipient's language |
| User zone `Asia/Riyadh`, tenant `Africa/Cairo`, "today's sales" report | Report day boundaries use Cairo; timestamps in the list display in Riyadh time |
| Stored value `{ "PageSize": "fifty" }` from an old release | Default used, one warning logged, the screen loads |
| Data at 100×: 2M users, 8 overrides each on average | Primary key `("TenantId", "UserId", "Key")` serves the one query per session refresh; no per-request reads |
| Twice / parallel: the same `PATCH` retried after a timeout | Upserts are idempotent; the result is the same resolved set |

## Example — Standard, Bun + Hono + Drizzle

```ts
const IsTimeZone = (V: string) => { try { new Intl.DateTimeFormat("en", { timeZone: V }); return true } catch { return false } }

export const PreferenceCatalog = {
  Language: { Schema: z.enum(["ar", "en"]), Default: "ar", TenantDefault: true },
  TimeZone: { Schema: z.string().max(64).regex(/^[A-Za-z][\w+-]*(\/[\w+-]+){0,2}$/).refine(IsTimeZone), Default: "Africa/Cairo", TenantDefault: true },
  Theme: { Schema: z.enum(["light", "dark", "system"]), Default: "system", TenantDefault: false },
  PageSize: { Schema: z.number().int().min(10).max(100), Default: 50, TenantDefault: true },
  DefaultBranchId: { Schema: z.string().uuid().nullable(), Default: null, TenantDefault: false },
} as const

type TKey = keyof typeof PreferenceCatalog
const PatchSchema = z.object(Object.fromEntries(Object.entries(PreferenceCatalog).map(([K, V]) => [K, V.Schema.optional()]))).strict()

Me.patch("/preferences", async (c) => {
  const Ctx = c.get("Ctx")
  const Changes = PatchSchema.parse(await c.req.json()) as Partial<Record<TKey, unknown>>
  const Entries = Object.entries(Changes).filter(([, V]) => V !== undefined)
  if (Entries.length === 0) return c.json(await ResolvedPreferences(Ctx))
  if (Changes.DefaultBranchId && !(await CanUseBranch(Ctx, Changes.DefaultBranchId as string)))
    throw new AppError("VALIDATION_FAILED", 400, [{ Field: "DefaultBranchId", Code: "invalid_reference" }])
  await Db.insert(UserPreferences)
    .values(Entries.map(([Key, Value]) => ({ TenantId: Ctx.TenantId, UserId: Ctx.UserId, Key, Value })))
    .onConflictDoUpdate({ target: [UserPreferences.TenantId, UserPreferences.UserId, UserPreferences.Key], set: { Value: sql`excluded."Value"` } })
  await BumpPreferencesVersion(Ctx.UserId)
  return c.json(await ResolvedPreferences(Ctx))
})

export function Resolve(Key: TKey, User: unknown, Tenant: unknown) {
  const Def = PreferenceCatalog[Key]
  for (const [Source, Raw] of [["User", User], ["Tenant", Def.TenantDefault ? Tenant : undefined]] as const) {
    if (Raw === undefined) continue
    const Parsed = Def.Schema.safeParse(Raw)
    if (Parsed.success) return { Value: Parsed.data, Source }
  }
  return { Value: Def.Default, Source: "Default" as const }
}
```

`IsTimeZone` asks the runtime's zone database instead of `Intl.supportedValuesOf("timeZone")`, whose list differs between Bun and Node (Node omits `UTC` and uses old names such as `Europe/Kiev`); the pattern refuses offset strings like `+02:00`, which PostgreSQL reads with the POSIX sign inverted. `ResolvedPreferences` loads the user's rows and the tenant defaults in two indexed queries and runs `Resolve` per catalog key; a value that fails its schema falls through to the next source. `CanUseBranch` checks the branch with the tenant filter and the user's scope. A `null` `DefaultBranchId` clears the hint; deleting a row (reset to default) is `DELETE /me/preferences/:Key` with the key validated against the catalog.

Other stacks: the same catalog and per-key rows; a single `jsonb` document per user is acceptable only with per-key `jsonb_set` writes (`backend/data/jsonb-columns.md`), never a read-modify-write of the whole document.

## Verify

- [ ] `[M]` Changing language on one device and theme on another keeps both.
- [ ] `[M]` An unknown key or invalid value returns 400; `UserId` in the body is rejected.
- [ ] `[S]` An email to an English-preferring user in an Arabic tenant is in English.
- [ ] `[S]` A default branch whose access was revoked is ignored on use.
- [ ] `[S]` "Today" in reports follows the tenant zone while list times follow the user's zone.
- [ ] `[A]` A locked tenant default overrides the user's stored value and shows as locked.

## Pitfalls

- **Whole settings object saved from the client** → one device erases another's change → per-key upsert.
- **Language only in the browser** → emails and PDFs in the wrong language → server-side preference.
- **User time zone used for business days** → each user sees different daily totals → tenant zone for business boundaries.
- **Trusting a stored default branch** → access to a branch the user lost → re-check on use.

## Related

`backend/workflows/notification-preferences.md` · `backend/data/time-zones.md` · `backend/auth/scoped-access.md` · `frontend/rtl-i18n.md` · `backend/data/jsonb-columns.md`
