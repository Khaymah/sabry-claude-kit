# Design tokens in Tailwind

- **Situation:** setting up or cleaning up colours, fonts, spacing and radii in a Tailwind project: "every page uses a different grey", "change the brand colour everywhere", "match the Figma variables", the client's colours per tenant, Arabic font setup, "`ml-4` breaks in Arabic", "my dynamic class does not work", "`cn()` drops one of my classes".
- **Skip when:** the project uses a component kit whose theme already holds every token and no custom styling is added.
- **Decision:** one CSS file holds the tokens in two layers: a primitive palette and semantic tokens (`surface`, `fg`, `muted`, `primary`, `danger`, `border`, `ring`) exposed to Tailwind v4 with `@theme inline` over CSS variables; the default colour palette is removed (`--color-*: initial`) so raw colours cannot be used; components use only semantic utilities and logical (start/end) spacing. Runtime changes (dark mode, tenant brand) only change variable values. The project's token names and Tailwind version win over the defaults below (a v3 project keeps its `tailwind.config`); AA contrast, logical properties and validated tenant values stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One brand, light theme, a small app |
| Standard | Dark mode, several developers, Arabic and English, a component library |
| Advanced | Per-tenant branding, tokens synced from Figma, several products sharing tokens |

## Rules

### Minimum — always, never cut

