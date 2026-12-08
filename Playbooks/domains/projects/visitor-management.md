# Visitor management

- **Situation:** visitors to an office, factory or site: the host pre-registers a guest, a QR invitation by WhatsApp, reception or a kiosk checks them in, the host is told "your guest arrived", a badge, ID capture at the gate, a banned visitor (watchlist), visitors who never checked out, "who is in the building right now?" for an evacuation, NDA signing at the kiosk, how long to keep visitors' ID data.
- **Skip when:** members or customers entering a gym or club (`domains/memberships/`), patients in a clinic (`domains/healthcare/`), employees' own attendance (`domains/hr/attendance-shifts.md`).
- **Decision:** a visit is a row per person and expected window with a guarded status (`PreRegistered → Approved → CheckedIn → CheckedOut`, plus `Held`, `Denied`, `NoShow`, `Cancelled`); the invitation is a random single-use token stored hashed and valid only around the window; check-in happens on a site-bound device or by reception, runs the watchlist match on keyed hashes of the national ID and phone, and a match silently holds the visitor and alerts security instead of telling the kiosk why; the national ID is kept as a keyed hash and last four digits, ID photos only when the site requires them, encrypted and deleted after the retention period. Windows, retention days and codes are defaults when the project has none and the owner's security policy wins; hashed tokens and IDs, the site scope and the tenant filter are absolute. Retention and consent wording follow the personal data law as confirmed by the owner's lawyer.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Pre-registration, check-in and out at reception, host notification, who is on site |
| Standard | QR invitations, kiosk devices, watchlist, ID capture with retention, NDA signing, auto check-out, evacuation list |
| Advanced | Badge printing and access-control integration, contractor inductions with expiry, multi-site groups, visitor analytics |

## Rules

### Minimum — always, never cut

- `Visitors(Id, TenantId, FullName, NameKey, PhoneKey, PhoneMasked, NationalIdKey, NationalIdLast4, Company)` with `NameKey = NameKeyV2(FullName)`, phone normalised by `NormalizePhone` (`domains/egypt/phone-numbers.md`) and stored as a keyed hash plus masked form; the national ID only as keyed hash plus last 4 (`domains/egypt/national-id.md`, `security/personal-data.md`).
- `Visits(Id, TenantId, SiteId, VisitorId, HostId, ExpectedFrom, ExpectedUntil, Status, InviteTokenHash, CheckedInAt, CheckedInBy, CheckedOutAt, BadgeNo)`; status changes are guarded updates (`backend/workflows/state-machines.md`).
- A host pre-registers only for sites they belong to; reception and kiosks act only on their own site; another site's or tenant's visit → `404 VISIT_NOT_FOUND`.
- The host is notified on arrival through the outbox, after commit (`domains/messaging/notifications.md`).
- Inputs validated at the edge: name 2–100 characters, phone through `NormalizePhone`, national ID through its validator, window at most 24 hours and not more than 90 days ahead.

### Standard — adds

