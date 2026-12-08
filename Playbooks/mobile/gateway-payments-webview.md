# Card payments through a gateway page inside the app

- **Situation:** paying by card in a React Native / Expo app with Paymob, Kashier, Geidea, Fawry or Stripe's hosted page, "open the payment page in a WebView", 3-D Secure OTP screens from the bank, "the customer paid but the app says failed", the customer closes the page after the OTP, Android back during payment, wallet payments that jump to another app, the app killed mid-payment.
- **Skip when:** digital content or features used inside the app (Apple and Google usually require their billing: `mobile/in-app-purchases.md`); the gateway's native mobile SDK is already integrated (keep it and apply the server-status and no-trust rules); cash on delivery only. Server side (creating the attempt, callbacks, amount checks): `domains/payments-egypt/gateway-checkout.md`; the web return page: `frontend/payment-return-ui.md`.
- **Decision:** the app asks our server to start or reuse a payment attempt for the order (`POST /orders/:Id/payments` with the method and an idempotency key, never an amount) and opens only the hosted page URL it returns in a WebView with no injected scripts, no message bridge and no persisted storage; navigation is limited to `https`, and the first request to our exact return URL closes the WebView; whatever happens (return, close, back, crash), the app shows the result of `GET /orders/:Id/payment-status`, polled until final, never the gateway's query parameters. Endpoint names, poll timings and status names follow `frontend/payment-return-ui.md` when the project has none; server-side amounts and verified callbacks are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One card method: server-created attempt, WebView with return interception, status polling |
| Standard | Production: 3-D Secure quirks, back and close handling, wallet hand-off, resume after app kill, host shown to the user |
| Advanced | Several gateways and methods, native SDKs for Apple Pay / Google Pay, realtime status instead of polling |

## Rules

### Minimum — always, never cut

- The app sends the order id and chosen method only; the server computes the amount, creates the attempt and returns `RedirectUrl` (`security/payment-tampering.md`).
- The Pay button holds one idempotency key per order and method until the server answers, so a double tap reuses the same attempt (`mobile/api-client-mobile.md`).
- The WebView loads only the server-returned URL; no `injectedJavaScript`, no `onMessage`, no reading of page content: card data stays between the user and the gateway.
- `originWhitelist={["*"]}` so every navigation reaches our `onShouldStartLoadWithRequest`, which allows `https` (plus `about:blank` / `about:srcdoc`, which 3-D Secure pages use for frames) and blocks `http:`, `file:`, `data:`, `javascript:` and unknown schemes. With a narrower whitelist, `react-native-webview` hands non-matching URLs straight to `Linking.openURL` without asking the handler.
- The return URL is matched by parsing it and comparing origin and path exactly with our configured return URL (`https://app.example.com/pay/return`), never with `startsWith` or `includes`; on a match the load is cancelled and the WebView closes.
- After the WebView closes for any reason, the status screen polls `GET /orders/:Id/payment-status`; only `Paid` from the server shows success; `success=true`, `txn_response_code` or any gateway parameter are ignored.
- Digital goods consumed in the app do not use this flow (store rules); physical goods and real-world services do.

### Standard — adds

- `incognito` so gateway cookies and card autofill do not persist between customers on a shared phone; Android third-party cookies stay enabled (the default), because many bank 3-D Secure pages need them.
- `setSupportMultipleWindows={false}`, so a 3-D Secure page that opens a new window stays inside this WebView.
- A thin header shows the current page host (gateway or bank) and a Close button; Close and Android back ask "cancel payment?", then go to the status screen (the customer may already have paid).
- Wallet methods that hand off to another app (a wallet app link the gateway documents) open through `Linking.openURL` only for an allow-listed scheme or host per gateway; on return to the app, the status screen polls.
- Polling (same as `frontend/payment-return-ui.md`): every 2 s for the first 20 s, then 5 s, up to 2 minutes; then "still processing, we'll notify you", and the push or SSE update finishes the story (`backend/api/realtime-sse.md`).
- On launch and on opening an order with an open attempt, the app shows the server status; it never restarts a payment on its own.
- Load failures show retry with the same attempt; `webviewDebuggingEnabled` only in development builds.

### Advanced — adds

- Apple Pay and Google Pay through the gateway's native SDK where offered; the server still verifies the result.
- Status pushed over SSE while the status screen is open, with polling as a fallback.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Return URL reached with `?success=true` before the gateway's callback arrived | WebView closes; status `Pending`; polling shows `Paid` once the verified callback lands |
| Customer enters the OTP, then closes the WebView before the redirect | Status screen polls; shows `Paid` if the callback confirms, `Pending` with "processing" otherwise; never "failed" on close |
| Pay tapped twice | Same idempotency key; the server returns the same attempt and URL; one WebView |
| A page inside the WebView tries `http://`, `javascript:` or `intent://` to an unknown app | Blocked by `onShouldStartLoadWithRequest`; the payment page keeps working |
| Redirect to `https://app.example.com.evil.example/pay/return` | Not our origin → treated as a normal page, not as the return; nothing closes or reports success |
| Attacker patches the app to send `AmountMinor: 100`, or opens `payment-status` for another customer's order | Amount ignored, the server uses the order total; another customer's or tenant's order → `404` |
| App killed by the OS during 3-D Secure | On next launch the order screen shows the server status; a pending attempt is reused on "Pay again" |
| No network when the gateway page loads | Error view with retry using the same attempt URL; no new attempt per retry |
| Old rows: older app builds that showed success from the return parameters | Server status is unchanged by them; `MinBuild` raised once the fixed build is live (`mobile/force-update.md`) |
| Data at 100×: flash sale with 2,000 checkouts a minute, each status screen polling | Polling backs off to 5 s after 20 s and stops at 2 minutes or at a final status; the status endpoint is one indexed read by `(TenantId, Id)` with a 1 s cache; most screens stop within 20 s at `Paid`, so the peak stays in the low hundreds of requests/s (at most 1,000/s even if all were in their first 20 s) |
| Twice / parallel: callback and the customer's "check again" tap at the same moment | The server's single conditional update marks the attempt `Paid` once; both reads then see `Paid` |

