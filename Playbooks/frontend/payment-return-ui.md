# Payment screens: pay button, redirect and return page

- **Situation:** the browser side of online payment: the "Pay" button, redirect or iframe to Paymob, Kashier, Geidea or Stripe, 3-D Secure OTP, wallet and Fawry reference screens, the return page, "the customer paid but the page says failed", "the customer was charged twice", "the Back button after paying".
- **Skip when:** cash on delivery only, or the server side of the gateway (callbacks, amounts, reconciliation), which is `domains/payments-egypt/gateway-checkout.md`.
- **Decision:** the Pay button asks our server to start (or reuse) a payment attempt for the order and only follows the redirect or opens the gateway's hosted form it returns; the return page ignores the gateway's query parameters for the outcome and polls our order status until it is final, with an honest "still processing" state. Nothing in the browser computes, sends or confirms an amount. The project's checkout components and status names win over the defaults below; server-side amount, verified callback and idempotency stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One gateway, redirect flow, return page reads our status |
| Standard | Production money: attempt reuse, polling with timeout, Back and refresh handled, wallet and reference flows |
| Advanced | Several methods and gateways, embedded iframe or card elements, saved cards |

## Rules

### Minimum — always, never cut

- The Pay request sends the order id and the chosen method only, never an amount, currency or line prices; the server reads them from the order (`domains/payments-egypt/gateway-checkout.md`).
- The return URL carries our order id (or attempt id) only; `success=true`, `txn_response_code`, `hmac` and every other gateway query parameter are never used to show "Paid". The page shows what `GET /orders/:Id/payment-status` says.
- The Pay button is disabled while the start request is pending and the handler ignores re-entry; the request carries an `Idempotency-Key` created once per checkout view and replaced after a 4xx answer or a method change, since the server replays a stored 4xx and rejects a different body under the same key (`backend/reliability/idempotency.md`).
- The return page and status endpoint check that the order belongs to the session (or a guest checkout token), through the tenant filter; another person's order id is 404.
- No card data ever touches our pages unless the provider's hosted fields or iframe collect it (PCI scope); we never log the payment key, client secret or redirect URL with its token.
- The success state is shown only for `Paid`; `Pending` shows "We are confirming your payment" with the order number and what happens next, never "Failed".

### Standard — adds

- Starting payment for an order with a live `Pending` attempt of the same method and amount reuses it (same redirect) instead of creating a second; a changed total creates a new attempt server-side. The server takes `SELECT … FOR UPDATE` on the order row before looking for a live attempt, inserts and commits, then calls the gateway outside the transaction, so two tabs cannot both create one.
- Polling: every 2 s for the first 20 s, then every 5 s up to 2 minutes, then stop with "Still processing. We'll notify you; you can safely close this page" and a link to the order page. Use `refetchInterval` that returns `false` once the status is final.
- 3-D Secure runs in the gateway's full-page redirect or its own iframe; never wrap the bank's OTP page in our own iframe (banks block framing).
- The return page replaces history (`router.replace`) so Back does not go to the gateway or resubmit; Back from the gateway to our checkout shows the order's current status, not a fresh Pay form for an already paid order.
- Wallet (Vodafone Cash, InstaPay) and Fawry reference flows show the reference or the wallet prompt, its expiry in `Africa/Cairo` local time with a countdown, and the same status polling; expiry offers "get a new code" (`domains/payments-egypt/fawry-reference-pay.md`, `domains/payments-egypt/wallets-instapay.md`).
- Failure messages come from our attempt's reason code mapped to plain words (declined, insufficient funds, 3-D Secure failed, expired) with "try again" or "another method"; never the gateway's raw message.
- Amounts on the payment screens are formatted from the server's integer minor units (`frontend/rtl-i18n.md`).

### Advanced — adds

- Embedded card elements or iframes: CSP `frame-src` and `script-src` allow exactly the provider's hosts (`security/headers-cors-csrf.md`).
- Saved cards show brand and last four only, from the provider's token data.
- Analytics track the funnel by attempt id without personal data or tokens in event properties.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer opens `/checkout/return?Order=<another customer's id>&success=true` | Status endpoint scoped by session and tenant returns 404; the page shows "order not found", never another order or "Paid" |
| Attacker edits the request to `{ OrderId, AmountMinor: 100 }` | `AmountMinor` is not in the schema and is stripped; the attempt uses the order's stored total |
| Gateway redirects back with `success=true` but the callback has not arrived | Page shows "Confirming your payment" and polls; flips to Paid when our status changes |
| Callback says failed, gateway redirect said success | Our status (`Failed`) wins; page offers retry; no "Paid" was ever shown |
| No final status after 2 minutes of polling | Polling stops; "Still processing, we'll notify you"; the reconciliation job settles it server-side |
| Customer presses Pay twice, or on two tabs | One attempt: a double click repeats the same `Idempotency-Key`; a second tab has its own key but the server finds the live attempt under the order row lock and returns the same redirect |
| Customer pays, then presses Back to the checkout page | Checkout loads the order status; already `Paid` redirects to the order page; no second Pay button |
| 3-D Secure abandoned, customer returns hours later | Attempt `Expired` server-side; checkout offers a fresh Pay that creates a new attempt |
| Fawry code shown at 23:50, expires "tomorrow 23:50" | Expiry rendered from the server's instant in `Africa/Cairo` with the date; DST handled by `Intl`, never a fixed +02:00 |
| Data at 100×: 2,000 customers on the return page during a sale | Polling backs off to 5 s and stops at 2 minutes; the status endpoint is a primary-key read of one row with a 1 s cache; at most 1,000 requests/s if all 2,000 are in their first 20 s, 400/s after, zero after 2 minutes |
| Twice / parallel: return page open in two tabs | Both poll the same status; both show Paid once it is; nothing is created by viewing |

