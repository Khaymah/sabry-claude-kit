# Checkout UI

- **Situation:** the checkout page of a store: address, delivery method, payment choice (cash on delivery, card, wallet, Fawry), coupon, order summary and "Place order"; "the total changed after I pressed the button", "two orders from one click", "price changed" and "out of stock" errors at the last step, guest checkout with a phone number, the Back button after ordering, slow checkout during a sale.
- **Skip when:** a hosted checkout owns the whole flow (Shopify, a payment link). Server rules (repricing, `ExpectedTotalMinor`, `409 PRICE_CHANGED`, `409 CART_INVALID`, idempotency): `domains/commerce/cart-checkout.md`; the payment redirect and return page: `frontend/payment-return-ui.md`; address fields: `frontend/address-forms.md`.
- **Decision:** checkout is one page of sections (contact, address, delivery, payment, review) whose summary always comes from a server quote recomputed on each relevant change; "Place order" sends the choices plus the total the user is looking at as `ExpectedTotalMinor`, with an `Idempotency-Key` kept across retries of the same attempt and renewed only after the user changes something or confirms a new total. A `409 PRICE_CHANGED` or `409 CART_INVALID` turns into a clear confirm or fix step, never a silent retry, and the order exists before any payment starts. Section order, endpoints and codes follow the commerce playbook when the project has none; the project's checkout components and copy win. No price, discount or total decided in the browser, no card data on our pages, and idempotent order creation stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One address form, cash on delivery, server total, idempotent place order |
| Standard | Saved addresses, delivery options quoted by zone, online payments, coupon, price-change and stock dialogs, guest checkout |
| Advanced | Delivery time slots, split shipments, wallet balance or gift card applied, express checkout for returning customers |

## Rules

### Minimum — always, never cut

- The summary (lines, shipping, discount, VAT, total) is the server's quote, formatted from minor units; the browser never adds or rounds money.
- Place order sends ids and choices only (`AddressId` or the address fields, `ShippingMethodId`, `PaymentMethod`, `CouponCode`) plus `ExpectedTotalMinor` as a string; never line prices.
- The button is disabled while pending and the handler ignores repeats; the `Idempotency-Key` is created once per attempt (`frontend/optimistic-ui.md`).
- Keep the key while the outcome is unknown (timeout, network failure, `5xx`, `409 IDEMPOTENCY_IN_PROGRESS` after `Retry-After`); renew it after any other `4xx` answer (nothing was created, and the server replays a stored `4xx` for the same key, so a fixed cart would still get the old `409 CART_INVALID`) and whenever the body differs from the last one sent (the server answers a reused key with a different body with `422`).
- Card numbers are entered only on the gateway's hosted page or iframe; no third-party script runs on checkout (`quality/performance/third-party-scripts.md`).
- After the order is created, the page navigates to the order (COD) or to the payment start (`frontend/payment-return-ui.md`); the form is never shown again for a closed cart.

### Standard — adds

- Re-quote (`POST /checkout/quote`) when the address governorate, delivery method or coupon changes, debounced 300 ms, aborting the previous request; the Place order button shows the quoted total and is disabled while a quote is loading.
- `409 PRICE_CHANGED`: a dialog lists what changed (line, old → new, coupon dropped with its reason) and the new total, with "تأكيد الطلب بالسعر الجديد" and "رجوع للسلة"; confirming sends the new `ExpectedTotalMinor` under a new key (the body changed).
- `409 CART_INVALID`: lines marked in the summary with their reason (`OUT_OF_STOCK` with `Available`, unavailable), one-tap fixes, and focus moves to the first problem.
- `409 CART_CLOSED` (cart already ordered, Back button or second tab): show "تم إنشاء طلبك بالفعل" with a link to the latest order, no form.
- Guest checkout asks for name and mobile (`frontend/phone-input.md`); creating an account is optional after the order; marketing consent is a separate unchecked box.
- Autofill: `autoComplete` tokens on every field (`name`, `tel`, `shipping address-line1`, `shipping address-level1` …) so browsers and password managers fill them.
- Errors: field messages from the catalog (`frontend/validation-messages-arabic.md`), an error summary at the top on submit, focus to the first invalid field (`frontend/accessibility.md`).
- The mobile summary is a collapsible bar that always shows the total; the place order button stays reachable without scrolling past the summary.
- Payment methods unavailable for the address or amount (COD limit, Fawry minimum) come disabled from the quote with the reason, never hidden without explanation.

### Advanced — adds

- Delivery slots from the server per zone and day in the tenant zone; a slot that filled meanwhile returns `409 SLOT_TAKEN` and the slot list refreshes.
- Wallet or gift-card balances applied by the server in the quote; the payment step charges only the remainder.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Double click or Enter then click on Place order (Twice / parallel) | One request in flight; a repeat with the same key replays the same order; one order |
| Request times out, user presses again | Same key: the server returns the order created the first time; the page goes to it |
| Price rose between quote and place order | `409 PRICE_CHANGED`: dialog with old → new; confirm sends the new total under a new key; no order before the confirm |
| User confirms the new price but the app reused the old key | Prevented: the body changed (new `ExpectedTotalMinor`), so the key is renewed before sending; a reused key would replay the `409` or get `422` |
| Item sold out at the last step | `409 CART_INVALID` with the line and `Available`; summary marks it; nothing is created; the next press uses a new key, so the fixed cart is checked again instead of replaying the stored `409` |
| Back button after ordering, or a second tab on checkout | `409 CART_CLOSED`; page shows "تم إنشاء طلبك بالفعل" and the order link |
| Attacker edits `ExpectedTotalMinor` to `"1"` | The server reprices and answers `409 PRICE_CHANGED`; the expected total is a check, never a price |
| Attacker sends another customer's `AddressId` | `404` from the server; the UI shows the address step with "اختر عنوانًا" |
| Data at 100×: a sale with 200 checkouts/s | Quotes debounced and aborted, at most one in flight per page; `503 OVERLOADED` shows "الضغط عالي، جارٍ المحاولة" and retries once after `Retry-After` with the same key |
| Changing governorate changes shipping from ٣٠ to ٦٠ | Summary shows the new shipping after the re-quote; the button total updates; place order is disabled until the quote returns |
| Coupon expires while the user is on the page | The re-quote or place order returns the coupon as dropped with its reason; the user confirms the new total |
| Online payment fails after the order was created | The order stays `Pending` (`domains/commerce/order-state-machine.md`); the return page offers retry or another method (`frontend/payment-return-ui.md`); no second order |

