# Component library structure

- **Situation:** organising the app's own UI components: "we have five different buttons", setting up shadcn/ui, where a shared `MoneyInput` or `DataTable` goes, variants and sizes, "the dialog behaves differently on every page", upgrading Radix, a UI package shared by the web and admin apps, "should this component fetch its data". Where routes and features live: `frontend/nextjs-app-router-structure.md`.
- **Skip when:** a throwaway prototype styled with a ready kit and no shared components.
- **Decision:** three tiers with one-way imports: `src/components/ui` holds primitives (owned shadcn/ui copies over Radix or React Aria, styled only with tokens, no data, no business words), `src/components/common` holds shared composites built from primitives (`AmountInput`, `PhoneInput`, `DataTable`, `EmptyState`, `ConfirmDialog`), and `src/features/<Feature>/components` holds feature UI that may fetch and know permissions; one component per concept with variants through `cva`, and the headless library is imported only inside `ui`. The project's folder names, kit and variant tool win over the defaults below; accessibility built into primitives and no data or permission logic in `ui` stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One app, a handful of shared components |
| Standard | Several developers, a design system, Arabic and English, many forms and tables |
| Advanced | A UI package shared by several apps, documented components, visual regression tests |

## Rules

### Minimum — always, never cut

- Imports go one way: features → common → ui. A primitive never imports from `common` or a feature, never calls `fetch`, never reads the session.
- One component per concept: one `Button`, one `Dialog`, one `Input`. A new look is a variant, not a new component.
- Primitives carry accessibility once for everyone: native element first, label association, visible focus ring (`focus-visible:ring-2 ring-ring`), keyboard behaviour from the headless library (`frontend/accessibility.md`).
- No user-visible strings inside primitives; text comes through props from the message catalog (`frontend/rtl-i18n.md`).
- Components accept the native props of their root element and a `className` merged with `cn()` (`frontend/design-tokens-tailwind.md`), so callers never fork a component to add an attribute.
- Rendering HTML from data happens in one sanitising component only (`security/xss-user-content.md`); no other component takes raw HTML.

### Standard — adds

- Variants and sizes through `cva` with named options (`Variant: "primary" | "secondary" | "danger" | "ghost"`, `Size: "sm" | "md" | "lg"`), defaults set, no boolean soup (`IsRed`, `IsBig`).
- Lint bans importing `@radix-ui/*`, `radix-ui`, `react-aria-components` or `vaul` outside `src/components/ui` (`no-restricted-imports`), so a library change touches one folder.
- `"use client"` only on primitives that need state or events (`Dialog`, `Select`); presentational ones (`Badge`, `Card`) stay server-compatible.
- No barrel `index.ts` for `ui`; import each file (`@/components/ui/Button`), so one import never pulls every primitive into a route.
- Shared composites encode the project's formats once: money and quantity inputs (`frontend/number-currency-inputs.md`), `PhoneInput` (`frontend/phone-input.md`), date pickers in the tenant zone (`frontend/date-time-pickers.md`), `EmptyState` and `ErrorState` (`frontend/four-states.md`).
- Directional icons (arrows, chevrons, "back") mirror in RTL (`rtl:-scale-x-100`); icons that are not directional (check, search, clock) never mirror.
- shadcn/ui files are owned code: record the source version in the folder README, and update by diffing, not by overwriting local fixes.
- `Button` has a `Loading` state that sets `disabled` and `aria-busy` and keeps its width.

### Advanced — adds

- A shared `ui` package (`architecture/shared-packages.md`) with its own tokens CSS; apps never copy components from each other.
- Each primitive has a story or a demo page with every variant in Arabic and English, light and dark, plus a behaviour test (keyboard, focus return).

## Edge cases

