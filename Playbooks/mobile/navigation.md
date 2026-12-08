# App navigation and screen access

- **Situation:** screens, tabs and stacks in a React Native / Expo app, "after logout Back shows the previous user's orders", login gate, onboarding once, route params, tapping a row twice opens two screens, leaving a half-filled form, Android back button, switching company or branch inside the app, a screen the user's role should not see.
- **Skip when:** links from outside the app (push taps, Universal Links, WhatsApp links): `mobile/push-deep-links.md` owns parsing and the allow-list; this file covers the in-app router. Web navigation: `frontend/navigation-shell.md`.
- **Decision:** Expo Router with two route groups, `(auth)` and `(app)`, gated by `Stack.Protected guard={...}` from one session state, so signing out removes every signed-in screen from history; every route param is a string validated by a schema in the route file before any API call; external links enter only through `+native-intent.tsx` with the allow-list of `mobile/push-deep-links.md`; hidden tabs are convenience and the API re-checks every screen's data. The project's existing navigator (React Navigation) keeps the same rules with its own APIs.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Login gate, validated params, history cleared on sign-out |
| Standard | Tabs by role, unsaved-form guard, double-tap guard, tenant switch resets the stack, typed routes |
| Advanced | Several accounts or tenants on one device, modal flows resumable after the app is killed |

## Rules

### Minimum — always, never cut

- One session store decides the groups: `(auth)` when signed out, `(app)` when signed in; screens never check tokens themselves.
- While the session is loading (reading secure storage, first refresh) the splash screen stays; no flash of the login screen for a signed-in user.
- Sign-out and a failed refresh flip the guard; the signed-in stack is discarded, the query cache and per-user stores are wiped (`mobile/token-storage-auth.md`), and Back cannot reach any previous screen.
- Route params (`useLocalSearchParams`) are `string | string[]`: parse them with a schema (UUID, enum, max length) in the route file; a failure renders the "not available" screen without calling the API.
- Never put tokens, personal data or amounts in params or paths; they appear in logs, analytics and crash reports.
- A screen's data comes from the API with the current session; `404` and `403` render the same "not available" screen (same rule as `mobile/push-deep-links.md`).

### Standard — adds

- Tabs and menu items are filtered by the permissions from the bootstrap call; a hidden screen reached by a link still gets `404`/`403` from the API.
- A screen with a dirty form uses `usePreventRemove` and asks before leaving (Back, swipe, Android back); after a successful save, leaving is allowed without asking.
- List rows and buttons that push a screen ignore taps until the screen regains focus, so a double tap opens one screen.
- Switching tenant or branch resets the stack to the new tenant's home (`router.dismissAll()` then `router.replace`), clears that tenant's cached queries and never keeps a detail screen of the old tenant on the stack.
- `experiments.typedRoutes` on; route strings built from `Href` types, never concatenated by hand from user input.
- Onboarding shown once per install through a third guard (`Stack.Protected guard={!Seen}`), stored as a non-secret flag.
- Android back on a tab root goes to the first tab, then exits; it never logs the user out.

### Advanced — adds

- Several accounts on one device: the session store holds one active account; switching runs the full sign-out cleanup for the cached data of the other.
- Long modal flows (KYC, multi-step checkout) save their step server-side (`backend/workflows/drafts-autosave.md`) and resume after the app is killed, never from params alone.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Signed out, then Android back or iOS swipe | Stays on login; no signed-in screen remains in history |
| Refresh token rejected while the user is on an order screen | Session cleared, guard flips to `(auth)`, the route the user was on is kept as a pending link for 10 minutes (`mobile/push-deep-links.md`) |
| `orders/abc` or a 5 KB `id` param | Schema fails; "not available" screen; no request sent |
| Attacker: route param with another tenant's order id (from a shared screenshot or a crafted link) | API `404`; same "not available" screen as a deleted order; nothing cached |
| Staff user opens `/admin/settings` through a link although the tab is hidden | Route renders, its API call gets `403`; "not available" screen |
| User edits an address, then swipes back | Confirm dialog: stay or discard; after a successful save, back works without a dialog |
| Tenant switched from A to B while A's order screen is under the current one | Stack reset to B's home; A's screens and queries gone |
| Cold start with an expired session on a slow network | Splash stays until the refresh answers or times out (default 8 s), then login or the cached home with an offline banner |
| Old rows: users who saw onboarding in an older build without the flag | Treated as seen when a session already exists; onboarding only for new installs |
| Data at 100×: order list with 5,000 rows, user opens 30 details in a row | Each detail push is one screen; detail data comes from the API with the list row as placeholder; memory stays bounded because the stack keeps at most the path list → detail |
| Twice / parallel: double tap on a row, or two pushes for the same order arrive together | One push: the tap guard ignores the second press until focus returns; `NavigateUnique` from `mobile/push-deep-links.md` skips a push whose screen and id equal the current top screen |

