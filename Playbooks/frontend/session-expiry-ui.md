# Session expiry warning and recovery

- **Situation:** "you were logged out and lost what you typed", an idle timeout the client or a bank-style policy demands ("sign out after 15 minutes of inactivity"), a countdown "your session will end in 2:00", "Stay signed in", the cashier walks away from the screen, a laptop wakes after the night, "the other tab logged me out", background polling that keeps the session alive forever.
- **Skip when:** the server has no idle or absolute session limit and refresh tokens last for weeks (then `frontend/auth-ui.md` covers refresh and the 401 path; there is nothing to warn about). Token refresh, cross-tab logout and step-up: `frontend/auth-ui.md`; the token lifetimes: `backend/auth/sessions.md`.
- **Decision:** the server owns the deadlines and tells the client (`GET /api/session` → `IdleExpiresAt`, `AbsoluteExpiresAt`, `ServerNow`); the client computes time left with the server-clock offset, warns 2 minutes before the earlier deadline in an `alertdialog` that offers "Stay signed in" (`POST /api/session/keep-alive`) when the idle limit is the one ending, shares every extension and sign-out across tabs, and on expiry clears data from the screen but keeps unsaved input for after sign-in. Only real user input extends the idle timer; background requests send `X-Background: 1` and never extend it. Endpoint names, the header and the 2-minute warning are defaults when the project has none; server-side enforcement and "background traffic never extends a session" are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any idle limit on the server: the 401 path keeps input and redirects back |
| Standard | Idle limit under an hour, shared or public computers, several tabs |
| Advanced | Regulated clients (finance, health): absolute limit, audit of timeouts, kiosk mode |

## Rules

### Minimum — always, never cut

- The server enforces both limits; the client timer is only a warning. A client that never shows the dialog still gets `401` after the deadline.
- A `401` on submit never loses the form: the values stay in memory, the user signs in (dialog or redirect with `Next`), then the same request is retried with the same idempotency key (`frontend/auth-ui.md`). A draft written to `sessionStorage` for a redirect holds no secrets (no passwords, card numbers, OTPs) and is deleted after the retry.
- On expiry the screen stops showing data: `QueryClient.clear()` and the sign-in view replace the page, so the next person at a shared computer sees nothing (`Cache-Control: no-store` on authenticated pages already blocks Back).
- Background traffic (polling, SSE reconnects, prefetch, analytics) sends `X-Background: 1` and the server does not extend the idle deadline for it; otherwise an open dashboard never times out.

### Standard — adds

- Time left = deadline − (`Date.now()` + `Offset`), where `Offset = ServerNow − Date.now()` measured at each `/api/session` answer; never trust the device clock alone (Egyptian phones and PCs are often minutes off).
- Warn 2 minutes before the earlier deadline (WCAG 2.2.1 needs at least 20 seconds and a simple action to extend). The dialog is `role="alertdialog"` with focus on "Stay signed in"; Escape is the same as "Stay"; the background is inert (`frontend/modals-dialogs.md`).
- When the absolute deadline is the one ending, the dialog says so and offers "Save and sign in again", not "Stay signed in", which cannot extend it.
- The visible countdown is `aria-hidden`; a `role="status"` line announces time left only at 2 minutes, 1 minute and 30 seconds, never every second.
- Activity = `pointerdown` and `keydown` in any tab; at most one keep-alive per 5 minutes per browser, sent by the tab that saw the activity; mouse movement and scroll alone do not count.
- Every keep-alive answer and sign-out is broadcast on `BroadcastChannel("auth")` (`{ Type: "SessionUpdated", Info }`); all tabs close their dialog or sign out together (`frontend/multi-tab-sync.md`).
- Timers are recomputed from the deadline on every tick and on `visibilitychange`; a tab waking from sleep refetches `/api/session` before deciding, instead of trusting a `setTimeout` that was paused.

### Advanced — adds

