# Web font loading

- **Situation:** Arabic text appears late or blank, the page jumps when the font arrives (CLS), "the font is 600 KB", Google Fonts link in `<head>`, adding a second family or more weights, a tenant wants their brand font, chart labels measured with the wrong font, fonts downloaded twice.
- **Skip when:** fonts inside generated PDFs (`backend/files/pdf-generation.md`); cache headers and CDN rules for font files (`quality/performance/cdn-static-assets.md` owns them); an internal tool on system fonts only. The baseline rule "Arabic subset, two weights, `swap`, self-hosted" is in `frontend/web-performance.md`; this file adds how to do it without layout shift, broken shaping or double downloads.
- **Decision:** every web font is self-hosted `woff2` loaded through `next/font` (or hand-written `@font-face` with the same properties outside Next.js): Arabic and Latin as separate `unicode-range` files with shaping features kept, at most two weights per family (or one variable file), `font-display: swap` with a metric-matched fallback so the swap does not move the layout, and at most two font files preloaded (`next/font` preloads every file of a font declared with `preload: true`, so other families use `preload: false`). Families, weights and sizes are defaults when the project has none; no third-party font CSS at runtime and no user-uploaded font served without validation are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any public or customer-facing web app with a custom font |
| Standard | Public pages with CLS targets, Arabic plus Latin, more than one family |
| Advanced | Tenant brand fonts, many locales, strict LCP on low-end phones |

## Rules

### Minimum — always, never cut

- Fonts are self-hosted from our origin. No `<link href="https://fonts.googleapis.com/…">` at runtime: it adds two extra connections before text paints, and sends every visitor's IP to a third party. `next/font/google` is fine: it downloads at build time and serves from our domain.
- `woff2` only; no `ttf`, `otf` or `woff` sent to browsers.
- At most two weights per family (regular and bold), or one variable-weight file when the family has one; no italic for Arabic.
- `font-display: swap` for text fonts (the `next/font` default); never `block` for body text.
- Arabic subsetting keeps every OpenType layout feature (`pyftsubset … --layout-features='*'`); dropping `init`/`medi`/`fina`/`rlig` leaves isolated, unjoined letters.
- The Arabic file covers the Arabic blocks plus Arabic-Indic digits, `٫ ٬ ؟ ،` and ZWNJ/ZWJ (`U+0600–06FF, U+0750–077F, U+08A0–08FF, U+FB50–FDFF, U+FE70–FEFF, U+200C–200F`).
- Icons are SVG, never an icon font.
- The font licence allows web self-hosting; a commercial font without a web licence is not shipped (owner confirms).

### Standard — adds

- The fallback is metric-matched so the swap causes no shift: `next/font` does this by default (`adjustFontFallback`); hand-written CSS adds a fallback `@font-face` on a local system font with `size-adjust`, `ascent-override`, `descent-override` and `line-gap-override` generated for that exact font by a tool (`fontaine`, `capsize`), never copied from another font.
- Preload only the faces used above the fold, at most two files: `next/font` preloads every file in a preloaded font's `src` (checked on Next.js 15.5), so a third weight or a second family gets `preload: false` and loads on use via `unicode-range`. `next/font` handles `crossorigin`; a hand-written `<link rel="preload" as="font">` always carries `type="font/woff2"` and `crossorigin`.
- Canvas and chart text waits for `document.fonts.ready` (or `document.fonts.load('16px Cairo')`) before measuring; otherwise labels are laid out with the fallback and overlap.
- Font files go through the static-asset rules: hashed names, `immutable` caching (`quality/performance/cdn-static-assets.md`).
- `font-src 'self'` in the CSP (`security/headers-cors-csrf.md`).

### Advanced — adds

