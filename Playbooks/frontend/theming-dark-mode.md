# Theming and dark mode

- **Situation:** "add dark mode", a light/dark/system toggle, "the page flashes white before going dark", "dark mode looks wrong in the date picker and scrollbars", text unreadable in dark mode, the logo invisible on a dark background, the client's brand colour in dark mode, "the theme resets on my other device".
- **Skip when:** the product ships one theme and nobody asked for another.
- **Decision:** components use semantic colour tokens (`bg-surface`, `text-fg`) whose values switch with a `data-theme` attribute on `<html>`, never paired `dark:` classes on every element; the choice is `light`, `dark` or `system`, saved as the user's `Theme` preference (`backend/workflows/user-preferences-settings.md`) and mirrored in a plain cookie so the server renders the right attribute on the first paint; `system` is resolved by CSS `prefers-color-scheme`, so it needs no script. Both themes meet WCAG AA contrast. The project's theme mechanism and token names win over the defaults below; contrast in both themes and no flash of the wrong theme stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Light only, but built on tokens so dark can be added |
| Standard | Light, dark and system with no flash, synced across devices |
| Advanced | Per-tenant brand colours in both themes, high-contrast theme, several brand themes |

## Rules

### Minimum — always, never cut

- No raw colours in components (`bg-white`, `text-gray-900`, `#1f2937`); only semantic tokens from `frontend/design-tokens-tailwind.md`.
- Text contrast at least 4.5:1 and UI parts 3:1 in every theme, checked on real pairs (muted text on surface, primary on surface, error text on its background) (`frontend/accessibility.md`).
- Set `color-scheme` per theme so native controls, scrollbars and autofill follow the theme.
- The theme value from a cookie or the API is parsed against the enum; anything else is `system`. It is never interpolated into HTML or CSS unparsed.

### Standard — adds

- Server render: read the `Theme` cookie in the root layout and set `data-theme` on `<html>`, so the first paint is right. Statically rendered public pages cannot read cookies: they default to `system` (CSS only) or use a tiny inline script in `<head>` that sets the attribute before paint, with `suppressHydrationWarning` on `<html>`.
- Toggle: set `document.documentElement.dataset.theme` at once, write the cookie (`Path=/; Max-Age=31536000; SameSite=Lax`, not sensitive, so not `httpOnly`), and `PATCH /me/preferences { Theme }`; on sign-in on another device the server writes the cookie from the stored preference.
- The toggle is a radio group or a menu with three named options, not an icon that cycles silently; its state is announced.
- Images and logos that disappear on dark get a dark variant switched by the same attribute (two `<img>` with `hidden` by theme, or a `currentColor` SVG); charts and maps read their colours from the same tokens (`frontend/charts-dashboards-ui.md`).
- Elevation in dark mode uses lighter surfaces and borders, not shadows alone (shadows vanish on dark).
- Print is always light (`frontend/print-pages-web.md`); emails and PDFs ignore the screen theme.

### Advanced — adds

- Tenant brand colours are validated on save for contrast against both theme surfaces; the server stores a dark variant (given or derived) and rejects pairs below 3:1 for UI parts (`domains/saas/white-label.md`).
- A high-contrast theme is another `data-theme` value with the same tokens; `forced-colors: active` keeps focus rings and borders visible.

## Edge cases

| Case | Expected behaviour |
|---|---|
| First visit, no cookie, OS set to dark | `data-theme="system"`; CSS media query paints dark on the first frame; no flash |
| User picks dark on the laptop, opens the app on the phone | Phone gets dark after sign-in (server writes the cookie from the preference) |
| Cookie edited to `Theme=<script>alert(1)</script>` | Parsed as invalid → `system`; nothing injected |
| Static marketing page with the root layout reading cookies | Not allowed: it would make every page dynamic; the static page uses `system` or the pre-paint script |
| Muted grey text on the dark surface measures 3.2:1 | Fails the check; the muted token's dark value is raised to at least 4.5:1 |
| Native `<input type="date">` and scrollbars in dark | Follow the theme through `color-scheme`; no white boxes |
| Tenant's brand colour is dark navy on a dark surface | Dark variant used; a pair below 3:1 is refused when the tenant saves it |
| User prints an invoice while in dark mode | Print stylesheet forces light tokens |
| Twice / parallel: toggle clicked rapidly, or two devices change it at once | Attribute follows the last click; per-key preference write, last write wins; the other device picks it up at its next sign-in, when the server rewrites the cookie |
| Data at 100×: a table with 2,000 visible cells when the theme changes | Only the attribute on `<html>` changes; CSS variables restyle without a React re-render |
| A third-party widget (chat, map) has no dark mode | Wrapped on a token-coloured surface; its own theme option set if it has one; never inverted with `filter: invert` |