## Example — Standard, Next.js + TanStack Query

```tsx
export function PayButton({ OrderId, Method }: { OrderId: string; Method: "Card" | "Wallet" | "Fawry" }) {
  const [IdempotencyKey, SetIdempotencyKey] = useState(() => crypto.randomUUID())
  const Start = useMutation({
    mutationFn: () => PostJson<{ RedirectUrl: string }>(`/api/orders/${OrderId}/payments`, { Method }, { "Idempotency-Key": IdempotencyKey }),
    onSuccess: (R) => window.location.assign(R.RedirectUrl),
    onError: (E) => { if (E instanceof ApiError && E.Status >= 400 && E.Status < 500) SetIdempotencyKey(crypto.randomUUID()) },
  })
  return (
    <button disabled={Start.isPending || Start.isSuccess} onClick={() => !Start.isPending && Start.mutate()}>
      {Start.isPending ? T("Redirecting") : T("PayNow")}
    </button>
  )
}

type PublicStatus = "Pending" | "Paid" | "Failed" | "Expired" | "Cancelled" | "NeedsSupport"
const FinalStatuses = new Set<string>(["Paid", "Failed", "Expired", "Cancelled", "NeedsSupport"])

export function PaymentReturn({ OrderId }: { OrderId: string }) {
  const StartedAt = useRef(Date.now())
  const [TimedOut, SetTimedOut] = useState(false)
  const Status = useQuery({
    queryKey: ["PaymentStatus", OrderId],
    queryFn: ({ signal }) => GetJson<{ Status: PublicStatus; Reason?: string; OrderNo: string }>(`/api/orders/${OrderId}/payment-status`, signal),
    refetchInterval: (Q) => {
      if (TimedOut || FinalStatuses.has(Q.state.data?.Status ?? "")) return false
      return Date.now() - StartedAt.current < 20_000 ? 2_000 : 5_000
    },
  })
  const Router = useRouter()
  useEffect(() => { Router.replace(`/checkout/return?Order=${encodeURIComponent(OrderId)}`) }, [OrderId, Router])
  useEffect(() => {
    const Timer = setTimeout(() => SetTimedOut(true), 120_000)
    return () => clearTimeout(Timer)
  }, [])
  if (Status.isError) return <StatusError OnRetry={() => Status.refetch()} />
  const Value = Status.data?.Status
  if (Value === "Paid") return <PaidView OrderNo={Status.data!.OrderNo} />
  if (Value === "Failed" || Value === "Expired" || Value === "Cancelled") return <FailedView Reason={Status.data!.Reason} OrderId={OrderId} />
  if (Value === "NeedsSupport") return <ContactSupport OrderNo={Status.data!.OrderNo} />
  if (TimedOut) return <StillProcessing OrderNo={Status.data?.OrderNo} />
  return <Confirming />
}
```

The status endpoint maps internal attempt statuses to this public set: `Mismatch`, `PaidOnClosedOrder` and `Duplicate` (`domains/payments-egypt/gateway-checkout.md`) become `NeedsSupport`, never `Paid` or `Failed`. The 2-minute timer is component state, so the page switches to "still processing" even when the last poll changed nothing. The `replace` drops the gateway's query parameters from the address bar and history. The `/payments` route reads the total from the order under the tenant filter and reuses a live attempt (`domains/payments-egypt/gateway-checkout.md`). Other stacks: Stripe's `confirmPayment` with `return_url` follows the same return-page rule; React Native opens the gateway in an in-app browser and polls the same endpoint.

## Verify

- [ ] `[M]` Open the return URL with `success=true` for an unpaid order: the page shows Confirming, never Paid.
- [ ] `[M]` Open the return URL with someone else's order id: 404.
- [ ] `[S]` Double-click Pay and open checkout in two tabs: one attempt row in the database.
- [ ] `[S]` Block the callback in sandbox: polling stops at 2 minutes with the still-processing message; the reconciliation job settles it.
- [ ] `[S]` Pay, then press Back: no Pay button for the paid order.
- [ ] `[A]` CSP report shows no blocked provider frame or script, and nothing else allowed.

## Pitfalls

- **Trusting `success=true` on the return URL** → fake "Paid" pages, support chaos → show our status only.
- **New attempt on every Pay click** → double charges → idempotency key and attempt reuse.
- **Infinite polling** → load spikes at sales → backoff and a stop.
- **"Failed" while pending** → customer pays again → "Confirming" state.
- **Amount in the request body** → tampered totals → server reads the order.

## Related

`domains/payments-egypt/gateway-checkout.md` · `domains/payments-egypt/fawry-reference-pay.md` · `domains/payments-egypt/wallets-instapay.md` · `domains/commerce/cart-checkout.md` · `frontend/forms.md` · `frontend/optimistic-ui.md` · `backend/reliability/idempotency.md`
