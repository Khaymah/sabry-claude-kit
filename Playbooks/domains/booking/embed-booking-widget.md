# Embeddable booking widget

- **Situation:** "حط زرار احجز على موقعنا", a booking widget or iframe on the tenant's own website, a "Book now" link in Instagram bio or Google profile, fake bookings filling the evening, bots hammering the slot API, someone framing the widget on another site, a customer's name that ran a script in the staff dashboard, "الحجوزات اللي جاية من الموقع كلها ارقام وهمية".
- **Skip when:** customers book only inside our signed-in app; a hosted scheduler owns the public page (Calendly, Cal.com).
- **Decision:** the widget is our page served from our domain inside an iframe, identified by a publishable widget key (tenant + location, revocable) whose allowed origins become the page's `frame-ancestors`; its public API returns only slot instants and display data, holds nothing for an unverified visitor, and creates a booking only after the phone is proven (OTP or deposit) under per-IP, per-key and per-phone limits, with the per-phone active-booking cap checked under a row lock; everything the tenant configures or the visitor types is stored as text and rendered escaped everywhere (widget, dashboard, emails, exports). Limits, steps and codes are the owner's or the project's when stated; no hold before verification, server-side caps, the origin allowlist and escaping are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A hosted booking link per tenant (no embedding), OTP before confirming |
| Standard | Iframe widget with origin allowlist, rate limits, Turnstile on OTP send, per-phone caps, escaped content everywhere |
| Advanced | Deposits in the widget, several widgets per tenant (per location or service), analytics events to the host page |

## Rules

### Minimum — always, never cut

- `WidgetKeys (TenantId, LocationId, PublicKey, AllowedOrigins, Status, MaxActivePerPhone)`; the key is public, so it grants only the public endpoints of its tenant and location, and a disabled key is `404` everywhere.
- Public endpoints: services, slots, send OTP, confirm. Slot responses carry instants, service and resource display names only, never other bookings or customers (`domains/booking/availability.md`).
- No slot is held for an unverified visitor. Confirm takes the verified phone token, then inserts through the double-booking constraint (`domains/booking/double-booking.md`); a taken slot → `409 SLOT_TAKEN` with alternatives.
- The visitor sends service, resource, `StartsAt`, name, notes and answers only; price, duration, deposit and tenant come from the key and service rows.
- Bounds at the edge: name 1–80, notes 0–500, each custom answer 0–200 characters, at most 10 answers; longer → `400 VALIDATION_FAILED` with `Details`.
- Visitor text is stored as plain text and rendered escaped in the staff dashboard, notifications and emails, and exported with formula neutralising (`security/xss-user-content.md`, `security/csv-formula-injection.md`); WhatsApp messages pass it as template parameters, never as markup.

### Standard — adds

- Embedding: the host page includes a small loader that creates `<iframe src="https://book.<ourdomain>/w/<PublicKey>">`; our response sets `Content-Security-Policy: frame-ancestors <AllowedOrigins>` from the key, so another site cannot frame it. Origins are validated on save as `https://host[:port]` (no spaces, `;`, `*` or paths), because they are written into a header.
- The iframe calls our API from our own origin: no CORS for the widget, no third-party cookies; a short-lived signed session token carries the flow state.
- `postMessage` to the host is sent with the host origin from the allowlist as `targetOrigin` and carries no personal data (only "booked" and a height); messages from the host are accepted only from allowed origins and in a fixed shape.
- Tenant-configured texts (service descriptions, intro) are sanitised on save by the shared sanitiser and rendered from the stored HTML; colours are `#RRGGBB` validated; custom CSS or scripts from tenants are not accepted.
- Limits (`backend/reliability/rate-limit.md`): slot reads per IP and per key, OTP sends with Turnstile (`security/captcha-bot-defence.md`) plus per-phone, per-IP and per-key daily budgets (`security/sms-pumping-otp-fraud.md`), confirms per phone.
- Per-phone cap: the customer row `(TenantId, PhoneE164)` is upserted and locked `FOR UPDATE`, active future bookings from the widget are counted, and the booking is inserted in the same transaction; at the cap → `409 BOOKING_LIMIT_REACHED`.
- Confirm takes an `Idempotency-Key`; a double tap returns the same booking.

### Advanced — adds

- Deposits: the verified visitor gets a `Held` booking and pays (`domains/booking/deposits-prepayment.md`); risky phones (no-show strikes) always pay.
- Several widgets per tenant, each with its own key, location and service subset; revoking one leaves the others.

## Edge cases

