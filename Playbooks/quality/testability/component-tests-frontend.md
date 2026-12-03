# Frontend component tests

- **Situation:** testing React or Next.js components, forms and lists without a full browser journey; Vitest and Testing Library setup; "how do I test the loading and error states", server validation errors on fields, double submit, Arabic RTL components, mocking the API in component tests.
- **Skip when:** the logic is pure (test the function: `quality/testability/unit-tests-pure-logic.md`), the flow crosses pages or needs a real browser (`quality/testability/e2e.md`), or the component is an async Server Component, which Vitest cannot render: cover it in E2E.
- **Decision:** client components are tested with Vitest, Testing Library and `user-event` in jsdom, through what the user sees (roles, labels, text), with the API faked at the network boundary by MSW using recorded response shapes, a fresh `QueryClient` with retries off per test, and every data component checked in its four states plus the server's validation and not-found answers. Implementation details (state, hooks, class names) are never asserted. The project's existing test runner and render helper win where they already decide this.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Forms that submit money, auth or personal data: submit, field errors, double submit |
| Standard | Every data view and form: four states, server errors mapped to fields, RTL render |
| Advanced | Design-system components shared across apps: keyboard and a11y checks per component, visual tests (`quality/testability/visual-regression.md`) |

## Rules

### Minimum — always, never cut

- Query by role, label or visible text (`getByRole("button", { name: /حفظ|Save/ })`); `data-testid` only when nothing accessible exists. A component that cannot be found by role is an accessibility bug first.
- Interactions use `userEvent.setup()` and `await`; never `fireEvent` for typing or clicking, never manual `act` around them.
- The network is faked by MSW with `onUnhandledRequest: "error"`; component tests never call a real backend, and handlers are reset after each test.
- Response bodies in handlers follow the project's real shape (`{ Success, Data }` / `{ Success: false, Error: { Code, Message, Details } }`, `backend/api/error-format.md`), taken from recorded responses or the generated contract types, never invented.
- Each form test covers: valid submit sends the expected body (amounts as the API expects them, e.g. `"15050"`), server `400 VALIDATION_FAILED` puts each `Details` message on its field with `aria-invalid="true"`, and a double click sends one request.
- User-generated text is rendered as text: a test with `<img src=x onerror=alert(1)>` as a product name finds no `img` element.

### Standard — adds