## Example — Standard, Expo Router (SDK 58)

```tsx
import { Stack, useFocusEffect, useLocalSearchParams, useNavigation, usePreventRemove, useRouter, type Href } from "expo-router"
import * as SplashScreen from "expo-splash-screen"
import { useCallback, useEffect, useRef } from "react"
import { Alert } from "react-native"
import { z } from "zod"

void SplashScreen.preventAutoHideAsync()

export function RootLayout() {
  const { Status, User, SeenOnboarding } = UseSession()
  useEffect(() => { if (Status !== "Loading") void SplashScreen.hideAsync() }, [Status])
  if (Status === "Loading") return null
  return (
    <Stack screenOptions={{ headerShown: false }}>
      <Stack.Protected guard={!SeenOnboarding}>
        <Stack.Screen name="onboarding" />
      </Stack.Protected>
      <Stack.Protected guard={SeenOnboarding && !User}>
        <Stack.Screen name="(auth)" />
      </Stack.Protected>
      <Stack.Protected guard={SeenOnboarding && !!User}>
        <Stack.Screen name="(app)" />
      </Stack.Protected>
    </Stack>
  )
}

const OrderParams = z.object({ id: z.uuid() })

export function OrderRoute() {
  const Parsed = OrderParams.safeParse(useLocalSearchParams())
  if (!Parsed.success) return <NotAvailable />
  return <OrderScreen OrderId={Parsed.data.id} />
}

export function UsePushOnce() {
  const Router = useRouter()
  const Busy = useRef(false)
  useFocusEffect(useCallback(() => { Busy.current = false }, []))
  return useCallback((Target: Href) => {
    if (Busy.current) return
    Busy.current = true
    Router.push(Target)
  }, [Router])
}

export function UseLeaveGuard(IsDirty: boolean) {
  usePreventRemove(IsDirty, ({ repeat }) => {
    Alert.alert(T("Form.DiscardTitle"), T("Form.DiscardBody"), [
      { text: T("Form.Stay"), style: "cancel" },
      { text: T("Form.Discard"), style: "destructive", onPress: repeat },
    ])
  })
}

export function UseSwitchTenant() {
  const Router = useRouter()
  return async (TenantSlug: string) => {
    await Session.SwitchTo(TenantSlug)
    QueryClientInstance.removeQueries({ predicate: (Q) => Q.queryKey[0] !== "Me" })
    Router.dismissAll()
    Router.replace("/")
  }
}
```

`+native-intent.tsx` exports `redirectSystemPath({ path })`, which runs `ParseLink` from `mobile/push-deep-links.md` and returns the matching app path or `"/"`; it wraps everything in `try`/`catch` because a throw there crashes the app. `RootLayout` and `OrderRoute` are the default exports of `app/_layout.tsx` and `app/(app)/orders/[id].tsx`. `UseSession`, `Session`, `T`, `NotAvailable`, `OrderScreen` and `QueryClientInstance` are the app's own modules. Typechecked with `tsc --strict` against `expo-router` 58.0 (`Stack.Protected`, `usePreventRemove` with `repeat`, `dismissAll`) and `zod` 4.

Other stacks: React Navigation 7 static config uses `if: UseIsSignedIn` on screen groups with the same rules; Flutter `go_router` uses `redirect` with `refreshListenable` on the session.

## Verify

- [ ] `[M]` Sign out, press Android back and swipe back on iOS: login stays.
- [ ] `[M]` Open `app://orders/not-a-uuid`: "not available", and the network log shows no request.
- [ ] `[S]` Double tap a list row fast: one detail screen.
- [ ] `[S]` Dirty form + back gesture: confirm dialog; after save: no dialog.
- [ ] `[S]` Switch tenant from an order detail: Back cannot return to the old tenant's screens.
- [ ] `[A]` Kill the app mid-KYC and reopen: resumes at the saved step from the server.

## Pitfalls

- **`if (!User) router.replace("/login")` inside each screen** → flashes, races and screens reachable by Back → one `Stack.Protected` guard.
- **Trusting `useLocalSearchParams()` types** → arrays and junk reach the API → schema per route.
- **Passing the whole order object as a param** → stale data and personal data in logs → pass the id, load from the API.
- **Hiding a tab as the only access control** → links reach it anyway → the API decides.

## Related

`mobile/push-deep-links.md` · `mobile/token-storage-auth.md` · `mobile/expo-project-structure.md` · `mobile/forms-keyboard.md` · `frontend/navigation-shell.md` · `frontend/permission-aware-ui.md` · `backend/auth/rbac.md` · `backend/auth/multi-org-membership-switching.md`