| Case | Expected behaviour |
|---|---|
| A competitor copies the embed code onto their site | Browser refuses to render: `frame-ancestors` lists only the tenant's origins |
| A script calls the confirm API directly with the public key | Needs a verified OTP token; per-phone and per-IP limits apply; the key alone books nothing |
| Bot requests OTPs for 1,000 random numbers | Turnstile, per-IP and per-key daily SMS budget stop it; when the CAPTCHA provider is down, OTP send fails closed |
| Verified phone books 4 times with a cap of 3 | Fourth confirm → `409 BOOKING_LIMIT_REACHED`; earlier bookings unaffected |
| Name `<img src=x onerror=alert(1)>` or notes `=HYPERLINK(…)` | Stored as text, escaped on the dashboard, neutralised in CSV; no script runs for staff |
| Tenant saves origin `https://a.com; script-src *` | `400 VALIDATION_FAILED` on the origin; nothing reaches the header |
| Tenant A's key with tenant B's service id | `404 SERVICE_NOT_FOUND`; services are loaded through the key's tenant |
| Visitor spends 6 minutes on OTP and the slot is taken meanwhile | Confirm gets `409 SLOT_TAKEN` with nearby slots; nothing was held |
| Data at 100×: 2,000 tenants' widgets, 1,500 slot reads/s on a Ramadan evening | Widget bundle from a CDN; slot responses cached per (key, service, day) for 15 s and invalidated on booking; reads cheap, writes go through the constraint |
| Twice / parallel: two confirms for the same phone at the cap − 1 | The customer row lock serialises them: one books, the other gets `409 BOOKING_LIMIT_REACHED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
const OriginPattern = /^https:\/\/[a-z0-9.-]+(:\d{1,5})?$/

export function ValidateOrigins(Input: string[]) {
  const Origins = Input.map((O) => O.trim().toLowerCase())
  if (Origins.length < 1 || Origins.length > 10 || !Origins.every((O) => OriginPattern.test(O))) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "AllowedOrigins", Code: "invalid_origin" }])
  return Origins
}

WidgetApp.get("/w/:Key", async (c) => {
  const W = await LoadWidgetKey(c.req.param("Key"))
  if (!W) return c.notFound()
  c.header("Content-Security-Policy", `frame-ancestors ${W.AllowedOrigins.join(" ")}; default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'`)
  c.header("Referrer-Policy", "strict-origin-when-cross-origin")
  return c.html(WidgetShellHtml)
})

export async function ConfirmWidgetBooking(W: TWidgetKey, Phone: string, Input: TWidgetBooking) {
  return db.transaction(async (Tx) => {
    const [Customer] = await Tx.insert(Customers).values({ TenantId: W.TenantId, PhoneE164: Phone, Name: Input.Name })
      .onConflictDoUpdate({ target: [Customers.TenantId, Customers.PhoneE164], set: { PhoneE164: Phone } }).returning({ Id: Customers.Id })
    await Tx.select({ Id: Customers.Id }).from(Customers).where(and(eq(Customers.TenantId, W.TenantId), eq(Customers.Id, Customer.Id))).for("update")
    const [Active] = await Tx.select({ N: count() }).from(Bookings)
      .where(and(eq(Bookings.TenantId, W.TenantId), eq(Bookings.CustomerId, Customer.Id), eq(Bookings.Source, "Widget"), inArray(Bookings.Status, ["Held", "Confirmed"]), gt(Bookings.StartsAt, sql`now()`)))
    if (Active.N >= W.MaxActivePerPhone) throw new AppError("BOOKING_LIMIT_REACHED", 409)
    return InsertBooking(Tx, { TenantId: W.TenantId, LocationId: W.LocationId, CustomerId: Customer.Id, Source: "Widget", ...Input })
  })
}
```

`Phone` comes from a verified OTP token (`backend/auth/otp.md`), never from the body. `InsertBooking` is the double-booking insert (service lookup through the tenant, `404` for foreign ids, `23P01` → `409 SLOT_TAKEN`) and stores `Name`, `Notes` and answers as plain text. `WidgetShellHtml` is a static page; its script reads `PublicKey` from the URL and fetches the JSON config, so nothing tenant-supplied is interpolated into HTML.

## Verify

- [ ] `[M]` No booking or hold exists for a visitor who never verified a phone.
- [ ] `[M]` A visitor name with HTML renders as text in the dashboard, email and CSV.
- [ ] `[S]` Framing the widget from an origin not on the list is blocked by the browser.
- [ ] `[S]` An origin with `;` or `*` is rejected on save.
- [ ] `[S]` Parallel confirms at the cap leave exactly the cap.
- [ ] `[A]` Revoking a key returns 404 on its iframe and API within one cache period.

## Pitfalls

- **Holding the slot as soon as the form opens** → bots hold the whole evening → no hold before verification.
- **Rendering visitor notes with `innerHTML` in the dashboard** → stored XSS against staff sessions → text only.
- **Writing tenant origins into CSP unvalidated** → header injection that disables the policy → strict origin pattern.
- **Counting the phone's bookings without a lock** → parallel confirms pass the cap → lock the customer row.

## Related

`domains/booking/double-booking.md` · `domains/booking/availability.md` · `backend/auth/otp.md` · `security/captcha-bot-defence.md` · `security/xss-user-content.md` · `security/headers-cors-csrf.md` · `backend/reliability/rate-limit.md`