- Tokens live in one file (`Styles/Globals.css` or the project's equivalent); components never contain hex values, `rgb()` or arbitrary colours (`bg-[#7566A0]`).
- Semantic names describe the role, not the colour: `bg-surface`, `text-muted`, `bg-danger`, never `bg-purple-dark`.
- Spacing and position use logical utilities only: `ms-*`/`me-*`, `ps-*`/`pe-*`, `start-*`/`end-*`, `text-start`/`text-end`, `border-s`/`border-e`, `rounded-s-*`/`rounded-e-*`. No `ml-`, `mr-`, `pl-`, `pr-`, `left-`, `right-`, `text-left` (`frontend/rtl-i18n.md`).
- Never build class names from strings (`` `bg-${Tone}` ``): Tailwind only generates classes it finds whole in the source. Map values to full class strings.
- Tenant-provided colours are validated on the server as `#RRGGBB` and set as one variable (`--primary`) on `<html>` at server render; never raw CSS from the tenant.

### Standard — adds

- Clear the default palette inside `@theme` (`--color-*: initial;`) and define only the tokens the design uses, so `bg-gray-900` fails to exist rather than slipping in.
- Each semantic colour has a matching foreground (`primary` / `primary-fg`, `danger` / `danger-fg`) and every pair is checked for 4.5:1 text and 3:1 UI contrast in each theme (`frontend/theming-dark-mode.md`).
- Fonts: load the Arabic and Latin fonts with `next/font` (subsets `arabic` and `latin`, `display: "swap"`), expose them as CSS variables and map `--font-sans` to them in `@theme inline`; one font stack for both scripts so mixed text does not jump.
- Type scale as named tokens (`text-body`, `text-caption`, `text-title`) with their line heights; Arabic needs taller line height than Latin (about 1.6 for body).
- `cn()` is `clsx` plus `tailwind-merge`; custom text-size names are registered with `extendTailwindMerge` so `text-body` and `text-fg` are not treated as the same group.
- A lint or CI grep fails on raw colours, arbitrary colour values and physical direction utilities.

### Advanced — adds

- Tokens exported from Figma variables as JSON and turned into the CSS file by a script in CI; the CSS file is generated, never hand-edited.
- Shared tokens for several apps live in one package (`architecture/shared-packages.md`) that exports the CSS file; apps import it, never copy it.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Developer writes `bg-gray-100` after the palette was cleared | No class is generated; the review grep fails; the semantic token is used instead |
| Tenant saves brand colour `red; background:url(https://evil.test/x)` | Server refuses (`400 VALIDATION_FAILED`, `Details` on `PrimaryColour`); only `#RRGGBB` is ever written into the variable |
| Tenant colour `#FFFF00` on a white surface | Contrast below 3:1 refused on save, or a darker variant stored for UI use (`domains/saas/white-label.md`) |
| Component uses `` `text-${Status}-600` `` | Class missing in production CSS; replaced by a map `{ Paid: "text-success", Failed: "text-danger" }` |
| `cn("text-body", "text-fg")` drops `text-body` | `extendTailwindMerge` registers `body` in the `text` size group; both classes kept |
| Arabic page with `ml-4` on an icon | Icon spacing on the wrong side; replaced by `me-4`, which flips with `dir` |
| A semantic token defined in light but missing in dark | A token test lists every `--color-*` and fails when a theme lacks one |
| Data at 100×: 300 components, 40 arbitrary values added over a year | CSS grows and values drift; the grep blocks new arbitrary values; recurring ones become tokens |
| Twice / parallel: two developers add `--color-accent` with different meanings | Tokens change only in the one file through review; a duplicate name is a merge conflict, not two meanings |
| Two tenants rendered by the same server process | The brand variable is set per request in the HTML of each response; no global mutable theme on the server |

## Example — Standard, Tailwind v4 + Next.js

```css
@import "tailwindcss";

@theme {
  --color-*: initial;
  --color-white: #fff;
  --color-transparent: transparent;
  --text-body: 1rem;
  --text-body--line-height: 1.6;
  --text-caption: 0.875rem;
  --text-caption--line-height: 1.5;
  --radius-card: 0.75rem;
}

@theme inline {
  --font-sans: var(--font-arabic), var(--font-latin), system-ui, sans-serif;
  --color-surface: var(--surface);
  --color-fg: var(--fg);
  --color-muted: var(--muted);
  --color-primary: var(--primary);
  --color-primary-fg: var(--primary-fg);
  --color-danger: var(--danger);
  --color-danger-fg: var(--danger-fg);
  --color-success: var(--success);
  --color-success-fg: var(--success-fg);
  --color-border: var(--border);
  --color-ring: var(--ring);
}
```

```tsx
import { IBM_Plex_Sans_Arabic, Inter } from "next/font/google"
import { clsx, type ClassValue } from "clsx"
import { extendTailwindMerge } from "tailwind-merge"

export const Arabic = IBM_Plex_Sans_Arabic({ subsets: ["arabic"], weight: ["400", "500", "700"], variable: "--font-arabic", display: "swap" })
export const Latin = Inter({ subsets: ["latin"], variable: "--font-latin", display: "swap" })

const Merge = extendTailwindMerge({ extend: { theme: { text: ["body", "caption"] } } })
export const cn = (...Values: ClassValue[]) => Merge(clsx(Values))

export const StatusTone = { Paid: "bg-success text-success-fg", Failed: "bg-danger text-danger-fg", Pending: "bg-surface text-muted" } as const
```

The layout adds `${Arabic.variable} ${Latin.variable}` to `<html>`; the variable values per theme live in `frontend/theming-dark-mode.md`, and a tenant's validated `--primary` is set in the `style` of `<html>` by the server. Other stacks: Tailwind v3 keeps the same semantic names in `theme.extend.colors` pointing at `var(--…)`.

## Verify

- [ ] `[M]` `grep -rE "(bg|text|border)-\[#|\b(ml|mr|pl|pr)-[0-9]|\btext-(left|right)\b" src` returns nothing.
- [ ] `[M]` A tenant colour with anything but `#RRGGBB` is refused by the API.
- [ ] `[S]` Every semantic pair passes AA in both themes (token contrast test).
- [ ] `[S]` Arabic and Latin text in one line share the baseline and size without a jump on font load.
- [ ] `[A]` Changing a Figma variable and running the export updates the CSS file in CI.

## Pitfalls

- **Hex values in components** → a brand change needs a search-and-replace across the app → semantic tokens.
- **Interpolated class names** → missing styles only in production → full class maps.
- **Physical direction utilities** → broken Arabic layout → logical utilities.
- **Tenant CSS pasted into a `<style>` tag** → CSS injection and data exfiltration → one validated variable.
- **`tailwind-merge` unaware of custom sizes** → silently dropped classes → `extendTailwindMerge`.

## Related

`frontend/theming-dark-mode.md` · `frontend/rtl-i18n.md` · `frontend/accessibility.md` · `domains/saas/white-label.md` · `architecture/shared-packages.md` · `Stacks/NextJS.md` §Styling
