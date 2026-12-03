# Cart UI

- **Situation:** the storefront cart: "Add to cart" buttons, the cart badge, a mini-cart drawer, the cart page with quantity steppers and remove, "the quantity jumps back", "I added once and got two", out-of-stock and removed products in the cart, price changes since adding, a guest cart after login, coupon field in the cart.
- **Skip when:** a single-product "buy now" that goes straight to checkout, or a POS screen (`frontend/pos-touch-ui.md`). Server rules (intent-only cart, repricing, merge on login, caps): `domains/commerce/cart-checkout.md`; the checkout steps: `frontend/checkout-ui.md`.
- **Decision:** the cart lives on the server (guest carts through an httpOnly cookie) and the UI renders the server's cart response, which carries current prices, line totals, totals and per-line availability as integer minor units; the browser never stores or computes a price it relies on. Quantity steppers send the absolute target quantity, debounced and serialised per line, so retries and fast taps converge on what the user sees; "Add to cart" carries an idempotency key per click. Endpoint shapes, debounce time and codes follow the commerce playbook when the project has none; the project's cart components win. No client-side prices, validation at the edge and the tenant-scoped cart stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Cart page rendered from the server, add and remove with a full refetch |
| Standard | Mini-cart drawer, debounced steppers, availability states, undo remove, guest merge feedback, coupon field |
| Advanced | Saved-for-later, cross-tab sync, recommendations in the drawer, offline add queue |

## Rules

### Minimum — always, never cut

- Render prices, line totals, discounts and totals only from the cart response (`FormatMoney` from minor units, `frontend/rtl-i18n.md`). Never multiply unit price by quantity in the browser and show it as the total.
- Never keep prices or totals in `localStorage`, cookies or the URL. The guest cart id is an httpOnly cookie set by the server; the client never reads or sends a `CartId` it chose.
- Quantity is an integer from 1 to the server's per-line cap; the input accepts Arabic digits (`frontend/number-currency-inputs.md`), clamps on blur, and the server re-validates (`400 VALIDATION_FAILED` above the cap).
- "Add to cart" is disabled while its request runs and sends an `Idempotency-Key` created per click, so a retry of the same click adds once.
- Cart responses are private: `Cache-Control: private, no-store` and dynamic rendering; never statically cached or shared between visitors.

### Standard — adds

- Stepper: + and − update the shown quantity at once, then send `PUT /cart/lines/:ProductId { Quantity }` 400 ms after the last tap, through a mutation `scope` per line so requests for one line run in order; totals show a "جارٍ التحديث" state until the response arrives, then the response replaces the cart.
- Quantity 0 (− on 1) asks nothing: it removes the line and shows an Undo toast for 8 s (`frontend/toasts-feedback.md`) that restores the previous quantity.
- Line states from the server: `Unavailable` (product hidden or deleted: greyed, excluded from totals, "إزالة" button), `OutOfStock` with `Available` ("متاح ٢ فقط" with "اجعلها ٢"), `PriceChanged` when the API returns the price at add time ("السعر تغيّر من ١٥٠ إلى ١٦٥").
- The checkout button is disabled while any line is `Unavailable` or over its available stock, with the reason next to it.
- Badge: the number of items from the server cart (`ItemsCount`), `99+` above 99, `aria-label` "السلة، ٣ منتجات"; after a successful add, a polite live region says "تمت إضافة {اسم المنتج} إلى السلة" and the drawer opens or a toast offers "عرض السلة".
- Mini-cart drawer is a dialog (`frontend/modals-dialogs.md`): focus inside, Escape closes, focus returns to the cart button.
- After login, refetch the cart; when the server capped merged quantities it returns a notice code, shown once ("تم دمج سلتك، وتم تعديل كمية منتج للحد الأقصى").
- Coupon field: submit applies through the server and the response cart shows the discount; invalid, expired and limit-reached codes show one neutral message, and attempts are rate-limited by the server (`security/promo-coupon-abuse.md`).
- Refetch the cart on window focus, so a cart changed in another tab or device is current before checkout.

### Advanced — adds