## Example — Standard, Next.js + TanStack Query

```tsx
export function usePlaceOrder(Quote: QuoteView, OnPriceChanged: (Details: PriceChange) => void) {
  const KeyRef = useRef(crypto.randomUUID())
  const LastBody = useRef("")
  const Renew = useRef(false)
  const Router = useRouter()
  return useMutation({
    mutationFn: (Choices: CheckoutChoices) => {
      const Body = { ...Choices, ExpectedTotalMinor: Quote.TotalMinor }
      const Text = JSON.stringify(Body)
      if (Renew.current || (LastBody.current && LastBody.current !== Text)) KeyRef.current = crypto.randomUUID()
      Renew.current = false
      LastBody.current = Text
      return PostJson<{ OrderId: string; Next: "Confirmation" | "Payment" }>("/orders", Body, { "Idempotency-Key": KeyRef.current })
    },
    onSuccess: (Order) => Router.replace(Order.Next === "Payment" ? `/checkout/pay/${Order.OrderId}` : `/orders/${Order.OrderId}?Placed=1`),
    onError: (Error: ApiError) => {
      Renew.current = Error.Status >= 400 && Error.Status < 500 && Error.Code !== "IDEMPOTENCY_IN_PROGRESS"
      if (Error.Code === "PRICE_CHANGED") return OnPriceChanged(Error.Details as unknown as PriceChange)
      if (Error.Code === "CART_CLOSED") return Router.replace("/orders?Latest=1")
      if (Error.Code === "CART_INVALID") return FocusFirstCartProblem(Error.Details ?? [])
      NotifyError(Error)
    },
  })
}

export function PlaceOrderButton({ Quote, Choices, Quoting }: { Quote: QuoteView; Choices: CheckoutChoices; Quoting: boolean }) {
  const [Change, SetChange] = useState<PriceChange | null>(null)
  const Place = usePlaceOrder(Quote, SetChange)
  const Disabled = Place.isPending || Place.isSuccess || Quoting
  return (
    <>
      <button type="button" disabled={Disabled} aria-busy={Place.isPending} onClick={() => !Disabled && Place.mutate(Choices)} className="h-12 w-full rounded-lg bg-blue-700 text-white focus-visible:ring-2">
        {Labels.PlaceOrder} · {FormatMoney(BigInt(Quote.TotalMinor), Quote.Currency, "ar-EG")}
      </button>
      {Change && <PriceChangedDialog Change={Change} OnCancel={() => SetChange(null)} OnConfirm={(NewQuote) => { SetChange(null); OnQuoteAccepted(NewQuote) }} />}
    </>
  )
}
```

`OnQuoteAccepted` stores the new quote and enables the button again; the user presses Place order once more. The key is renewed after a definite `4xx` and when the request body differs from the last one sent, so a timeout, `5xx` or `409 IDEMPOTENCY_IN_PROGRESS` followed by the same press replays or completes the same attempt, a cart fixed after `CART_INVALID` is checked afresh, and a changed request never hits the server's `422` for a reused key. The key lives in a ref read inside `mutationFn`, never a value captured at render. `ExpectedTotalMinor` travels as the decimal string the quote returned. Other stacks: Remix actions and SvelteKit form actions keep the key in a hidden input generated per page load; the same error codes drive the same dialogs.

## Verify

- [ ] `[M]` Double-click Place order on a slow network: one order in the database.
- [ ] `[M]` The order request body contains no line prices; editing the total in DevTools yields `409 PRICE_CHANGED`.
- [ ] `[S]` Change a product price between quote and submit: the dialog shows old and new; confirming creates one order at the new price.
- [ ] `[S]` Press Back after ordering: "تم إنشاء طلبك بالفعل", no new order possible.
- [ ] `[S]` Browser autofill fills name, mobile and address fields.
- [ ] `[A]` A slot taken by another customer refreshes the slot list with a message.

## Pitfalls

- **New idempotency key on every click** → duplicates after a timeout → one key per attempt.
- **Same key after the user confirmed a new price** → replayed `409` or `422` → renew on any changed request.
- **Auto-resubmitting on `PRICE_CHANGED`** → customer charged a price they never saw → explicit confirm.
- **Starting payment before the order exists** → paid with no order → create order, then pay.
- **Pixels and chat widgets on checkout** → slower page and card-skimming risk → none on checkout.

## Related

`domains/commerce/cart-checkout.md` · `frontend/cart-ui.md` · `frontend/payment-return-ui.md` · `frontend/address-forms.md` · `frontend/phone-input.md` · `frontend/forms.md` · `backend/reliability/idempotency.md` · `security/payment-tampering.md`
