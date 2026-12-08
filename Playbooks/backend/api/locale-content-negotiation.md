# Response language and locale negotiation

- **Situation:** API messages and labels in Arabic or English, "the English user got Arabic errors", "the cache served the Arabic catalogue to English visitors", `Accept-Language`, a language switch that the API ignores, emails sent in the admin's language instead of the customer's, Arabic digits appearing in an API or a PDF.
- **Skip when:** storing and falling back between `NameAr` and `NameEn` content fields (`backend/data/i18n-content.md`); UI catalogues, `dir` and RTL layout (`frontend/rtl-i18n.md`). A single-language product with no plan for a second.
- **Decision:** one middleware resolves one locale per request from the supported set: the signed-in user's saved preference, else `Accept-Language` ranked by q-value with the region stripped (`ar-EG` → `ar`), else the tenant default; it sets `Content-Language`, and every cacheable response that depends on the header carries `Vary: Accept-Language` or keeps the locale in its URL. Only human text is localised (`Message`, labels); codes, enums, amounts, dates and digits on the wire stay locale-neutral. Work done outside a request (emails, PDFs, push, scheduled reports) uses the recipient's stored locale. The supported set, order and header names are defaults when the project has none; locale-neutral wire values and the recipient's locale for messages are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Arabic and English users: one resolver, translated messages, neutral wire values |
| Standard | Caches and CDNs, emails and PDFs per recipient, partners reading labels |
| Advanced | A third language: catalogue completeness checks in CI, per-tenant enabled languages |

## Rules

### Minimum — always, never cut