- Other tabs refetch after every change through the shared `"app"` channel hint (`AnnounceChanged` with the cart key, `frontend/multi-tab-sync.md`); the hint never carries the cart itself.
- "Save for later" moves a line to a wishlist through one server call (`domains/commerce/wishlists-back-in-stock.md`).
- Offline adds are queued with their idempotency keys and replayed in order when back online (`frontend/offline-pwa-web.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| User taps + five times fast | Shown quantity goes 1→6 at once; one `PUT { Quantity: 6 }` after 400 ms; totals update from the response |
| The `PUT` for 3 is slow and the user then sets 5 (Twice / parallel) | The per-line scope sends 5 after 3 completes; the final server quantity is 5, never 3 |
| "Add to cart" double-tapped, or retried after a timeout | Button disabled while pending; the retry reuses the key, so the line quantity rises by one |
| Product deleted or hidden while in the cart | Line shows "غير متاح" with Remove; totals exclude it; checkout disabled until removed |
| Stock fell to 2 while the cart has 5 | "متاح ٢ فقط" with a one-tap fix; checkout disabled until resolved |
| User types `٠` or `1000` in the quantity field | `٠` removes with Undo; `1000` is clamped to the cap with "الحد الأقصى ١٠" |
| Attacker sends `{ Quantity: -5 }`, `2.5` or `999999` | Server `400 VALIDATION_FAILED`; the UI refetches and shows the last valid cart |
| Attacker edits the cart cookie to another visitor's id | Server answers `404 CART_NOT_FOUND`; the UI shows an empty cart; no other cart's contents are shown |
| Data at 100×: a cart at the 100-line cap during a sale with 200 checkouts/s | The cart response is one request with all lines; lines render in a simple list (no virtualisation needed at 100); "Add" beyond the cap shows the server's limit message |
| Cart updated in another tab | Focus refetch shows the new quantities before checkout |
| Another device changed the same line and the project versions lines (`409 EDIT_CONFLICT`) | The mutation's `onError` refetches the cart; the stepper shows the server quantity with a toast; the old value is never resent blindly |
| Price changed since the product was added | The cart shows the current price with the change note; checkout still re-prices and may answer `409 PRICE_CHANGED` (`frontend/checkout-ui.md`) |
| Request fails with `503 OVERLOADED` | Quantity reverts to the server value, toast with Retry after `Retry-After` |

## Example — Standard, Next.js + TanStack Query

```tsx
export function useSetLineQuantity(ProductId: string) {
  const Scope = useScope()
  const Client = useQueryClient()
  const Key = ["CartLine", ProductId]
  return useMutation({
    mutationKey: Key,
    scope: { id: `CartLine-${ProductId}` },
    mutationFn: (Quantity: number) => PutCartLine(ProductId, Quantity),
    onSuccess: (Cart: CartView) => { if (Client.isMutating({ mutationKey: Key }) === 1) Client.setQueryData(CartKeys.Cart(Scope), Cart) },
    onError: (Error: ApiError) => { NotifyError(Error); Client.invalidateQueries({ queryKey: CartKeys.Cart(Scope) }) },
  })
}

export function Stepper({ Line, Max, OnRemove }: { Line: CartLineView; Max: number; OnRemove: () => void }) {
  const Save = useSetLineQuantity(Line.ProductId)
  const [Draft, SetDraft] = useState(Line.Quantity)
  const Timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => { if (!Save.isPending && !Timer.current) SetDraft(Line.Quantity) }, [Line.Quantity, Save.isPending])
  useEffect(() => () => clearTimeout(Timer.current), [])
  const Change = (Next: number) => {
    const Value = Math.max(0, Math.min(Max, Next))
    SetDraft(Value)
    clearTimeout(Timer.current)
    Timer.current = setTimeout(() => { Timer.current = undefined; Value === 0 ? OnRemove() : Save.mutate(Value) }, 400)
  }
  return (
    <div role="group" aria-label={`${Labels.Quantity}: ${Line.Name}`} className="flex items-center gap-2">
      <button type="button" onClick={() => Change(Draft - 1)} aria-label={`${Labels.Decrease} ${Line.Name}`} className="size-11 rounded-full border focus-visible:ring-2">−</button>
      <output aria-live="polite" className="min-w-8 text-center tabular-nums">{Draft}</output>
      <button type="button" onClick={() => Change(Draft + 1)} disabled={Draft >= Max} aria-label={`${Labels.Increase} ${Line.Name}`} className="size-11 rounded-full border focus-visible:ring-2">+</button>
    </div>
  )
}
```

`PutCartLine` returns the whole repriced cart, so the totals come from the server; `isMutating === 1` applies only the last pending response, so an older answer never overwrites a newer tap. Draft `0` calls `OnRemove`, the remove flow with Undo, because the API accepts quantities from 1. `CartLineView.Quantity` is the server's value and re-syncs the draft when nothing is pending. Other stacks: SWR `mutate` with the returned cart; Shopify Storefront and similar hosted carts follow the same "render their cart, never compute totals" rule.

## Verify

- [ ] `[M]` Edit a price in the DOM and reload: the cart and checkout show the server price.
- [ ] `[M]` `localStorage` and cookies readable by JavaScript hold no prices or cart id.
- [ ] `[S]` Tap + five times on a throttled network: one request, final quantity 6.
- [ ] `[S]` Delay the first `PUT` and change the quantity again: the server ends with the last value.
- [ ] `[S]` Hide a product in the admin: the cart shows it as unavailable and checkout is disabled.
- [ ] `[A]` Change the cart in one tab: the other tab updates without reload.

## Pitfalls

- **Totals computed in the browser** → wrong with discounts, VAT and rounding → render the server's totals.
- **Sending `+1` per tap** → retries double the quantity → absolute quantity, debounced.
- **Parallel `PUT`s for one line** → last response wins at random → serialise per line with `scope`.
- **Cart page cached** → one visitor sees another's cart → private, no-store.

## Related

`domains/commerce/cart-checkout.md` · `frontend/checkout-ui.md` · `frontend/optimistic-ui.md` · `frontend/number-currency-inputs.md` · `frontend/toasts-feedback.md` · `frontend/rtl-i18n.md` · `security/promo-coupon-abuse.md` · `frontend/multi-tab-sync.md`
