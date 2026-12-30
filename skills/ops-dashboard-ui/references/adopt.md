# Converting a dashboard that already runs

Goal: the look and motion of the reference, with **every function, permission and API call the project has today**. The interface changes; the behaviour does not, apart from sign-out, and only with the owner's yes (step 3.6).

## 1. Check the ground

| Found | Do |
|---|---|
| React 18+ and Tailwind v4 | convert as below |
| React with Tailwind v3 or another CSS system | tell the owner: Tailwind v4 is needed first. Offer to upgrade, or to load the new styles only on converted routes |
| Next.js | works. Keep its router: replace `SmoothRouter` with the same `crossFade` around navigation (`useUnsavedChangesGuard` then has to be tied to that router too), and mark the kit's components `'use client'` |
| Vue, Angular, server-rendered pages | stop and ask. The files cannot be copied; it is a rebuild of the interface |

Run the project's own checks and tests first and write down the result. That is the baseline.

## 2. Inventory before touching anything

Write `.agents/plans/<slug>/inventory.md`, one row per item, read from the code and from the running app:

- every page, its route and who can open it;
- every button, menu item, bulk action, shortcut, and what it calls;
- every column, filter, sort and export;
- every form field with its validation and default;
- every state: empty, error, no permission, loading;
- every place that signs out or redirects to sign-in (interceptors, route guards, timers, socket handlers), and what a network error, a timeout and a 502 do today;
- what is saved per user, and where.

Show the owner the count and anything that looks unused. Nothing is dropped without a yes.

## 3. Bring the kit in beside the old interface

1. Copy `src/app`, `src/components`, `lib`, `hooks`, `preferences`, `context`, `index.css`, `vite-env.d.ts`, `public/mode.js` with its line in `index.html`, the `sonner/dist/styles.css` import of `main.tsx`, the plugin and `assetsInlineLimit` of `vite.config.ts`, and the locale keys. An app under a path also needs the `basename` that `main.tsx` gives `SmoothRouter`. Install the missing packages from the kit's `package.json`.
2. Name clashes (CSS variables, classes, component names): old and new styles must not load on the same page. Give the new shell its own layout route and stylesheet.
3. The project toggles `.dark`? The kit is dark by default and uses `.light`. Set both from one function until the old pages are gone.
4. Add the modules that match pages the project has: `node "<skill>/scripts/add-module.mjs" <project> <id>…`. They bring the look; the project's own data, rules and permissions replace the sample in their one data file (`references/modules.md`).
5. Point `lib/userStorage.ts` at the project's settings API if it has one.
6. Wire the HTTP client as in `references/patterns.md`, “Session and connection”. A sign-out the project has today without a reason on the closed list (a UI idle timer, a redirect on any error) goes to the owner as a question first: nothing is dropped without a yes.
7. **Replace the demo connection, or the probe never fails.** In `src/main.tsx` delete the `./app/mockServer` import and the `startDemoConnection();` line, and give `watchConnection` the real probe in place of `probeServer`. Delete `src/app/mockServer.ts` and every `answer(…)` call in the `mockApi.ts` files. With the `access` module, `Gate.tsx` calls `probeServer()` in `send`: replace it with the real sign-in call and keep the “server could not be reached” line.

## 4. Page by page

Shell first, then the most used list, then the rest. For each page:

1. Copy the nearest kit page. Keep the project's hooks and API calls; map their data to the kit's props. Server-side lists use `remote` on `SmartTable`.
2. Tick each inventory row of the page. A row you cannot place goes to the owner as a question.
3. Run the project's tests and the Finish steps in `SKILL.md`.
4. Remove the old page and its now unused files in the same change.

One page per PR when the project ships while you work. Old and new pages share the new shell, so the app never looks half done.

## 5. Close

Every inventory row is ticked or approved as dropped, the baseline tests still pass, the audit and motion checks are clean, and `HANDOFF.md` is generated.