- Every data view has four tests: loading (with MSW `delay()`), empty, error (`500` shows a message and a retry, plus the `RequestId` when sent), success (`frontend/four-states.md`).
- A `404` for a record (another tenant's id or a deleted one) renders the not-found state and no stale data.
- A render helper wraps the component in a new `QueryClient` (`retry: false`, `gcTime: Infinity` in tests), the i18n provider and `dir`; at least one test per component renders in `ar` with `dir="rtl"`.
- Amount inputs are tested with Arabic-Indic digits (`١٥٠٫٥٠`) where the field accepts them (`frontend/forms.md`).
- Tenant or branch switch: after the switch, the previous scope's data is gone from the screen before the new data arrives (`frontend/data-fetching.md`).

### Advanced — adds

- Shared components get keyboard tests (Tab order, Escape closes, focus returns to the trigger) and an `axe` check in the component test (`quality/testability/accessibility-tests.md`).
- Components are rendered in both themes and both directions in a story-like harness that the visual tests reuse.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User clicks "Pay" twice quickly | One `POST` reaches the MSW handler (counted); the button shows a busy state with `aria-busy` |
| Server answers `400` with `Details: [{ Field: "Items.0.Quantity", Code: "too_big", Params: { Max: 50 } }]` | The message appears under the quantity field, the field has `aria-invalid="true"`, focus moves to it |
| Server answers `409 OUT_OF_STOCK` with `Details: { Available: 2 }` | The form shows the business message using `Available`, never parsing `Message` |
| `GET /orders/<id>` returns `404` | Not-found state; no fields from a previously viewed order remain |
| Slow API (2 s) | Loading state visible and announced (`role="status"`), no layout jump when data arrives |
| Attacker-controlled text in a list (`<script>`, `javascript:` link) | Rendered as text; links with `javascript:` scheme are not rendered as `href` |
| An async Server Component page | Not rendered in Vitest; its client children are tested here, the page in E2E |
| Data at 100×: a list of 10,000 rows | jsdom has no layout, so virtualisation is checked in Playwright; the component test asserts the first page and `aria-rowcount="10000"` |
| Twice / parallel: test files run in parallel | Each test has its own `QueryClient` and MSW handlers are reset after each test; no cached data leaks between tests |

## Example — Standard, Vitest + Testing Library + MSW

```tsx
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { http, HttpResponse, delay } from "msw"
import { setupServer } from "msw/node"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterAll, afterEach, beforeAll, expect, test } from "vitest"

const Api = "http://api.test/api/v1"
const Server = setupServer()
beforeAll(() => Server.listen({ onUnhandledRequest: "error" }))
afterEach(() => Server.resetHandlers())
afterAll(() => Server.close())

function Render(Ui: React.ReactNode, Dir: "rtl" | "ltr" = "rtl") {
  const Client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } } })
  return render(<QueryClientProvider client={Client}><div dir={Dir}>{Ui}</div></QueryClientProvider>)
}

test("server validation lands on the field and a double click posts once", async () => {
  let Posts = 0
  Server.use(http.post(`${Api}/orders`, async () => {
    Posts++
    await delay(100)
    return HttpResponse.json({ Success: false, Error: { Code: "VALIDATION_FAILED", Message: "بعض البيانات غير صحيحة", Details: [{ Field: "Items.0.Quantity", Code: "too_big", Params: { Max: 50 } }] } }, { status: 400 })
  }))
  const User = userEvent.setup()
  Render(<OrderForm ProductId="p-1" />)
  await User.type(screen.getByLabelText(/الكمية|Quantity/), "60")
  const Submit = screen.getByRole("button", { name: /اطلب|Order/ })
  await User.dblClick(Submit)
  const Field = screen.getByLabelText(/الكمية|Quantity/)
  await waitFor(() => expect(Field).toHaveAttribute("aria-invalid", "true"))
  expect(Posts).toBe(1)
})

test("product names are rendered as text", async () => {
  Server.use(http.get(`${Api}/products`, () => HttpResponse.json({ Success: true, Data: [{ Id: "p-1", Name: "<img src=x onerror=alert(1)>", PriceMinor: "15000" }] })))
  const { container } = Render(<ProductList />)
  expect(await screen.findByText("<img src=x onerror=alert(1)>")).toBeInTheDocument()
  expect(container.querySelector("img[src='x']")).toBeNull()
})
```

`toHaveAttribute` and `toBeInTheDocument` come from `@testing-library/jest-dom/vitest` in the setup file; Vitest runs with `environment: "jsdom"` and the app's API base URL set to `http://api.test` in tests. `OrderForm` and `ProductList` are the project's components. The field already exists before the answer, so the test waits for `aria-invalid`, not for the field.

Other stacks: Bun with `happy-dom` registered in a preload works for the same tests; Vue uses `@testing-library/vue`; React Native uses `@testing-library/react-native` with the same rules.

## Verify

- [ ] `[M]` `grep -rn "fireEvent\.\(change\|click\)\|querySelector('\.\|data-testid" Src --include="*.test.tsx"` finds only justified uses.
- [ ] `[M]` Each money or auth form has the validation, double-submit and success tests.
- [ ] `[S]` Each data view has loading, empty, error and success tests; one runs in `ar` RTL.
- [ ] `[S]` Each error-state test finishes in under a second (retries off in the render helper).
- [ ] `[A]` Shared components pass the keyboard and `axe` checks.

## Pitfalls

- **Asserting hook state or component internals** → every refactor breaks tests → assert what the user sees.
- **A shared `QueryClient` across tests** → data from one test appears in the next → new client per test.
- **Default query retries in tests** → error tests take seconds and flake → `retry: false`.
- **`jest.mock` of the fetch wrapper with invented payloads** → tests pass against shapes the API never returns → MSW with recorded shapes.

## Related

`frontend/forms.md` · `frontend/four-states.md` · `frontend/data-fetching.md` · `quality/testability/e2e.md` · `quality/testability/accessibility-tests.md` · `quality/testability/contract-tests.md` · `frontend/accessibility.md`
