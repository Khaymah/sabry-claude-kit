# Locale in the URL and routing

- **Situation:** Arabic and English versions of a site: `/ar/...` and `/en/...`, "the home page opens in English for Egyptian visitors", the language switcher drops you on the home page, "Google shows the English page to Arabic searchers", a link shared by an Arabic user opens in Arabic for an English user, `[locale]` folders in the App Router, "middleware redirect loop between /ar and /login", `/fr/...` returns a crash.
- **Skip when:** the product has one language and will keep it. Message catalogs, `dir`, formatting and icon mirroring: `frontend/rtl-i18n.md`; hreflang, canonical and sitemap entries: `frontend/seo-technical.md`; API response language: `backend/api/locale-content-negotiation.md`.
- **Decision:** public pages carry the locale as the first path segment for every language, default included (`/ar/...`, `/en/...`), under one `app/[Locale]/` root layout limited to the allowed locales (`dynamicParams = false`); an unprefixed public path is redirected once with `307` to the locale from the `Locale` cookie, else `Accept-Language`, else `ar`. Pages behind login carry no locale prefix: their language is the user's saved preference (`PATCH /me { Locale }`) mirrored in the same cookie, so a shared app link opens in each reader's own language. Locales, default and cookie name are defaults when the project has none; the allow-list check before any use of the locale value is absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Two languages, a few public pages, app behind login |
| Standard | Public catalogue or blog in both languages, SEO matters, language switcher on every page |
| Advanced | Translated slugs, per-tenant enabled languages, a third locale |

## Rules

### Minimum — always, never cut

- The locale segment is checked against the allow-list (`ar`, `en`) before it reaches `Intl`, a catalog import, a cache key or a database query; anything else is `404` (`dynamicParams = false` plus a `notFound()` guard), never a `RangeError` or a file path built from it (`frontend/rtl-i18n.md`).
- `<html lang dir>` comes from the route segment on the server render, not from a client effect.
- The locale redirect is `307`, not `301`: it depends on the visitor, and a cached permanent redirect sends every later visitor to the first visitor's language. The redirect carries `Cache-Control: private, no-store`.
- The redirect target keeps the path and query and changes only the pathname of `nextUrl.clone()`; never a target from a query parameter or `X-Forwarded-Host`.
- Middleware runs one chain in a fixed order: skip assets → locale → auth → headers (`frontend/route-protection-middleware.md`). `/login` and the public list are matched without and with the prefix, so the locale step never redirects into the auth step's redirect and back.

### Standard — adds

- Every language uses a prefix, the default too; `/` alone only redirects. Prefix-less default URLs make two URLs for one page and break `hreflang` pairs.
- The switcher links to the same page in the other language: the page provides its alternate path (translated slug from the record, `SlugAr` / `SlugEn`), never a string replace of `/ar/` in the current URL. A page with no translation links to the other language's nearest parent (category, home) and says so.
- Switching sets the `Locale` cookie (1 year, `SameSite=Lax`, `Secure`, `HttpOnly`; only the server reads it) through a server action, and for a signed-in user also saves `PATCH /me { Locale }`.
- Internal links are built with one helper `LocalePath(Locale, Path)`; no hard-coded `/ar/` in components.
- Each locale page is statically generated or cached by URL, so a CDN needs no `Vary` on the page itself; only the `/` redirect varies.
- Crawlers send no `Accept-Language` and no cookie, so they get the default; every language version is reachable by plain links and listed with `hreflang` (`frontend/seo-technical.md`).
- `app/[Locale]/layout.tsx` and `app/(app)/layout.tsx` are two root layouts (no `app/layout.tsx`); moving between them is a full page load, which is acceptable at the login boundary.

### Advanced — adds

