# Frontend playbooks

Pick 1–3 files whose situation matches the task. File paths in this table are relative to this folder; paths inside playbooks are relative to `Playbooks/`. `planned` = not written yet: work without it and say so.

Example stack in every file: Next.js (App Router) + React + TypeScript + Tailwind + TanStack Query + react-hook-form + Zod. Other frameworks: same rules, adapt the API calls.

## Screens and data

| Situation | File | Status |
|---|---|---|
| A form: validation, server errors on fields, double submit, phone and money inputs, "unsaved changes" | `forms.md` | ✅ |
| Loading data, query keys, stale data after switching company or branch, refresh after save | `data-fetching.md` | ✅ |
| "Make it feel instant": like, toggle, drag, inline edit, and where instant is wrong | `optimistic-ui.md` | ✅ |
| Big table or list: filters, sort, pages, export, thousands of rows | `tables-large-data.md` | ✅ |
| Every list, page or widget: empty, loading, error, partial failure | `four-states.md` | ✅ |
| A server action or server component that reads or writes data; is it safe; passing data to client components; caching per tenant | `server-actions-rsc.md` | ✅ |
| Where to keep state: global store, Zustand, URL, persisted preferences, hydration mismatch | `client-state.md` | ✅ |
| Upload screen: progress, cancel, retry, resume big files, many files, previews | `file-upload-ui.md` | ✅ |
| Feed or list that loads more on scroll; Back loses position; duplicates | `infinite-lists.md` | ✅ |
| Screen that updates live (SSE/WebSocket), reconnects, kitchen or order status screens | `realtime-ui.md` | ✅ |
| Dashboard charts and KPI tiles in the browser: ranges, RTL axes, gaps, accessibility, heavy chart libs | `charts-dashboards-ui.md` | ✅ |
| Print button for an invoice, statement or label on A4 from the browser | `print-pages-web.md` | ✅ |
| Pay button, gateway redirect or 3-D Secure, return page, "paid but page says failed" | `payment-return-ui.md` | ✅ |
| A form split into steps with Next and Back, progress, resume | `wizards-multi-step.md` | ✅ |
| Search box with live results or an autocomplete picker | `search-as-you-type.md` | ✅ |
| Logged-in app feels slow: bundle, INP, waterfalls, blank page after deploy | `web-performance.md` | ✅ |
| Installable PWA, offline fallback, update prompt, queue writes while offline | `offline-pwa-web.md` | ✅ |

## Language, access, people

| Situation | File | Status |
|---|---|---|
| Arabic RTL, mirrored layout, numbers, dates, currency, mixed Arabic and English text | `rtl-i18n.md` | ✅ |
| Keyboard, screen readers, modals, focus, contrast, error announcement | `accessibility.md` | ✅ |
| Login screens, protected pages, token refresh, logout, hiding buttons by role | `auth-ui.md` | ✅ |
| A public page that should rank or preview well: metadata, canonical, sitemap, JSON-LD, hreflang, Core Web Vitals | `seo-technical.md` | ✅ |
