# Public profiles and privacy

- **Situation:** user profile pages (`/@handle`), display name, bio, avatar, "who can see my phone or birthday", private accounts, changing a username, teenagers on the platform, "my profile shows up on Google", "someone took my old username and pretends to be me", scrapers collecting emails from profiles.
- **Skip when:** staff or employee directories inside a B2B tenant (`backend/auth/rbac.md` decides who sees colleagues); account settings and preferences only (`backend/workflows/user-preferences-settings.md`); blocking and reports (`domains/content/report-block-users.md`).
- **Decision:** a profile is rendered only through one serialiser `ToProfileView(Profile, Relationship)` that picks each field by its stored visibility (`Public | Followers | OnlyMe`) and the viewer's relationship, never by returning the row; contact data (email, phone, birthdate, exact location) defaults to `OnlyMe`; handles live in one `Handles` table whose unique key serialises claims, and a released handle stays quarantined for 30 days pointing to its old owner; accounts of minors are private, unsearchable by strangers, `noindex` and never show age or location, whatever the user sets. Field lists, limits and codes are defaults when the project has none; legal ages are dated rows confirmed by the owner's lawyer. Tenant filter, the single serialiser, minors' defaults and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Profiles visible to other users: serialiser, contact data hidden, handle rules |
| Standard | Public community: per-field visibility, private accounts, handle change with quarantine, SEO opt-in, minors' defaults |
| Advanced | Platforms aimed at or popular with minors, verified profiles, regulated data: age assurance, parental tools, audit of profile data access |

## Rules

### Minimum — always, never cut

- No route returns a `Profiles` row as is; `ToProfileView` builds the response field by field, and a test asserts that email, phone and birthdate never appear for a non-self viewer by default.
- Handles: lowercase `[a-z0-9_.]`, 3–30 characters, not all digits, not in a reserved list (`admin`, `support`, `api`, brand names, route names); Arabic and look-alike Unicode are refused in handles to stop homoglyph impersonation (display names may be Arabic).
- Display name at most 50 characters and bio at most 300, plain text, with bidi override characters stripped (`security/xss-user-content.md`); over → `400 VALIDATION_FAILED`.
- Avatars are re-encoded with metadata (GPS) stripped (`backend/files/image-thumbnails.md`) and get a new storage key on every change (`quality/performance/cdn-static-assets.md`).
- Profile lookups for an unknown handle, a deleted or suspended account, or a viewer who is blocked return the same `404 USER_NOT_FOUND`.
- Search and "people" lists return only `ToProfileView` cards, capped and keyset-paged; no endpoint lists emails or phones of other users (`security/scraping-bot-abuse.md`).

### Standard — adds