- Tenant brand fonts: uploaded through the upload pipeline, checked by signature (`wOF2` magic bytes) and size (≤ 300 KB), re-subset on the server with a pinned `fonttools`, stored under a random key, served from our own domain with the tenant's theme; never a URL the tenant types.
- One family for both scripts when it exists (IBM Plex Sans Arabic, Noto Sans Arabic, Cairo), to avoid a second family's download and mixed baselines.
- Field CLS per route watched after any font change.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Full Arabic family, 9 weights, 1.1 MB `ttf` | Two weights (or one variable file), Arabic and Latin subsets, `woff2`: about 40–90 KB per Arabic face |
| Subset made with default tool options that drop layout features | Letters render isolated (`ب ي ت` instead of `بيت`); rebuilt with `--layout-features='*'` and checked against a fixture sentence with lam-alef (`لا`) and tashkeel |
| Font arrives 1.5 s after first paint on 3G | Text is visible in the fallback at once (`swap`); the metric-matched fallback keeps line breaks, CLS from the swap under 0.01 |
| Preload tag without `crossorigin` | The browser fetches the font twice (preload is discarded); DevTools shows one request per face after the fix |
| Chart drawn before the font loads | Labels measured with the fallback overlap after the swap; the chart renders after `document.fonts.ready` |
| Attacker tenant uploads a "font" that is an HTML or SVG file, or a 20 MB file | Rejected at upload: wrong magic bytes or over the size cap → `400 VALIDATION_FAILED`; never served with a font or HTML type |
| A tenant's font URL is typed as `https://evil.example/font.woff2` | Not allowed: tenants upload files only; CSP `font-src 'self'` blocks any external font |
| Page mixes Arabic text with Latin product codes and numbers | Arabic and Latin faces load by `unicode-range`; product codes use the Latin face; numbers follow the project's digit choice (`frontend/rtl-i18n.md`) |
| Data at 100×: public catalogue with 1M visits a day | Fonts are `immutable` at the CDN with ≥ 95% hit ratio; per visitor, the first visit downloads at most two font files (~150 KB), repeat visits none |
| Twice / parallel: the same family declared in a layout and again in a component's CSS | One `next/font` instance exported from one module and reused; two declarations would download and register the face twice |

## Example — Standard, Next.js

```ts
import localFont from "next/font/local"

export const AppFont = localFont({
  src: [
    { path: "./fonts/IBMPlexSansArabic-Regular.arabic.woff2", weight: "400", style: "normal" },
    { path: "./fonts/IBMPlexSansArabic-Bold.arabic.woff2", weight: "700", style: "normal" },
  ],
  display: "swap",
  variable: "--font-app",
  fallback: ["Tahoma", "Arial", "sans-serif"],
  adjustFontFallback: "Arial",
  preload: true,
})
```

```bash
pyftsubset IBMPlexSansArabic-Regular.ttf \
  --unicodes="U+0000-00FF,U+0600-06FF,U+0750-077F,U+08A0-08FF,U+FB50-FDFF,U+FE70-FEFF,U+200C-200F,U+2010-2027" \
  --layout-features='*' --flavor=woff2 --output-file=IBMPlexSansArabic-Regular.arabic.woff2
```

```tsx
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return <html lang="ar" dir="rtl" className={AppFont.variable}><body className="font-[family-name:var(--font-app)]">{children}</body></html>
}
```

`AppFont` is defined once in `app/fonts.ts` and imported everywhere. `pyftsubset` comes from `fonttools` with `brotli` installed for `woff2`. Here one file covers Arabic and basic Latin because the family has both; with separate families, declare two faces and let `unicode-range` pick. If your Tailwind version rejects the `font-[family-name:…]` arbitrary value, put `var(--font-app)` in the theme's `fontFamily` instead. Option names (`adjustFontFallback: "Arial"`, `fallback`, `preload`, `variable`) checked against `next/font/local` in Next.js 15.5.

Other stacks: Vite or plain CSS: `@font-face` with `font-display: swap`, `unicode-range` per file, a fallback face generated by `fontaine`; React Native bundles fonts with the app (`expo-font`), no network loading.

## Verify

- [ ] `[M]` DevTools Network, filter "font": only our origin, only `woff2`, at most two files on first load of the home page.
- [ ] `[M]` The fixture sentence `لا إله إلا الله — بيت ١٢٣٫٥٠` renders joined with correct digits in the subset font.
- [ ] `[S]` Each font file is requested once (no duplicate preload fetch).
- [ ] `[S]` Lighthouse mobile CLS under 0.1, and the font swap contributes no layout shift in the Performance panel.
- [ ] `[A]` Uploading a renamed HTML file as a tenant font returns `400`.

## Pitfalls

- **Google Fonts CSS link at runtime** → extra round trips and visitor IPs to a third party → `next/font/google` or self-hosted files.
- **Subsetting Arabic like Latin** → broken letter joining → keep all layout features.
- **Preloading every weight** → competes with the LCP image → two preloaded files at most, `preload: false` on the rest.
- **Fallback metrics copied from a blog** → still shifts → generate them for the exact font.

## Related

`frontend/web-performance.md` · `quality/performance/cdn-static-assets.md` · `frontend/rtl-i18n.md` · `frontend/seo-technical.md` · `backend/files/uploads.md` · `security/file-upload-attacks.md` · `security/headers-cors-csrf.md`