## Example — Standard, Next.js App Router + Tailwind v4

```css
@import "tailwindcss";

@theme inline {
  --color-surface: var(--surface);
  --color-surface-raised: var(--surface-raised);
  --color-fg: var(--fg);
  --color-muted: var(--muted);
  --color-primary: var(--primary);
  --color-border: var(--border);
  --color-control-border: var(--control-border);
}

:root {
  color-scheme: light;
  --surface: oklch(0.99 0 0);
  --surface-raised: oklch(1 0 0);
  --fg: oklch(0.22 0.02 280);
  --muted: oklch(0.48 0.02 280);
  --primary: oklch(0.52 0.09 290);
  --border: oklch(0.88 0.01 280);
  --control-border: oklch(0.62 0.02 280);
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --surface: oklch(0.18 0.01 280);
    --surface-raised: oklch(0.23 0.01 280);
    --fg: oklch(0.95 0.01 280);
    --muted: oklch(0.75 0.02 280);
    --primary: oklch(0.75 0.09 290);
    --border: oklch(0.34 0.01 280);
    --control-border: oklch(0.55 0.02 280);
  }
}

:root[data-theme="dark"] {
  color-scheme: dark;
  --surface: oklch(0.18 0.01 280);
  --surface-raised: oklch(0.23 0.01 280);
  --fg: oklch(0.95 0.01 280);
  --muted: oklch(0.75 0.02 280);
  --primary: oklch(0.75 0.09 290);
  --border: oklch(0.34 0.01 280);
  --control-border: oklch(0.55 0.02 280);
}
```

```tsx
import { cookies } from "next/headers"

const Themes = ["light", "dark", "system"] as const
type TTheme = (typeof Themes)[number]

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const Raw = (await cookies()).get("Theme")?.value
  const Theme: TTheme = Themes.includes(Raw as TTheme) ? (Raw as TTheme) : "system"
  return (
    <html lang="ar" dir="rtl" data-theme={Theme}>
      <body className="bg-surface text-fg">{children}</body>
    </html>
  )
}
```

`border` is for decorative dividers; input and control outlines use `control-border`, which reaches 3:1 on both surfaces in both themes. The dark values appear twice (system and explicit) on purpose; a build step or a shared partial can generate them from one list. Other stacks: `next-themes` gives the same attribute switch with its own pre-paint script; keep semantic tokens either way.

## Verify

- [ ] `[M]` No raw colour classes in components (`grep -rE "bg-(white|black|gray-)" src`).
- [ ] `[M]` Contrast of text and UI pairs passes AA in both themes (axe or a token contrast test).
- [ ] `[S]` Hard reload in dark mode with throttled CPU shows no white flash.
- [ ] `[S]` Theme chosen on one device appears on another after sign-in.
- [ ] `[S]` Date inputs and scrollbars match the theme.
- [ ] `[A]` A tenant brand colour failing 3:1 on the dark surface is refused on save.

## Pitfalls

- **`dark:` pairs on every element** → missed elements stay light, hard to add a third theme → semantic tokens.
- **Theme only in `localStorage`** → flash of the wrong theme on every load → cookie read on the server.
- **Reading cookies in a layout shared with static pages** → the whole site turns dynamic → separate layouts or the pre-paint script.
- **`filter: invert(1)` for dark mode** → photos and brand colours inverted → tokens.
- **Contrast checked in light only** → unreadable muted text in dark → test both.

## Related

`frontend/design-tokens-tailwind.md` · `frontend/accessibility.md` · `frontend/client-state.md` · `backend/workflows/user-preferences-settings.md` · `domains/saas/white-label.md` · `frontend/print-pages-web.md`
