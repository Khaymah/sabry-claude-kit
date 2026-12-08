# Visual regression tests

- **Situation:** "a CSS change broke the invoice page and nobody noticed", screenshot comparison, Playwright `toHaveScreenshot`, RTL layout breaking after a component update, dark mode regressions, the print layout of invoices and receipts, a design system upgrade.
- **Skip when:** a prototype whose design still changes daily, or behaviour that a role-based assertion can check (`quality/testability/component-tests-frontend.md`, `quality/testability/e2e.md`).
- **Decision:** a small, named set of key screens (5–20) is screenshot-compared with Playwright `toHaveScreenshot` against committed baselines, rendered from seeded synthetic data with a frozen clock, self-hosted fonts and animations off, in Arabic RTL and English LTR, on the one CI Linux image that also produces every baseline; a diff fails the PR, and baselines change only through a CI update job whose images are reviewed in the PR. The project's existing visual tool (Chromatic, Percy) wins where it is already in use.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Not required; print layouts checked by hand before release. Any screenshot test that exists follows the Minimum rules |
| Standard | Customer-facing app with RTL: key screens and printed documents in `ar` and `en` |
| Advanced | Design system shared by several apps: every component state in both directions and themes |

## Rules

### Minimum — always, never cut

- Screenshots use synthetic data from factories and seed routes only; no real customer names, phones, national ids or amounts ever enter a committed baseline or a CI artifact.
- The time is frozen (`page.clock.setFixedTime`) and data is seeded per test, so dates, "2 minutes ago" and counters are stable; masking hides only what cannot be seeded (maps, third-party embeds).
- Fonts are self-hosted files served by the app; the test waits for `document.fonts.ready` before the screenshot, so Arabic never renders in a fallback font.

### Standard — adds

- Baselines are generated only by CI (a manual `visual-update` job running `playwright test --grep @visual --update-snapshots` and committing to the PR branch); a baseline made on a laptop is rejected by review because the platform suffix and anti-aliasing differ.
- Each key screen is shot in `ar` (`dir="rtl"`) and `en`, at one mobile (390×844) and one desktop (1366×768) viewport; dark mode only where the product ships it.
- Threshold: `maxDiffPixelRatio: 0.01` unless the project has its own; a higher threshold on one screen needs a reason in the test.
- Printed documents (invoice, receipt, label) are screenshot with `page.emulateMedia({ media: "print" })`, and the PDF output keeps its own golden of the HTML (`quality/testability/golden-snapshot-tests.md`).
- Visual tests are tagged `@visual` and run in their own CI job, after the functional E2E, sharded if they pass 3 minutes.
- Diff images uploaded from CI are kept 7 days and visible only to the repository's members.

### Advanced — adds

- Every component state (default, hover, focus-visible, disabled, error, loading) in both directions and both themes, from a story harness.
- Long Arabic and long English strings (maximum field lengths) in one variant per screen, to catch overflow and truncation.

## Edge cases

| Case | Expected behaviour |
|---|---|
| A padding change flips an icon to the wrong side in RTL | The `ar` screenshot differs; the PR fails until fixed or the new baseline is approved |
| Clock shows "today" or a countdown | `page.clock.setFixedTime("2026-03-15T10:00:00Z")` before navigation; stable pixels |
| Arabic web font loads late | Screenshot taken after `document.fonts.ready`; no fallback-font diffs |
| Developer on macOS runs `--update-snapshots` | Produces `-darwin` files the CI ignores; review rejects them; baselines come from the CI job |
| A third-party chat widget or map | Blocked by route interception or masked with `mask: [locator]`; never left to change pixels |
| Attacker-relevant / privacy: a test seeded from a production dump | Not allowed; baselines and diff artifacts would publish customer data; factories only (`quality/testability/test-data.md`) |
| Long product name (200 chars Arabic) | The long-string variant shows truncation with ellipsis, not overlap; diffs on overflow fail |
| Data at 100×: 60 screens × 2 languages × 2 viewports | Only the 5–20 key screens are visual; the rest rely on component and E2E tests; 80 shots run in under 3 minutes on 2 shards; PNGs stored with Git LFS when they pass ~50 MB |
| Twice / parallel: two PRs update the same baseline | The second rebases and reruns the CI update job; binary baselines are never hand-merged |

## Example — Standard, Playwright

```ts
import { test, expect } from "@playwright/test"

for (const Locale of ["ar-EG", "en-US"] as const) {
  test.describe(`invoice page ${Locale}`, () => {
    test.use({ locale: Locale, viewport: { width: 1366, height: 768 }, storageState: "Test/E2E/.auth/owner.json" })

    test("invoice detail", { tag: "@visual" }, async ({ page, request }) => {
      await page.clock.setFixedTime(new Date("2026-03-15T10:00:00Z"))
      const Invoice = await (await request.post("/test/seed/invoice", { data: { Lines: 3, Customer: "عميل تجريبي" }, headers: { "X-Test-Seed-Key": process.env.TEST_SEED_KEY! } })).json()
      await page.goto(`/invoices/${Invoice.Id}`)
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible()
      await page.evaluate(() => document.fonts.ready)
      await expect(page).toHaveScreenshot(`invoice-${Locale}.png`, { fullPage: true, maxDiffPixelRatio: 0.01, mask: [page.getByTestId("support-chat")] })
    })

    test("invoice print", { tag: "@visual" }, async ({ page, request }) => {
      await page.clock.setFixedTime(new Date("2026-03-15T10:00:00Z"))
      const Invoice = await (await request.post("/test/seed/invoice", { data: { Lines: 12 }, headers: { "X-Test-Seed-Key": process.env.TEST_SEED_KEY! } })).json()
      await page.emulateMedia({ media: "print" })
      await page.goto(`/invoices/${Invoice.Id}/print`)
      await page.evaluate(() => document.fonts.ready)
      await expect(page).toHaveScreenshot(`invoice-print-${Locale}.png`, { fullPage: true })
    })
  })
}
```

The seed routes and the seed key are the test-only ones from `quality/testability/e2e.md` (absent unless `APP_ENV=test`). `toHaveScreenshot` disables CSS animations and hides the caret by default; it retries until two consecutive shots match before comparing with the baseline. The invoice's seeded number comes from the test tenant's counter, so it is stable per fresh database.

Other stacks: Chromatic or Percy with Storybook for component libraries; Lost Pixel or BackstopJS where Playwright is not used; the same rules on data, clock and fonts apply.

## Verify

- [ ] `[M]` Every screenshot test seeds its own synthetic data and freezes the clock before navigation.
- [ ] `[S]` Changing one RTL margin in a test branch fails the `ar` screenshot.
- [ ] `[S]` All baselines end in `-linux.png` and were committed by the CI update job.
- [ ] `[S]` Two runs in a row on CI produce zero diff.
- [ ] `[S]` `grep -rn "test/seed" Test/Visual` shows only factory data; no baseline contains a real name.
- [ ] `[A]` Every design-system component has RTL, LTR, light and dark shots.

## Pitfalls

- **Screenshotting every page** → hundreds of noisy diffs approved blindly → key screens only.
- **Baselines from developer machines** → constant font and anti-aliasing diffs → CI-only baselines.
- **Raising the threshold to silence diffs** → real regressions pass → seed, freeze and mask instead.
- **Live data or clock in screenshots** → fails every run → seeded data and `page.clock`.

## Related

`quality/testability/e2e.md` · `quality/testability/component-tests-frontend.md` · `quality/testability/golden-snapshot-tests.md` · `frontend/rtl-i18n.md` · `frontend/print-pages-web.md` · `backend/files/pdf-generation.md`