- Kiosk or cashier mode: shorter idle limit from a tenant setting within platform bounds, sign-out returns to a PIN screen and keeps the device session.
- Each timeout and each "Stay signed in" is written to the login history (`backend/auth/login-history.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| User typing a long note for 20 minutes with no request sent | `keydown` counts as activity; a keep-alive every 5 minutes; no warning appears |
| Dashboard left open overnight, polling every 30 s | Polls carry `X-Background: 1`; idle deadline passes; next poll gets `401`; screen cleared to sign-in |
| Device clock 7 minutes fast | `Offset` from `ServerNow` corrects it; the warning appears 2 minutes before the real deadline, not 9 |
| Laptop sleeps through the deadline and wakes | The first tick or `visibilitychange` sees the deadline passed and refetches `/api/session` → `401` → cache cleared, sign-in view; data shows at most for that one round trip |
| "Stay signed in" pressed in tab A while tab B shows the dialog | Tab B receives `SessionUpdated` and closes its dialog |
| Absolute limit (12 h) reached during a form | Dialog says the session must be renewed; "Save and sign in again" keeps the form; after sign-in the save is retried once |
| Attacker calls keep-alive in a loop with a stolen cookie | Cannot pass `AbsoluteExpiresAt`; keep-alive is rate limited per session (default 1 per minute, `429` beyond); revoking the session ends it at once |
| Request supplies its own `IdleExpiresAt`, or a script drops `X-Background` to look active | `IdleExpiresAt` is ignored (deadlines are server state); a request without the header counts as activity like any user request, which only moves the idle deadline; nothing passes `AbsoluteExpiresAt` |
| Data at 100×: 5,000 users with 4 tabs each | One keep-alive per browser per 5 minutes only while active (about 17/s at peak); `/api/session` reads the session cache, no extra query |
| Twice / parallel: two tabs hit "Stay signed in" together | Two calls, same session; both answers carry the same or later deadline; tabs converge on the latest |

## Example — Standard, Next.js client

```tsx
"use client"

const SessionInfo = z.object({ IdleExpiresAt: z.iso.datetime(), AbsoluteExpiresAt: z.iso.datetime(), ServerNow: z.iso.datetime() })
type TSessionInfo = z.infer<typeof SessionInfo>
const AuthChannel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("auth") : null

async function CallSession(Method: "GET" | "POST") {
  const Response = await fetch(Method === "GET" ? "/api/session" : "/api/session/keep-alive", { method: Method, credentials: "same-origin", headers: Method === "GET" ? { "X-Background": "1" } : {} })
  if (Response.status === 401) return null
  if (!Response.ok) throw new Error(String(Response.status))
  return SessionInfo.parse((await Response.json()).Data)
}

export function useSessionExpiry(OnExpired: () => void) {
  const [Info, SetInfo] = useState<TSessionInfo | null>(null)
  const [Now, SetNow] = useState(() => Date.now())
  const Offset = useRef(0)
  const LastKeepAlive = useRef(0)
  const Expired = useRef(OnExpired)
  useEffect(() => { Expired.current = OnExpired })
  const Apply = (Next: TSessionInfo | null, Broadcast: boolean) => {
    if (!Next) return Expired.current()
    Offset.current = Date.parse(Next.ServerNow) - Date.now()
    SetInfo(Next)
    if (Broadcast) AuthChannel?.postMessage({ Type: "SessionUpdated", Info: Next })
  }
  const Refresh = () => CallSession("GET").then((I) => Apply(I, false)).catch(() => {})
  const StaySignedIn = () => { LastKeepAlive.current = Date.now(); return CallSession("POST").then((I) => Apply(I, true)).catch(() => {}) }

  useEffect(() => {
    Refresh()
    const OnActivity = () => { if (Date.now() - LastKeepAlive.current > 300_000) StaySignedIn() }
    const OnVisible = () => { if (document.visibilityState === "visible") Refresh() }
    const OnMessage = (E: MessageEvent) => {
      const Parsed = z.object({ Type: z.literal("SessionUpdated"), Info: SessionInfo }).safeParse(E.data)
      if (Parsed.success) { LastKeepAlive.current = Date.now(); Apply(Parsed.data.Info, false) }
    }
    for (const Name of ["pointerdown", "keydown"] as const) window.addEventListener(Name, OnActivity, { passive: true })
    document.addEventListener("visibilitychange", OnVisible)
    AuthChannel?.addEventListener("message", OnMessage)
    const Tick = setInterval(() => SetNow(Date.now()), 1_000)
    return () => {
      for (const Name of ["pointerdown", "keydown"] as const) window.removeEventListener(Name, OnActivity)
      document.removeEventListener("visibilitychange", OnVisible)
      AuthChannel?.removeEventListener("message", OnMessage)
      clearInterval(Tick)
    }
  }, [])

  const IdleLeft = Info ? Date.parse(Info.IdleExpiresAt) - (Now + Offset.current) : Infinity
  const AbsoluteLeft = Info ? Date.parse(Info.AbsoluteExpiresAt) - (Now + Offset.current) : Infinity
  const Left = Math.min(IdleLeft, AbsoluteLeft)
  useEffect(() => { if (Info && Left <= 0) Refresh() }, [Info, Left <= 0])
  return { Warn: Left > 0 && Left <= 120_000, SecondsLeft: Math.max(0, Math.ceil(Left / 1000)), CanExtend: IdleLeft < AbsoluteLeft, StaySignedIn }
}
```

The dialog renders when `Warn` is true: title, a line chosen by `CanExtend`, the `aria-hidden` countdown inside `<bdi dir="ltr">`, a `role="status"` line updated only at 120, 60 and 30 seconds, and the buttons. `OnExpired` clears the query cache and shows sign-in while the form component keeps its values. `LastKeepAlive` is set when the call starts and on a message from another tab, so a burst of clicks or several tabs send one keep-alive per 5 minutes. Typechecked with TypeScript 5.9, React 19 and Zod 4. The server side when the project has none: the session row stores `LastActivityAt`; the auth middleware updates it (at most once a minute) for requests without `X-Background: 1`, and rejects a session past either limit. Other stacks: the same hook works in Vue with `onMounted`; hosted auth providers expose the session expiry in their client SDK.

## Verify

- [ ] `[M]` Expire the session on the server mid-form, then submit: sign-in, then the save goes through with the typed values.
- [ ] `[M]` Leave a polling dashboard past the idle limit: it lands on sign-in with no data visible.
- [ ] `[S]` Set the device clock 10 minutes ahead: the warning still shows 2 minutes before the server deadline.
- [ ] `[S]` Screen reader announces the time left three times, not every second; focus is on "Stay signed in".
- [ ] `[S]` "Stay signed in" in one tab closes the dialog in the others.
- [ ] `[A]` Each timeout appears in the login history.

## Pitfalls

- **Countdown from `setTimeout(IdleMinutes)` at page load** → wrong after any activity, sleep or clock skew → recompute from the server deadline.
- **Polling extends the idle session** → never times out → `X-Background: 1`.
- **Clearing the form on 401** → hours of typing lost → keep values, re-authenticate, retry.

## Related

`frontend/auth-ui.md` · `frontend/multi-tab-sync.md` · `frontend/modals-dialogs.md` · `frontend/accessibility.md` · `backend/auth/sessions.md` · `backend/auth/login-history.md` · `backend/reliability/idempotency.md`