- Per-field visibility columns (`EmailVisibility`, `PhoneVisibility`, `BirthdayVisibility`, `CityVisibility`, `FollowListVisibility`), default `OnlyMe` for contact fields and `Public` for the follow list; location is a city at most, never coordinates.
- Private accounts (`IsPrivate`): non-followers see handle, display name, avatar, counts and "this account is private"; posts, follow lists and media are hidden, including through direct post URLs and feeds (`domains/content/social-follow-feeds.md`).
- Handle change: one per 30 days (`409 HANDLE_CHANGE_TOO_SOON`); claiming is one upsert on `Handles(TenantId, Handle)` that succeeds only for a free handle, an expired quarantine, or the claimant's own quarantined handle (`409 HANDLE_TAKEN` otherwise); the old handle answers `301` to the new one during its 30-day quarantine, then `404`.
- Mentions and links store user ids, not handles (`backend/workflows/comments-mentions.md`), so a handle change never breaks or redirects them to a new owner.
- Search-engine indexing is opt-in per profile (`AllowIndexing`, default off): off sends `noindex` and keeps the profile out of the sitemap (`frontend/seo-technical.md`); signed-out views of public profiles may be cached at the CDN for 60 seconds and purged on change; signed-in views are `private`.
- Minors: age comes from the birthdate at signup; below the platform minimum (dated `LegalRules` row, confirm with the owner's lawyer) signup is refused; under the adult age the account is forced private, excluded from search and suggestions for non-followers, `noindex`, has no age, birthday or city shown to anyone else, accepts messages and mentions only from accounts it follows, and its avatar is shown to followers only.
- A birthdate edit that moves a minor to adult age goes to support with verification; edits that make a user younger apply at once.
- Deleting an account removes the profile from every read at once (`404`) and starts the purge flow (`backend/auth/account-deletion.md`); its handle is quarantined, never immediately reusable.

### Advanced — adds

- Verified profiles: a verification badge from a reviewed request; a new profile whose display name and avatar match a verified one is held for review (`report-block-users.md`).
- Age assurance beyond self-declaration where the owner's lawyer requires it; parental consent flows for the youngest band.
- Access by staff to private profile fields is logged and reviewable (`backend/data/audit-log.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| A follower and a stranger open the same profile with `PhoneVisibility = Followers` | Follower sees the phone; the stranger's response has no `Phone` key at all |
| Old client calls `/users/:Id` that used to return the whole row | Goes through `ToProfileView`; the extra fields are gone, not null-filled from the row |
| Two users claim handle `mona.ali` at the same moment | The unique key on `Handles` lets one upsert win; the other gets `409 HANDLE_TAKEN` |
| User renames `ahmed` → `ahmed.dev`; someone tries to take `ahmed` the next day | `409 HANDLE_TAKEN`; `/@ahmed` answers `301` to `/@ahmed.dev` until the quarantine ends, then `404` and free; meanwhile only the original owner can reclaim it (through support, which lifts their change limit) |
| Handle `аdmin` with a Cyrillic "а", or `أحمد` | `400 VALIDATION_FAILED` (`Code: "invalid_format"`, Zod 4); Arabic is allowed only in the display name |
| 15-year-old sets the account to public and `AllowIndexing = true` | Stored, but not applied while the account is a minor: still private, `noindex`, no birthday shown; the settings page says why |
| 16-year-old edits birthdate to look 19 | Edit refused in the app; routed to support verification; profile rules unchanged meanwhile |
| Attacker requests `/@handle` of another tenant, a suspended user, or one who blocked them | `404 USER_NOT_FOUND` for all three |
| Scraper walks `/users?Limit=100000` | Schema caps `Limit` at 50; cards only; rate limit per user and IP; no contact fields |
| Avatar uploaded with GPS in its EXIF | Re-encoded without metadata; the original object is not served |
| Data at 100×: 5M profiles, people search by name | Trigram index on the folded `DisplayNameKey` (`NameKeyV2`) plus handle prefix; minors and private accounts filtered in the same query by indexed flags |
| Twice / parallel: user changes the handle in two tabs | The `Profiles` row is locked first; the second sees `HandleChangedAt` within 30 days → `409 HANDLE_CHANGE_TOO_SOON` |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TVisibility = "Public" | "Followers" | "OnlyMe"
type TRelationship = "Self" | "Follower" | "Other" | "Anonymous"

const CanSee = (V: TVisibility, Rel: TRelationship) => Rel === "Self" || V === "Public" || (V === "Followers" && Rel === "Follower")

export function ToProfileView(P: TProfileRow, Rel: TRelationship) {
  const Guarded = P.IsMinor && Rel !== "Self"
  const Open = Rel === "Self" || (!P.IsPrivate && !P.IsMinor) || Rel === "Follower"
  return {
    Handle: P.Handle, DisplayName: P.DisplayName, Bio: P.Bio,
    AvatarKey: !Guarded || Rel === "Follower" ? P.AvatarKey : null,
    IsPrivate: P.IsPrivate || P.IsMinor, FollowersCount: P.FollowersCount, FollowingCount: P.FollowingCount,
    ...(CanSee(P.EmailVisibility, Rel) && !Guarded ? { Email: P.Email } : {}),
    ...(CanSee(P.PhoneVisibility, Rel) && !Guarded ? { Phone: P.Phone } : {}),
    ...(CanSee(P.BirthdayVisibility, Rel) && !Guarded ? { Birthday: P.Birthday } : {}),
    ...(CanSee(P.CityVisibility, Rel) && !Guarded ? { City: P.City } : {}),
    ContentVisible: Open,
  }
}

const HandleSchema = z.string().trim().toLowerCase().regex(/^(?!\d+$)[a-z0-9_.]{3,30}$/).refine((H) => !RESERVED_HANDLES.has(H))

export async function ChangeHandle(Ctx: TCtx, Input: unknown) {
  const Handle = HandleSchema.parse(Input)
  return Db.transaction(async (Tx) => {
    const [Me] = await Tx.select({ Handle: Profiles.Handle, ChangedAt: Profiles.HandleChangedAt }).from(Profiles)
      .where(and(eq(Profiles.TenantId, Ctx.TenantId), eq(Profiles.UserId, Ctx.UserId))).for("update")
    if (!Me) throw new AppError("USER_NOT_FOUND", 404)
    if (Me.Handle === Handle) return { Handle }
    if (Me.ChangedAt && Me.ChangedAt.getTime() > Date.now() - 30 * 86_400_000) throw new AppError("HANDLE_CHANGE_TOO_SOON", 409)
    const [Claimed] = await Tx.insert(Handles).values({ TenantId: Ctx.TenantId, Handle, UserId: Ctx.UserId, Status: "Active" })
      .onConflictDoUpdate({
        target: [Handles.TenantId, Handles.Handle],
        set: { UserId: Ctx.UserId, Status: "Active", ReleasedUntil: null },
        setWhere: sql`${Handles.Status} = 'Quarantined' AND (${Handles.UserId} = ${Ctx.UserId} OR ${Handles.ReleasedUntil} < now())`,
      }).returning({ Handle: Handles.Handle })
    if (!Claimed) throw new AppError("HANDLE_TAKEN", 409)
    await Tx.update(Handles).set({ Status: "Quarantined", ReleasedUntil: sql`now() + interval '30 days'` })
      .where(and(eq(Handles.TenantId, Ctx.TenantId), eq(Handles.Handle, Me.Handle), eq(Handles.UserId, Ctx.UserId)))
    await Tx.update(Profiles).set({ Handle, HandleChangedAt: new Date() })
      .where(and(eq(Profiles.TenantId, Ctx.TenantId), eq(Profiles.UserId, Ctx.UserId)))
    return { Handle }
  })
}
```

`IsMinor` is computed from the birthdate against the dated adult-age row when the profile is loaded, not stored once at signup, so a birthday that crosses the threshold lifts the guard on its own. `Rel` is resolved in the same query that loads the profile (self, an existing `Follows` row, signed in or not) after the block check. The upsert's `setWhere` makes the claim and the "free or expired quarantine" test one atomic statement, so no check-then-insert window exists.

Other stacks: GraphQL resolvers must use the same serialiser per field; field-level `@auth` directives alone tend to miss the minors' override.

## Verify

- [ ] `[M]` A JSON snapshot of a stranger's view of a default profile contains no `Email`, `Phone` or `Birthday` keys.
- [ ] `[M]` Handles with Cyrillic or Arabic letters, all digits, or a reserved word are refused.
- [ ] `[S]` After a rename, `/@old` returns `301` to the new handle and another user cannot claim `old` for 30 days.
- [ ] `[S]` A minor's profile is private, `noindex` and absent from search for a non-follower even with every setting public.
- [ ] `[S]` Parallel claims of one handle by 10 users produce one owner and nine `409`s.
- [ ] `[A]` Staff opening a private field writes an audit row.

## Pitfalls

- **Returning the user row and hiding fields in the frontend** → emails and phones in every API response → one server serialiser.
- **Mentions stored as `@handle` text** → a renamed handle's mentions point at whoever claims it next → user ids.
- **Freeing a handle on rename** → impersonators take it the same hour → 30-day quarantine.
- **Trusting the minor's own privacy toggles** → teenagers' profiles public and indexed → forced defaults while a minor.

## Related

`domains/content/report-block-users.md` · `domains/content/social-follow-feeds.md` · `security/personal-data.md` · `security/privacy-law-egypt.md` · `security/scraping-bot-abuse.md` · `backend/auth/account-deletion.md` · `frontend/seo-technical.md` · `backend/files/image-thumbnails.md`