- Tenants enable a subset of locales; the allow-list for a tenant domain is the intersection, and a disabled locale answers `404`.
- Translated slugs change with a `301` from the old slug per locale (`frontend/seo-technical.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| First visit to `/` with `Accept-Language: ar-EG,ar;q=0.9,en;q=0.8` | `307` to `/ar`, `Cache-Control: private, no-store` |
| `/` with `Accept-Language: en;q=0.1, ar;q=0.9` | Ranked by `q`, not position → `/ar` |
| `/products/abc?Color=red` with cookie `Locale=en` | `307` to `/en/products/abc?Color=red`; cookie wins over the header |
| `/fr/products/abc` or `/AR/products` | Not in the allow-list: `/fr` is `404` (no `fr` root, not a public prefix); `/AR` is `404` (segments are case-sensitive); no `RangeError` |
| Attacker sends a 5 KB `Accept-Language` with 500 entries | Only the first 256 characters and 10 entries are parsed; default locale; constant cost |
| Attacker sends `Host: evil.example` | Nginx answers only its configured `server_name`s (`devops/nginx-tls.md`); the redirect is `no-store`, so a forged host can never poison a shared cache; canonical links use `SiteUrl` (`frontend/seo-technical.md`) |
| Arabic user shares `/orders/123` (app page) with an English colleague | No prefix in app URLs: it opens in English for the colleague, after login if needed |
| Switcher pressed on `/ar/products/قميص-قطن` | Goes to `/en/products/cotton-shirt` from the record's `SlugEn`; a product with no English text goes to `/en/products` with a notice |
| Data at 100×: 2,000 public requests/s | Prefixed pages served from the static or CDN cache keyed by URL; middleware does one cookie read and a short string parse, no I/O |
| Twice / parallel: user switches to English in tab A while tab B is on `/ar/...` | Tab B stays Arabic (its URL decides); its next unprefixed navigation uses the new cookie |
| Twice / parallel: the switcher is double-clicked | The server action sets the same cookie twice and redirects to the same URL; no loop |

## Example — Standard, Next.js 15 middleware

```ts
export const Locales = ["ar", "en"] as const
export type TLocale = (typeof Locales)[number]
const IsLocale = (V: string | undefined | null): V is TLocale => (Locales as readonly string[]).includes(V ?? "")
const PublicPrefixes = ["/", "/products", "/blog", "/pricing", "/contact"]

export function PreferredLocale(Request: NextRequest): TLocale {
  const Saved = Request.cookies.get("Locale")?.value
  if (IsLocale(Saved)) return Saved
  const Header = (Request.headers.get("accept-language") ?? "").slice(0, 256)
  const Ranked = Header.split(",").slice(0, 10).map((Part, Index) => {
    const [Tag, ...Params] = Part.trim().split(";")
    const Q = Number(Params.find((P) => P.trim().startsWith("q="))?.trim().slice(2) ?? "1")
    return { Lang: Tag.toLowerCase().split("-")[0], Q: Number.isFinite(Q) ? Q : 0, Index }
  }).filter((E) => E.Q > 0).sort((A, B) => B.Q - A.Q || A.Index - B.Index)
  return Ranked.map((E) => E.Lang).find(IsLocale) ?? "ar"
}

export function LocaleStep(Request: NextRequest): NextResponse | null {
  const Path = Request.nextUrl.pathname
  if (IsLocale(Path.split("/")[1])) return null
  if (!PublicPrefixes.some((P) => Path === P || (P !== "/" && Path.startsWith(P + "/")))) return null
  const Url = Request.nextUrl.clone()
  Url.pathname = `/${PreferredLocale(Request)}${Path === "/" ? "" : Path}`
  const Response = NextResponse.redirect(Url, 307)
  Response.headers.set("Cache-Control", "private, no-store")
  return Response
}
```

```tsx
export const dynamicParams = false
export const generateStaticParams = () => Locales.map((Locale) => ({ Locale }))

export default async function LocaleLayout({ children, params }: { children: React.ReactNode; params: Promise<{ Locale: string }> }) {
  const { Locale } = await params
  if (!IsLocale(Locale)) notFound()
  return <html lang={Locale} dir={Locale === "ar" ? "rtl" : "ltr"}><body>{children}</body></html>
}
```

`LocaleStep` is the locale step of the single middleware chain; it returns `null` to let the auth step run. The switcher is a `<form action={SwitchLocale}>` with hidden `Locale` and `Target` (the alternate path); the action validates both with Zod (`Target` matches `^/(ar|en)(/|$)`, has no `//` or `\`, at most 2,048 characters, so it can never become an open redirect), sets the cookie and redirects. Typechecked with Next 15.5 and TypeScript 5.9; `LocaleStep` was run against `NextRequest` objects for the first five rows above. In Next 16 the file is `proxy.ts`. Other stacks: `next-intl`'s middleware with `localePrefix: "always"` gives the same behaviour; keep its locale list as the allow-list.

## Verify

- [ ] `[M]` `curl -I /` with `Accept-Language: en` returns `307` to `/en` with `Cache-Control: private, no-store`.
- [ ] `[M]` `/xx/anything` and `/AR` return `404`, and the server log has no `RangeError`.
- [ ] `[S]` The switcher on a product page lands on the same product in the other language, query kept.
- [ ] `[S]` `curl` without headers gets `/ar`; both language URLs appear in the sitemap with `hreflang`.
- [ ] `[S]` Signed out, `/en/login` → sign in → back to the `Next` page; no redirect loop between locale and auth.
- [ ] `[A]` A locale disabled for a tenant answers `404` on that tenant's domain.

## Pitfalls

- **`301` from `/` to `/ar`** → browsers and CDNs cache it, English visitors stuck in Arabic → `307` and `no-store`.
- **Replacing `/ar/` with `/en/` in the URL** → broken translated slugs → alternate path from the page data.
- **Locale prefix on app pages** → shared links force the sender's language → preference-based locale behind login.

## Related

`frontend/rtl-i18n.md` · `frontend/seo-technical.md` · `frontend/route-protection-middleware.md` · `backend/api/locale-content-negotiation.md` · `frontend/nextjs-app-router-structure.md`