- Handlers read `c.get("Locale")`; no handler parses `Accept-Language` itself.
- Only supported values are ever used; an unsupported or malformed header falls back silently, never `400` or `406`.
- q-values are honoured (`en;q=0.1, ar;q=0.9` → `ar`), `*` matches nothing specific, the region is stripped, and the parser reads at most the first 256 characters and 10 entries.
- Error `Message`s are translated from the error `Code`, which never changes with the locale (`backend/api/error-format.md`).
- Amounts are integer minor units, dates ISO 8601 UTC, numbers in Latin digits, enum values as codes; the API never sends `"١٥٠٫٠٠ ج.م."` (`backend/data/money.md`, `backend/data/time-zones.md`).
- Emails, SMS, push and PDFs read the recipient's `Locale` column (with the tenant default as fallback) at send time; the request that triggered them does not decide.
- Changing a user's language is `PATCH /me { Locale }` validated against the supported set; a user can never set another user's locale (`404` for another user's id).

### Standard — adds

- `Content-Language` is set on localised responses; `Vary: Accept-Language` on any response a shared cache may store, and server-side cache keys include the resolved locale (`backend/reliability/caching.md`).
- Public cacheable content (catalogue pages for anonymous visitors) carries the locale in the URL (`/catalog?Locale=ar` or the frontend's `/ar/…` route), because a CDN varying on the raw header keeps one copy per distinct header string.
- Partners that cannot ship a catalogue get an optional `StatusLabel` next to `Status`, in the resolved locale; logic always reads `Status`.
- Server-side formatting (PDFs, emails) uses `Intl` with the owner's digit choice: `ar-EG` renders Arabic-Indic digits (`١٥٠٫٠٠ ج.م.`), `ar-EG-u-nu-latn` renders Latin digits with Arabic text (`frontend/rtl-i18n.md`).
- A missing translation falls back to English and is logged once per key, never shown as the raw key.
- Response formats are not negotiated: the API speaks JSON, files come from explicit export routes (`backend/api/file-downloads.md`); another `Accept` value is ignored, not `406`.

### Advanced — adds

- CI fails when a message key exists in one catalogue and not the others.
- Each tenant enables a subset of the supported languages; the resolver intersects with it.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `Accept-Language: ar-EG,ar;q=0.9,en;q=0.8` | `ar` |
| `Accept-Language: en;q=0.1, ar;q=0.9` | `ar`: ranked by q, not by position |
| `Accept-Language: fr-FR` or `*` | Tenant default (or the user's preference); never `400` |
| Signed-in user prefers `en`, browser sends `ar` | `en`: the saved preference wins |
| Attacker: a 4 KB `Accept-Language` with 500 entries | Only the first 256 characters and 10 entries parsed; constant cost; fallback if none match |
| Public catalogue cached by Nginx, first visitor Arabic, second English | Locale in the URL, or `Vary: Accept-Language` plus a normalised cache key; the English visitor never gets the Arabic copy |
| Admin using English confirms an order for an Arabic-speaking customer | The confirmation SMS and email use the customer's `Locale` |
| Invoice PDF for an Arabic tenant that wants Latin digits | Formatted with `ar-EG-u-nu-latn`; the stored amounts are untouched |
| Error code with no Arabic translation | English `Message`, `Code` unchanged, missing key logged once |
| `PATCH /users/<another user's id> { Locale: "ar" }` | `404`; only `/me` changes one's own language |
| Data at 100×: 3,000 requests/s | The preference is on the session, catalogues load at boot, parsing is a few string splits; no query per request for the locale |
| Twice / parallel: the user switches language in one tab while another tab's request is in flight | That request finishes in the locale it started with; the next one uses the new preference |

## Example — Standard, Bun + Hono

```ts
export const SupportedLocales = ["ar", "en"] as const
export type TLocale = (typeof SupportedLocales)[number]
const IsSupported = (V: string | null | undefined): V is TLocale => (SupportedLocales as readonly string[]).includes(V ?? "")

export function ParseAcceptLanguage(Header: string | undefined): TLocale | null {
  if (!Header) return null
  const Ranked = Header.slice(0, 256).split(",").slice(0, 10).map((Part, Index) => {
    const [Tag = "", ...Params] = Part.split(";").map((P) => P.trim())
    const QParam = Params.find((P) => P.startsWith("q="))
    const Q = QParam ? Number(QParam.slice(2)) : 1
    return { Lang: Tag.toLowerCase().split("-")[0], Q: Number.isFinite(Q) && Q >= 0 && Q <= 1 ? Q : 0, Index }
  }).filter((E) => E.Q > 0).sort((A, B) => B.Q - A.Q || A.Index - B.Index)
  return Ranked.map((E) => E.Lang).find(IsSupported) ?? null
}

export const ResolveLocale = createMiddleware<AppEnv>(async (c, Next) => {
  const Preference = c.get("User")?.Locale
  const Locale = (IsSupported(Preference) ? Preference : null) ?? ParseAcceptLanguage(c.req.header("Accept-Language")) ?? TenantDefaultLocale()
  c.set("Locale", Locale)
  await Next()
  c.header("Content-Language", Locale)
  c.header("Vary", "Accept-Language", { append: true })
})

export function FormatMoneyForDocument(AmountMinor: bigint, Currency: string, Locale: TLocale, LatinDigits: boolean) {
  const Exp = CURRENCY_EXPONENT[Currency]
  const Tag = Locale === "ar" ? (LatinDigits ? "ar-EG-u-nu-latn" : "ar-EG") : "en-EG"
  const Major = `${AmountMinor / 10n ** BigInt(Exp)}.${(AmountMinor % 10n ** BigInt(Exp)).toString().padStart(Exp, "0")}`
  return new Intl.NumberFormat(Tag, { style: "currency", currency: Currency, minimumFractionDigits: Exp }).format(Major as unknown as number)
}
```

`ResolveLocale` runs after the session middleware, so `User.Locale` is already loaded; `TenantDefaultLocale` reads the tenant settings cache. Hono's `accepts()` helper matches exact tags only (`ar-EG` does not match `ar`), hence the small parser. `FormatMoneyForDocument` is for PDFs and emails only and expects a non-negative amount; `CURRENCY_EXPONENT` comes from `backend/data/money.md`, and passing a decimal string to `Intl` keeps `bigint` amounts exact (supported at runtime since ES2023; some TypeScript libs type only `number | bigint`, hence the cast). Jobs call it with the recipient's locale.

Other stacks: Laravel `App::setLocale` from the same resolver order; Next.js route locale sent by the client as `Accept-Language`.

## Verify

- [ ] `[M]` `en;q=0.1, ar;q=0.9` resolves to `ar`; `fr` resolves to the tenant default; a 4 KB header does not slow the request.
- [ ] `[M]` An error response in Arabic and in English has the same `Code` and `Details`.
- [ ] `[M]` No API response contains Arabic-Indic digits in amounts, ids or dates.
- [ ] `[S]` A cached public response is never served across locales (two requests, two languages, two bodies).
- [ ] `[S]` An email triggered by an English admin to an Arabic customer is in Arabic.

## Pitfalls

- **Taking the first entry of `Accept-Language`** → `en;q=0.1` beats `ar;q=0.9` → rank by q.
- **Formatting amounts with `toLocaleString("ar-EG")` in API responses** → clients parse `١٥٠٫٠٠` and fail → neutral values on the wire, formatting at display.
- **Sending notifications in the request's locale** → customers get the admin's language → the recipient's stored locale.

## Related

`backend/data/i18n-content.md` · `frontend/rtl-i18n.md` · `backend/api/error-format.md` · `backend/reliability/caching.md` · `domains/messaging/notifications.md` · `backend/files/pdf-generation.md`