| Case | Expected behaviour |
|---|---|
| A feature imports `@radix-ui/react-dialog` directly to build its own modal | Lint fails; the feature uses `ui/Dialog` or adds a variant there |
| Two teams add `PrimaryButton` and `ActionButton` with different paddings | Review rejects; both become `Button` variants; the old ones are replaced in one change |
| `ui/Select` starts calling `/api/branches` | Not allowed; a `common/BranchSelect` or a feature component fetches and passes options |
| A link component gets `Href` from user data (`javascript:alert(1)`) | The wrapper allows only relative paths and `https:`; anything else renders as plain text (`security/open-redirect.md`) |
| Caller passes `className="bg-danger"` to a primary `Button` | `cn()` merges and the caller's class wins; no duplicate conflicting classes in the DOM |
| Server component passes an `onClick` to a `ui` component | Build error (functions cannot cross to client); the handler lives in a client composite |
| Arabic page with a "Next" chevron | Mirrors to point left; the check icon does not mirror |
| Data at 100×: 500 table rows each with a row-actions menu | The menu content mounts only when opened; rows render a lightweight trigger; route JS does not grow with rows |
| Twice / parallel: user double-clicks a `Button` that saves | `Loading` disables it on the first click; the form guard also ignores the second (`frontend/forms.md`) |
| Radix major upgrade | Changes stay inside `src/components/ui`; feature code compiles unchanged |
| Barrel `components/ui/index.ts` added | Rejected; the bundle check shows the route pulled every primitive |

## Example — Standard, React 19 + Tailwind + cva

```tsx
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/cn"

const ButtonStyles = cva(
  "inline-flex items-center justify-center gap-2 rounded-md font-medium focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60",
  {
    variants: {
      Variant: { primary: "bg-primary text-primary-fg", secondary: "bg-surface text-fg border border-border", danger: "bg-danger text-danger-fg", ghost: "text-fg" },
      Size: { sm: "h-9 px-3 text-caption", md: "h-11 px-4 text-body", lg: "h-12 px-6 text-body" },
    },
    defaultVariants: { Variant: "primary", Size: "md" },
  },
)

type TButtonProps = React.ComponentProps<"button"> & VariantProps<typeof ButtonStyles> & { Loading?: boolean }

export function Button({ Variant, Size, Loading = false, className, disabled, children, type = "button", ...Rest }: TButtonProps) {
  return (
    <button type={type} className={cn(ButtonStyles({ Variant, Size }), className)} disabled={disabled || Loading} aria-busy={Loading || undefined} {...Rest}>
      {Loading && <Spinner aria-hidden="true" className="size-4 animate-spin" />}
      {children}
    </button>
  )
}
```

```js
export default [
  { rules: { "no-restricted-imports": ["error", { patterns: [{ group: ["@radix-ui/*", "radix-ui", "react-aria-components", "vaul"], message: "Use src/components/ui" }] }] } },
  { files: ["src/components/ui/**"], rules: { "no-restricted-imports": "off" } },
]
```

The lint block is ESLint flat config (`eslint.config.js`); merge it into the project's own. `outline-hidden` (Tailwind v4) keeps an outline in Windows high-contrast mode, where the ring is not drawn. React 19 passes `ref` as a normal prop, so `React.ComponentProps<"button">` includes it and `forwardRef` is not needed. `type="button"` by default stops accidental form submits. Other stacks: Vue keeps the same tiers with `components/ui` and `class-variance-authority`; Angular uses a `ui` library with the CDK.

## Verify

- [ ] `[M]` `grep -rn "fetch\|useQuery" src/components/ui` returns nothing.
- [ ] `[M]` Every primitive is usable with the keyboard and shows a focus ring.
- [ ] `[S]` Lint fails when a feature imports a headless library directly.
- [ ] `[S]` Directional icons mirror in Arabic; others do not.
- [ ] `[A]` Each primitive has a story in both languages and themes and a keyboard test.

## Pitfalls

- **A new component for each look** → five buttons drift apart → variants.
- **Data fetching in primitives** → reuse impossible, hidden requests → fetch in features.
- **Headless library imported everywhere** → upgrades touch the whole app → wrap once in `ui`.
- **Barrel files** → every route ships every primitive → direct imports.
- **Mirroring every icon in RTL** → check marks and logos flipped → mirror only directional ones.

## Related

`frontend/nextjs-app-router-structure.md` · `frontend/design-tokens-tailwind.md` · `frontend/accessibility.md` · `frontend/rtl-i18n.md` · `architecture/shared-packages.md` · `frontend/forms.md`
