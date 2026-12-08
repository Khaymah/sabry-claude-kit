# Frontend bundle size

- **Situation:** "the site is slow on mobile", large First Load JS in `next build`, adding a chart, editor, map or date library, `"use client"` spreading, slow INP, a dependency that doubled the bundle, third-party scripts (pixels, chat widgets).
- **Skip when:** an internal desktop tool on a fast LAN where the owner accepts heavy bundles (say so in the report). Images: `quality/performance/image-optimization.md`. Caching of built files: `quality/performance/cdn-static-assets.md`. Core Web Vitals targets for public pages: `frontend/seo-technical.md`. Field vitals, INP fixes and chunk-error reloads: `frontend/web-performance.md`, which uses the budgets defined here.
- **Decision:** every route has a JavaScript budget checked in CI, with defaults when the project has none (first-load JS 170 KB gzipped for public pages, 300 KB for logged-in dashboards; `frontend/web-performance.md` uses the same numbers); components are Server Components unless they need the browser, `"use client"` sits on the smallest leaf, and heavy libraries load with `import()` only on the route and at the moment they are used.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Every Next.js or React app |
| Standard | Production with mobile users or public pages |
| Advanced | High-traffic public pages, strict INP targets, many third-party scripts |

## Rules

### Minimum — always, never cut

- Server Components by default; `"use client"` only on a component that uses state, effects or browser APIs, never on a layout or page root.
- Modules that touch secrets or the database start with `import "server-only"`, so importing them from a client component fails the build. Secrets never use the `NEXT_PUBLIC_` prefix.
- Charts, rich-text editors, maps, PDF viewers, emoji pickers and code editors load through `next/dynamic` in a client component, on the route that uses them.
- No whole-library imports: `lodash` → native or `lodash-es/<fn>`; `moment` → `Intl.DateTimeFormat("ar-EG", { timeZone: "Africa/Cairo" })` or `date-fns`; icons by named import from a tree-shakeable package.
- No large data in client props: a page never sends thousands of records to a client component; the server paginates (`frontend/tables-large-data.md`).
- Spreadsheet generation (`xlsx`) never ships to the browser; exports are backend jobs.

### Standard — adds

- `@next/bundle-analyzer` report attached to any PR that adds a dependency; CI fails when a route's first-load JS passes its budget, until the import moves behind `dynamic` or the owner approves a new budget.
- Translations: only the active locale's messages reach the client.
- Third-party scripts through `next/script` with `strategy="lazyOnload"` (chat, pixels) or `afterInteractive` (analytics); each one listed with its size and owner.
- Fonts via `next/font` with `subsets: ["arabic", "latin"]` and only the weights used.
- `browserslist` targets modern browsers; no blanket `core-js` polyfills.

### Advanced — adds

- Real-user INP and LCP by route (web-vitals → metrics); a regression of 20% fails the release check.
- Heavy client computation (filtering 10k rows, CSV parse) in a Web Worker.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Dashboard imports a chart library (~100 KB gzipped) at the top of the page | Loaded with `dynamic(…, { ssr: false })` and a skeleton; the route's first-load JS drops by that amount; other routes never include it |
| `"use client"` added to `layout.tsx` for a theme toggle | Rejected: the toggle becomes its own client leaf; the layout stays a Server Component |
| `import _ from "lodash"` for one `debounce` | ~25 KB gzipped removed by a native or per-function import |
| `moment` with all locales | ~70 KB gzipped replaced by `Intl.DateTimeFormat("ar-EG", { timeZone: "Africa/Cairo" })` |
| A client component imports `lib/db.ts` or a module holding an API key | `import "server-only"` fails the build; CI greps `.next/static` for secret-key prefixes (`sk_live_`, `sk_test_`) and finds none |
| User-controlled HTML rendered in a client component | Sanitised on the server before it is sent; no `dangerouslySetInnerHTML` with raw user input |
| Product listing passes 5,000 products to a client grid | Server paginates 24–50 per page; the RSC payload of the page stays under 100 KB |
| Data at 100×: mobile user on a 1.6 Mbps connection | 1 MB of JS ≈ 5 s download plus parse; the 170 KB public budget keeps the download near 1 s |
| PR adds a dependency that adds 60 KB to a public route | CI budget check fails; the owner either approves a new budget or the import moves behind `dynamic` |
| Twice / parallel: user double-clicks the button that opens the lazy editor | The module system caches the `import()` promise: one download, one mount |
| `dynamic(…, { ssr: false })` written in a Server Component | Next.js 15 rejects it; the dynamic import lives in a small client wrapper |

## Example — Standard, Next.js App Router

```tsx
"use client"

import dynamic from "next/dynamic"
import { useState } from "react"

const SalesChart = dynamic(() => import("./SalesChart").then((M) => M.SalesChart), {
  ssr: false,
  loading: () => <div className="h-72 animate-pulse rounded-lg bg-muted" />,
})

export function SalesChartPanel({ Points }: { Points: { Day: string; TotalMinor: string }[] }) {
  const [Open, SetOpen] = useState(false)
  return Open ? <SalesChart Points={Points} /> : <button onClick={() => SetOpen(true)}>عرض الرسم البياني</button>
}
```

```ts
import "server-only"

export const PaymobSecret = () => GetSettings(["Paymob.SecretKey"])[0]
```

```json
{
  "size-limit": [
    { "name": "public pages", "path": ".next/static/chunks/app/(public)/**/*.js", "limit": "170 KB", "gzip": true },
    { "name": "dashboard", "path": ".next/static/chunks/app/(dashboard)/**/*.js", "limit": "300 KB", "gzip": true }
  ]
}
```

`SalesChartPanel` keeps the page a Server Component that passes points as strings; the chart bundle downloads only when the user opens it. Each glob sums every chunk of its route group, which is stricter than one route's first load; when a group legitimately outgrows it, split the entry per route instead of raising the limit. The per-route check reads first-load JS from the analyzer report (or from `next build` where your version still prints a First Load JS column: Next.js 15 does, the Turbopack build output of newer versions may not; check before relying on it).

Other stacks: Vite `rollup-plugin-visualizer` and `React.lazy`; Astro islands with `client:visible`; Angular `budgets` in `angular.json`.

## Verify

- [ ] `[M]` Analyzer report (or `next build` First Load JS, if your version prints it): every public route under 170 KB and every dashboard route under 300 KB gzipped; the numbers recorded in the PR.
- [ ] `[M]` `grep -rln '"use client"' app/ | grep -E "layout|page"` returns nothing (or each hit is justified).
- [ ] `[M]` Every module under `lib/server/` starts with `import "server-only"`; `grep -rE "sk_live_|sk_test_" .next/static` finds nothing.
- [ ] `[S]` `npx size-limit` passes in CI; analyzer report attached to dependency PRs.
- [ ] `[S]` Lighthouse mobile on the home page: total JS transfer and INP recorded before and after.
- [ ] `[A]` RUM INP p75 per route under 200 ms for a week.

## Pitfalls

- **`"use client"` on the page to use one hook** → the whole page tree ships to the browser → move the hook into a leaf.
- **Barrel files that re-export a whole UI library** → tree-shaking fails → import from the component's path or use `optimizePackageImports`.
- **Chat widget loaded in `<head>`** → blocks the main thread on every page → `lazyOnload`.

## Related

`frontend/web-performance.md` · `frontend/seo-technical.md` · `frontend/data-fetching.md` · `frontend/tables-large-data.md` · `quality/performance/cdn-static-assets.md` · `security/secrets.md` · `Stacks/NextJS.md` §Performance
