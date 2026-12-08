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
| History or activity tab on a record, project feed, customer timeline: day headers, relative times, load older | `activity-timeline-ui.md` | ✅ |
| The delivery address form: governorate then city pickers, building, floor, landmark, saved addresses at checkout, city not listed | `address-forms.md` | ✅ |
| Admin screens for a table: list, add, edit, delete, archive, two admins editing the same record, a twentieth resource like the first | `admin-crud-scaffold.md` | ✅ |
| Sending analytics events from the web app: page views, add to cart, batching, flush on close, consent, no personal data | `analytics-tracking-client.md` | ✅ |
| Arabic-Indic or Latin digits: one policy per tenant, identifiers in ASCII, normalising typed and pasted digits on client and server | `arabic-latin-numerals.md` | ✅ |
| Arabic text looks wrong: cut dots and tashkeel, letter spacing, fake bold, italic, sizes next to English, justified gaps, misaligned numbers | `arabic-typography-fonts.md` | ✅ |
| Scanning barcodes or QR from a web page: hardware scanner field, phone camera, Arabic keyboard layout, duplicates, untrusted QR content | `barcode-camera-scan-web.md` | ✅ |
| Checkboxes and an action bar on a list: select all matching, bulk archive or assign, show which items failed | `bulk-selection-actions.md` | ✅ |
| Calendar screen: day/week/month appointments, drag to reschedule, time zone and DST, doctors or rooms side by side | `calendar-scheduler-ui.md` | ✅ |
| Store cart: add to cart, badge, mini-cart, quantity steppers, removed or out-of-stock items, price shown from the server | `cart-ui.md` | ✅ |
| Chat screen between people: message list, composer, sending and failed bubbles, ordering, scroll, unread | `chat-ui.md` | ✅ |
| Checkout page: address, delivery, payment choice, summary from the server, place order once, price-changed and out-of-stock handling | `checkout-ui.md` | ✅ |
| A Ctrl+K command palette to jump to pages, find records or run actions; shortcut dead on Arabic keyboards; admin actions leaking | `command-palette.md` | ✅ |
| Comments under a task, order or ticket: composer, @mentions picker, edit, delete, rendering safely | `comments-ui.md` | ✅ |
| Organising the app's own UI components: primitives, shared composites, variants, wrapping Radix or shadcn | `component-library-structure.md` | ✅ |
| A cookie consent banner: nothing loads before the choice, equal accept and reject, recorded consent, settings link to withdraw | `cookie-consent-ui.md` | ✅ |
| Copy link and share buttons: clean URLs without tokens, links that grant nothing, external share tokens, clipboard on iPhone, copying raw values | `copy-share-links.md` | ✅ |
| Dashboard users can customise: add, remove, reorder and resize widgets, per-user layout, reset to default | `dashboard-widgets-layout.md` | ✅ |
| Date, date range and date-time fields: the date saves a day early, the time is an hour off, Arabic calendar, week starting Saturday | `date-time-pickers.md` | ✅ |
| Colours, fonts, spacing tokens in Tailwind: semantic names, Arabic fonts, tenant brand colour, logical utilities | `design-tokens-tailwind.md` | ✅ |
| Reorder a list by dragging: menu items, photos, questions, columns; phones scroll instead, keyboard users, order resets after refresh | `drag-and-drop.md` | ✅ |
| A value the browser needs differs per environment: API URL, public keys, DSN; NEXT_PUBLIC frozen at build; one build for staging and production | `env-config-client.md` | ✅ |
| The page goes white on an error, error.tsx and global-error, a widget crash takes down the dashboard, Retry does nothing | `error-boundaries.md` | ✅ |
| Sentry or GlitchTip in the browser: init, scrubbing, noise filters, source maps, replay, reporting from error boundaries | `error-reporting-client.md` | ✅ |
| Showing features by flag in the UI without flicker, refresh after kill switch, stable during a flow, never the only protection | `feature-flags-client.md` | ✅ |
| Show attachments without downloading: PDFs on Android, Word and Excel, Arabic CSV encoding, images and video, can a file run scripts | `file-previewers.md` | ✅ |
| Filter bar or panel whose state must survive reload, Back and shared links; presets, multi-select, chips | `filters-url-state.md` | ✅ |
| Crop an avatar or product photo, a gallery with a main image, reorder and alt text, lightbox, photos sideways or crashing on iPhone | `image-cropper-gallery.md` | ✅ |
| Screen to upload an Excel or CSV import with preview, row errors, confirm and progress; export button and download | `import-export-ui.md` | ✅ |
| Excel-like table where users edit cells in place, paste blocks, conflicts between editors | `inline-editing-grid.md` | ✅ |
| Kanban board: drag cards between columns, order that sticks, status columns, many users, keyboard and phone | `kanban-boards.md` | ✅ |
| Keyboard shortcuts for power users: N for new, Ctrl+S, sequences, help dialog, Arabic layout, not while typing | `keyboard-shortcuts.md` | ✅ |
| A campaign landing page: fast on mobile, lead form safe from bots, UTM attribution to the lead, WhatsApp button, pixel events after consent | `landing-pages.md` | ✅ |
| Arabic and English URLs (/ar, /en): first-visit redirect, language switcher to the same page, unknown locale, app pages behind login | `locale-routing.md` | ✅ |
| Map in the web app: pin picker, branches or drivers on a map, many points, keys, Arabic labels, list alternative | `maps-ui.md` | ✅ |
| Confirm before delete, edit forms in a popup, a detail view over the list that survives refresh and Back, lost input when a modal closes | `modals-dialogs.md` | ✅ |
| The app open in several tabs: a save in one shows in the others, one live connection per browser, logout and company switch everywhere | `multi-tab-sync.md` | ✅ |
| The app layout: sidebar, top bar, breadcrumbs, mobile drawer, badges; wrong item highlighted, sidebar flashes, staff see admin links | `navigation-shell.md` | ✅ |
| Organise a Next.js App Router project: where pages, server code, schemas and env go; a secret ended up in the browser bundle | `nextjs-app-router-structure.md` | ✅ |
| Bell icon with unread badge, notification dropdown or page, mark as read, badge wrong after switching company | `notification-centre-ui.md` | ✅ |
| Price, amount, quantity and percentage inputs: caret jumps, pasted Arabic amounts, wrong decimals, discount over 100%, live totals | `number-currency-inputs.md` | ✅ |
| First-run guidance: getting-started checklist, optional tour, what's new, sample data, seen state across devices | `onboarding-tours.md` | ✅ |
| Reading a long PDF inside the app: windowed pages, Arabic text and search, zoom on phones, page links, password PDFs | `pdf-viewer.md` | ✅ |
| Buttons, fields and columns that depend on the user's role, record state or plan; hidden vs disabled with a reason | `permission-aware-ui.md` | ✅ |
| The phone number field: Egyptian formats and Arabic digits, country picker, number reversed in Arabic forms, valid number rejected | `phone-input.md` | ✅ |
| Touch cashier screen: product tiles, order panel, keypad, barcode scanner, cash and change, PIN lock, manager approval | `pos-touch-ui.md` | ✅ |
| Storefront category page with filters and counts (brand, size, colour, price), mobile filter sheet, sort, SEO of filter URLs | `product-filters-ui.md` | ✅ |
| Screens that must work from phone to wide monitor: tables on phones, sidebar to drawer, no sideways scroll | `responsive-layouts.md` | ✅ |
| A formatted text editor in the browser: paste from Word, pasted images, hydration errors in Next.js, Arabic and English paragraphs, heavy bundle | `rich-text-editor.md` | ✅ |
| Writing or reviewing Next.js middleware that protects pages: matcher, redirects, API 401s, header bypass, is middleware enough | `route-protection-middleware.md` | ✅ |
| Idle or absolute session limits: warning countdown, stay signed in across tabs, background polling not extending, keeping typed input after expiry | `session-expiry-ui.md` | ✅ |
| Settings area: personal preferences, company settings, integration keys, danger zone, two admins editing | `settings-pages.md` | ✅ |
| The frontend needs typed API calls from the shared contracts: one fetch helper, runtime parsing, money and dates on the wire, new enum values | `shared-api-types.md` | ✅ |
| A sign-here pad: customer signs a contract, delivery or consent; bound to the exact document version; rotation, empty signatures, legal status | `signature-pad.md` | ✅ |
| Switch company or workspace for users in several tenants: clean switch, other tabs, deep links, removed access | `tenant-switcher.md` | ✅ |
| Add dark mode or a theme toggle without flash, readable in both themes, synced across devices | `theming-dark-mode.md` | ✅ |
| Show a message after save or delete, Undo, messages after a redirect, too many or vanishing toasts, toast vs inline vs banner | `toasts-feedback.md` | ✅ |
| Web app used with fingers: target size, right keyboard, gestures with button alternatives, double taps, iOS zoom | `touch-mobile-web.md` | ✅ |
| Wording of form and import error messages in Arabic: one catalog by code, plural forms, no raw server text | `validation-messages-arabic.md` | ✅ |
| The browser side of a WebSocket: reconnect policy, close codes, pending edits with acks, catch-up after reconnect, deploy restarts | `websocket-client.md` | ✅ |

## Language, access, people

| Situation | File | Status |
|---|---|---|
| Arabic RTL, mirrored layout, numbers, dates, currency, mixed Arabic and English text | `rtl-i18n.md` | ✅ |
| Keyboard, screen readers, modals, focus, contrast, error announcement | `accessibility.md` | ✅ |
| Login screens, protected pages, token refresh, logout, hiding buttons by role | `auth-ui.md` | ✅ |
| A public page that should rank or preview well: metadata, canonical, sitemap, JSON-LD, hreflang, Core Web Vitals | `seo-technical.md` | ✅ |
