# Accessibility tests

- **Situation:** proving a screen meets WCAG for a client or tender, axe in CI, keyboard-only and screen-reader checks, "the modal traps focus?", Arabic RTL focus order, a government or bank client asking for an accessibility report, a regression where a button lost its label.
- **Skip when:** there is no UI. What to build (labels, focus, contrast, dialogs): `frontend/accessibility.md`; this file is how to prove it and keep it.
- **Decision:** accessibility is tested in three layers: lint rules on every commit (`eslint-plugin-jsx-a11y`), automated `axe` scans in Playwright of each key route in `ar` and `en` and in each interactive state (form errors shown, dialog open, menu expanded) failing on any WCAG 2.2 A/AA violation, and scripted keyboard journeys that assert focus order, trap and return; a manual screen-reader pass with NVDA or VoiceOver in Arabic covers the main flows before each release, because automated rules catch only part of the problems. A client's stricter standard wins.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any public UI: lint rules, one `axe` scan per key route, keyboard pass of sign-in and the main form |
| Standard | Customer-facing product or a client asking for WCAG: scans per state and locale in CI, keyboard journeys for dialogs and forms |
| Advanced | Government, bank or tender requirement: manual screen-reader script per release, accessibility statement backed by the test report |

## Rules

### Minimum — always, never cut

- `eslint-plugin-jsx-a11y` (recommended config) runs in CI; a disabled rule needs a reason on that line.
- `axe` runs with tags `wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`, `wcag22aa` on every key route; any violation fails the test, with the rule id, the selector and the help URL in the failure message.
- A known violation from code we do not control (a payment iframe, a chat widget) is excluded by selector with an issue link and a date; never by turning a rule off for the whole app.
- Sign-in and the main money form are walked with the keyboard only in a test: every control reachable by Tab, activated by Enter or Space, focus always visible.
- Accessible names and live regions never carry secrets: an OTP, password, API key or full card number is never in an `aria-label`, `title` or announced status text.

### Standard — adds

- Scans run per state, not only on page load: after a failed submit (errors visible), with each dialog open, with menus and comboboxes expanded, in empty and error states.
- Each scan runs twice, `locale: "ar-EG"` with `dir="rtl"` and `en-US`; both themes where the product ships dark mode (contrast is checked per theme).
- Keyboard journeys assert: Tab order follows the visual order (right to left in Arabic), Escape closes the top dialog only, focus returns to the element that opened it, focus moves to the first invalid field after a failed submit.
- Live regions are asserted: the toast container with `role="status"` exists before its text changes, and the success text appears in it.
- New key routes get a scan in the same PR that adds them; the list of scanned routes is a reviewed file.

### Advanced — adds

- A written screen-reader script (NVDA + Firefox on Windows, VoiceOver + Safari on iOS, TalkBack on Android) run in Arabic and English before each release; findings are issues with WCAG criteria numbers.
- The accessibility statement lists the standard, the test date, the tools and known exceptions with dates.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Icon-only "delete" button without a label | `axe` `button-name` violation fails the route test; lint flags it earlier when the element is a known pattern |
| Errors shown only by red borders | The post-submit scan passes only if each field has `aria-invalid` and a described error text; the keyboard test finds focus on the first invalid field |
| Dialog opened from a menu item that then unmounts | Escape closes the dialog and focus lands on the menu trigger, never on `<body>` |
| Arabic form: Tab from the first field | Focus moves to the field visually to its left or below, per RTL reading order; the journey test lists the expected names in order |
| Dark theme with muted grey text | `color-contrast` violation in the dark-theme scan only; fixed in tokens, not per page |
| Third-party payment iframe has violations | Excluded by its selector with an issue link; our own labels around it are still scanned |
| Attacker-relevant / privacy: OTP field announces "Code 482913 entered" in a live region | Test reads every live region's text after entering the code and asserts the code is absent |
| Toast that disappears after 3 s | Fails: the test asserts the text is announced in `role="status"` and is still visible after 5 s (`page.clock.runFor(5_000)`); errors stay until dismissed |
| Data at 100×: 20 key routes × 2 locales × 4 states | 160 scans, about 1 s each, in 4 parallel workers finish in about 2 minutes; lists are seeded with 20 rows, never thousands, since one row template shows every violation |
| Twice / parallel: Enter pressed twice on "Pay" | One request leaves; the button is `aria-busy` with its state announced |

## Example — Standard, Playwright + axe

```ts
import { test, expect, type Page } from "@playwright/test"
import AxeBuilder from "@axe-core/playwright"

const WCAG = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]

async function ExpectNoViolations(page: Page) {
  const Result = await new AxeBuilder({ page }).withTags(WCAG).exclude("#paymob-iframe").analyze()
  const Lines = Result.violations.map((V) => `${V.id}: ${V.nodes.map((N) => N.target.join(" ")).join(", ")} (${V.helpUrl})`)
  expect(Lines).toEqual([])
}

for (const Locale of ["ar-EG", "en-US"] as const) {
  test.describe(`checkout a11y ${Locale}`, () => {
    test.use({ locale: Locale, storageState: "Test/E2E/.auth/customer.json" })

    test("page, error state and dialog have no WCAG violations", async ({ page }) => {
      await page.goto("/checkout")
      await ExpectNoViolations(page)
      await page.getByRole("button", { name: /ادفع|Pay/ }).click()
      await expect(page.getByRole("textbox", { name: /رقم الموبايل|Mobile number/ })).toBeFocused()
      await ExpectNoViolations(page)
      const Trigger = page.getByRole("button", { name: /تغيير العنوان|Change address/ })
      await Trigger.click()
      await expect(page.getByRole("dialog")).toBeVisible()
      await ExpectNoViolations(page)
      await page.keyboard.press("Escape")
      await expect(page.getByRole("dialog")).toBeHidden()
      await expect(Trigger).toBeFocused()
    })
  })
}
```

The excluded selector is the provider's iframe, tracked by an issue; everything around it is scanned. The first `Pay` click submits an empty form, so the assertion checks focus moved to the first invalid field.

Other stacks: `vitest-axe` or `jest-axe` for component-level scans; Pa11y CI or Lighthouse CI for route lists without Playwright; Flutter `meetsGuideline(textContrastGuideline)` and React Native `@testing-library/react-native` role queries for mobile.

## Verify

- [ ] `[M]` Removing an `aria-label` from an icon button in a test branch fails CI with `button-name`.
- [ ] `[M]` `grep -rn "eslint-disable.*jsx-a11y" Src` shows only lines with a reason.
- [ ] `[S]` Each key route has scans in `ar` and `en` and in its error and dialog states.
- [ ] `[S]` The dialog journey asserts focus return to its trigger.
- [ ] `[A]` The last release has a completed screen-reader script with dated findings.

## Pitfalls

- **One scan on page load only** → errors, dialogs and menus never scanned → scan each state.
- **`disableRules(["color-contrast"])` to get green** → the most common real failure hidden → fix tokens, exclude only third-party selectors.
- **"axe passes, so we are WCAG compliant"** → focus order, meaning and announcements untested → keyboard journeys and a manual pass.
- **Testing only English** → RTL focus order and Arabic labels broken → both locales.

## Related

`frontend/accessibility.md` · `quality/testability/e2e.md` · `quality/testability/component-tests-frontend.md` · `quality/testability/visual-regression.md` · `frontend/rtl-i18n.md` · `frontend/forms.md`