## Example — Standard, Expo + `react-native-webview` 14

```tsx
import { useFocusEffect, useRouter } from "expo-router"
import { useCallback, useState } from "react"
import { Alert, BackHandler, Linking, View } from "react-native"
import { WebView } from "react-native-webview"

export function IsReturnUrl(Value: string) {
  try {
    const U = new URL(Value)
    const R = new URL(Config.PaymentReturnUrl)
    return U.origin === R.origin && U.pathname === R.pathname
  } catch {
    return false
  }
}

export function PaymentWebView({ OrderId, RedirectUrl, Gateway }: { OrderId: string; RedirectUrl: string; Gateway: string }) {
  const Router = useRouter()
  const [Host, SetHost] = useState(() => new URL(RedirectUrl).host)
  const Finish = () => Router.replace({ pathname: "/orders/[id]/payment-status", params: { id: OrderId } })

  const ConfirmCancel = () => Alert.alert(T("Pay.CancelTitle"), T("Pay.CancelBody"), [
    { text: T("Pay.Continue"), style: "cancel" },
    { text: T("Pay.Cancel"), style: "destructive", onPress: Finish },
  ])

  useFocusEffect(useCallback(() => {
    const Sub = BackHandler.addEventListener("hardwareBackPress", () => { ConfirmCancel(); return true })
    return () => Sub.remove()
  }, []))

  const OnRequest = (Req: { url: string }) => {
    if (IsReturnUrl(Req.url)) { Finish(); return false }
    if (Req.url.startsWith("https://") || Req.url === "about:blank" || Req.url === "about:srcdoc") return true
    if (IsAllowedWalletLink(Gateway, Req.url)) { void Linking.openURL(Req.url); return false }
    return false
  }

  return (
    <View style={{ flex: 1 }}>
      <PaymentHeader Host={Host} OnClose={ConfirmCancel} />
      <WebView
        source={{ uri: RedirectUrl }}
        originWhitelist={["*"]}
        onShouldStartLoadWithRequest={OnRequest}
        onNavigationStateChange={(S) => { try { SetHost(new URL(S.url).host) } catch {} }}
        incognito
        setSupportMultipleWindows={false}
        javaScriptCanOpenWindowsAutomatically={false}
        webviewDebuggingEnabled={__DEV__}
        renderError={() => <PaymentLoadError OnRetry={() => Router.replace({ pathname: "/orders/[id]/pay", params: { id: OrderId } })} />}
        startInLoadingState
      />
    </View>
  )
}
```

The order screen first calls `POST /orders/:Id/payments` with `{ Method }` and the held idempotency key, then navigates here with the returned `RedirectUrl`. `/orders/[id]/payment-status` polls `GET /orders/:Id/payment-status` and renders the public statuses of `frontend/payment-return-ui.md` (`Pending`, `Paid`, `Failed`, `Expired`, `Cancelled`, `NeedsSupport`). `IsAllowedWalletLink` checks the URL against the per-gateway list of documented wallet hand-off schemes and hosts; it is empty unless the gateway needs one. `PaymentHeader` and `PaymentLoadError` are house components. The whitelist behaviour was read from `react-native-webview` 14.0's `WebViewShared` source. Typechecked with `tsc --strict` against `react-native-webview` 14.0 (`onShouldStartLoadWithRequest`, `incognito`, `setSupportMultipleWindows`, `webviewDebuggingEnabled`, `renderError`) and `expo-router` 58.

Other stacks: `expo-web-browser` `openAuthSessionAsync` when the gateway forbids WebViews (the system browser hands back on our app link, then the same status polling); Flutter `webview_flutter` with a `NavigationDelegate` doing the same allow-list and return match.

## Verify

- [ ] `[M]` Pay in the sandbox and close the WebView right after the OTP: the app ends on `Paid` from the server.
- [ ] `[M]` Open the return URL with `success=true` for an unpaid order: the app shows `Pending`, then `Failed` or `Expired` from the server.
- [ ] `[M]` `grep -rn "injectedJavaScript\|onMessage" src/features/payments/` finds nothing.
- [ ] `[S]` Android back during 3-D Secure asks to cancel and lands on the status screen.
- [ ] `[S]` Kill the app mid-payment: reopening the order shows the server status, no duplicate attempt.
- [ ] `[A]` Apple Pay through the native SDK marks the order paid only after the server confirms.

## Pitfalls

- **Showing success from the return URL's parameters** → "paid" orders with no money → server status only.
- **`url.includes("pay/return")`** → any page with that text closes the flow as "returned" → exact origin and path match.
- **`originWhitelist={["https://*"]}` as the security gate** → the library opens every other URL (`intent:`, `tel:`, custom schemes) outside the app without calling the handler → whitelist `*`, decide in the handler.
- **Injecting JavaScript into the gateway page** → card data within reach of app code and store or PCI problems → no injection, no bridge.
- **A new attempt on every retry** → several charges for one order → idempotency key per order and method.

## Related

`domains/payments-egypt/gateway-checkout.md` · `frontend/payment-return-ui.md` · `security/payment-tampering.md` · `domains/payments-egypt/wallets-instapay.md` · `mobile/in-app-purchases.md` · `mobile/api-client-mobile.md` · `backend/reliability/idempotency.md`