- Invitation token: 32 random bytes, stored as SHA-256, sent by WhatsApp or SMS (`domains/messaging/whatsapp.md`); accepted only from `ExpectedFrom − 2 h` to `ExpectedUntil` and only once → else `410 INVITE_EXPIRED`.
- Kiosks are registered devices with a site-bound device credential (`backend/auth/api-keys.md`); a kiosk lookup by phone is rate-limited per device and returns only today's visits for that site, so the kiosk cannot be used to enumerate visitors (`security/enumeration-attacks.md`).
- Watchlist: `VisitorWatchlist(TenantId, NationalIdKey?, PhoneKey?, Reason, AddedBy, ExpiresAt?)` (null = permanent) checked at pre-registration and again at check-in; a match sets `Status = 'Held'`, alerts security, and the kiosk shows "please wait for reception" with no reason; reasons are visible to security only.
- ID photos only on sites with `RequiresIdPhoto`: uploaded, encrypted, access-logged, deleted by a retention job after 30 days (owner's value, `backend/data/data-retention.md`); visit rows keep the keyed hash for history.
- NDA or safety induction signed at check-in (`frontend/signature-pad.md`) against the current document version; contractors' inductions are valid until an expiry date.
- Auto check-out at the site's closing time sets `CheckedOutAt` with `AutoCheckedOut = true`, and unreturned badges go on a list for reception.
- Evacuation list: everyone `CheckedIn` without `CheckedOutAt` per site, one indexed query, printable and cached on reception devices every minute for offline use.

### Advanced — adds

- Badge printing and turnstile or door access for the window only, revoked at check-out.
- Groups (a delegation of 30) pre-registered from a file through `backend/files/idempotent-imports.md`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Visitor scans the QR 4 hours early | `410 INVITE_EXPIRED`; reception can check in manually with the host's confirmation |
| The same QR scanned twice (second person, or a retry) | Single use: a repeat scan on the same kiosk returns `CheckedIn` again; from any other device `410 INVITE_EXPIRED` |
| Visitor on the watchlist arrives | `Held`; security alerted; kiosk shows a neutral message; host told "reception will contact you" |
| Kiosk queried with 500 phone numbers in a minute | Rate limit per device → `429` with `Retry-After`; nothing revealed about non-matches |
| Host pre-registers a visitor for a site he does not belong to, or a foreign visit id | `404 VISIT_NOT_FOUND` |
| Visitor never checked out | Auto check-out at closing with the flag; appears on the next day's report |
| ID photo older than 30 days | Deleted by the retention job; the visit keeps the national ID's keyed hash and last 4 |
| Fire alarm at 14:05 | Evacuation list = all open check-ins for the site, from the server or the cached copy on reception |
| National ID `"٢٩٠٠١٠١٠١٢٣٤٥٦"` (Arabic digits) or 13 digits | Mapped and validated; 13 digits → `400 VALIDATION_FAILED` |
| Data at 100×: 50 sites, 5,000 visits a day, 3 years | Unique `("TenantId", "InviteTokenHash")` for scans, `("TenantId", "SiteId", "ExpectedFrom")` for today's list, watchlist `("TenantId", "NationalIdKey")` and `("TenantId", "PhoneKey")`, and partial `("TenantId", "SiteId") WHERE "Status" = 'CheckedIn'` for the evacuation list; old visits archived |
| Twice / parallel: reception and the kiosk check in the same visitor at once | Guarded `Approved → CheckedIn`: one check-in, one host notification; the other sees `CheckedIn` and shows it |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function KioskCheckIn(Device: { TenantId: string; SiteId: string; DeviceId: string }, Token: string) {
  const TokenHash = new Bun.CryptoHasher("sha256").update(Token).digest("hex")
  return db.transaction(async (Tx) => {
    const [Visit] = await Tx.select({ Id: Visits.Id, Status: Visits.Status, VisitorId: Visits.VisitorId, HostId: Visits.HostId, CheckedInBy: Visits.CheckedInBy,
      InWindow: sql<boolean>`now() BETWEEN ${Visits.ExpectedFrom} - interval '2 hours' AND ${Visits.ExpectedUntil}` }).from(Visits)
      .where(and(eq(Visits.TenantId, Device.TenantId), eq(Visits.SiteId, Device.SiteId), eq(Visits.InviteTokenHash, TokenHash))).for("update")
    if (!Visit) throw new AppError("INVITE_EXPIRED", 410)
    if (Visit.Status === "CheckedIn" && Visit.CheckedInBy === Device.DeviceId) return { Status: "CheckedIn" }
    if (Visit.Status !== "Approved" || !Visit.InWindow) throw new AppError("INVITE_EXPIRED", 410)
    const [Visitor] = await Tx.select({ NationalIdKey: Visitors.NationalIdKey, PhoneKey: Visitors.PhoneKey }).from(Visitors)
      .where(and(eq(Visitors.TenantId, Device.TenantId), eq(Visitors.Id, Visit.VisitorId)))
    const Hit = !Visitor.NationalIdKey && !Visitor.PhoneKey ? [] : await Tx.select({ Id: VisitorWatchlist.Id }).from(VisitorWatchlist)
      .where(and(eq(VisitorWatchlist.TenantId, Device.TenantId), or(isNull(VisitorWatchlist.ExpiresAt), gt(VisitorWatchlist.ExpiresAt, sql`now()`)),
        or(Visitor.NationalIdKey ? eq(VisitorWatchlist.NationalIdKey, Visitor.NationalIdKey) : undefined, Visitor.PhoneKey ? eq(VisitorWatchlist.PhoneKey, Visitor.PhoneKey) : undefined))).limit(1)
    const Next = Hit.length > 0 ? "Held" : "CheckedIn"
    await Tx.update(Visits).set({ Status: Next, CheckedInAt: Next === "CheckedIn" ? sql`now()` : null, CheckedInBy: Device.DeviceId })
      .where(and(eq(Visits.TenantId, Device.TenantId), eq(Visits.Id, Visit.Id), eq(Visits.Status, "Approved")))
    await Enqueue(Tx, Device.TenantId, Next === "Held" ? "AlertSecurity" : "NotifyHostArrival", { VisitId: Visit.Id, SiteId: Device.SiteId })
    return { Status: Next === "Held" ? "WaitForReception" : "CheckedIn" }
  })
}
```

The device context comes from the kiosk's credential, never from the request body. The row lock on the visit makes reception and kiosk check-ins exclusive; a repeat scan by the same kiosk returns the same answer. The kiosk receives only `CheckedIn` or `WaitForReception`; the watchlist reason stays with security. Keys are compared against keyed hashes computed with the same secret as at registration.

## Verify

- [ ] `[M]` A visit of another site cannot be checked in from this site's kiosk (404 or 410, no data).
- [ ] `[M]` The database holds no full national ID or plain phone for visitors.
- [ ] `[S]` A watchlisted visitor gets `WaitForReception` and security gets one alert.
- [ ] `[S]` ID photos older than the retention period are gone from storage.
- [ ] `[S]` Parallel check-in from reception and kiosk sends one host notification.
- [ ] `[A]` Door access granted at check-in stops working at check-out.

## Pitfalls

- **Kiosk search by phone with full results** → anyone can list who visits the company → today's visits for the site only, rate-limited.
- **Telling the kiosk why a visitor is refused** → tips off a banned person, exposes the reason → neutral message, security alert.
- **Keeping ID scans forever** → personal data liability → keyed hash plus short retention.

## Related

`domains/projects/meeting-rooms.md` · `security/personal-data.md` · `security/privacy-law-egypt.md` · `domains/egypt/national-id.md` · `domains/messaging/whatsapp.md` · `backend/data/data-retention.md`
