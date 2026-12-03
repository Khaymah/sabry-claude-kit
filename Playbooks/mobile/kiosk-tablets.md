# Kiosk and shared tablets

- **Situation:** a self-ordering kiosk in a restaurant, an attendance tablet at the factory gate, a kitchen display, a queue-ticket or feedback tablet, a cashier tablet shared by shifts, "customers exit the app and open YouTube", "the tablet still shows the last customer's order", staff logging in with their full password on a public screen, a stolen branch tablet.
- **Skip when:** each user has their own phone and account (normal app); a shared tablet used by one staff member at a time with full sign-in is a normal app with fast user switching (`mobile/token-storage-auth.md`).
- **Decision:** a kiosk or shared tablet signs in as a device, not as a person: an admin enrols it with a one-time code bound to a tenant, branch and device kind, the server stores only a hash of its long device token, and that token reaches only the endpoints of its kind; people act on it through short per-action staff PINs (staff tablets) or no identity at all (customer kiosks). The OS locks the device into the app (Android dedicated-device lock task through an MDM, iPad Guided Access or MDM single-app mode), the app keeps the screen on and resets to its start screen after inactivity, and an admin can revoke the device instantly. Idle timeouts, PIN length and device kinds are defaults when the project has none; device-scoped tokens, revocation and server checks are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One or two tablets: device enrolment, device token, inactivity reset, Guided Access / screen pinning set by hand |
| Standard | Branch rollout: MDM lock task, per-action staff PIN, device list with revoke and last seen, offline queue |
| Advanced | Fleet of kiosks: zero-touch / QR provisioning, remote app updates through the MDM, health monitoring, payment terminal integration |

## Rules

### Minimum — always, never cut

- Enrolment: an admin creates a one-time code (10 characters, 15 minutes, single use, stored hashed) for a tenant, branch and kind; the tablet exchanges it for a device token (32 random bytes) stored in secure storage; only `SHA-256(token)` is kept on the server.
- A device token is accepted only on its kind's routes (`RequireDevice(["Kiosk"])`) and only for its own tenant and branch; another branch's id returns `404`; it can never call admin or user-account endpoints.
- Customer kiosks hold no personal data between customers: cart, phone number and name are cleared on order completion and after inactivity (default 90 s with a 15 s "still there?" prompt).
- Staff actions on a shared tablet (void, discount, clock-in for someone) need the staff member's PIN for that action; the PIN is verified on the server per tenant, rate limited per device and per staff member, locked after 5 failures (`security/brute-force-lockout.md`), and every action records both the device and the staff id (`backend/data/audit-log.md`).
- Revoking a device (admin console, lost or stolen) takes effect on its next request: `401 AUTH_INVALID`, the app wipes its local data and returns to the enrolment screen.
- The app never opens arbitrary URLs, a browser or a webview to outside sites; links in content are inert on kiosks.

### Standard — adds

- Android: provision tablets as dedicated devices through an MDM (Android Enterprise device owner) with lock task mode, status bar and notifications disabled, USB debugging off, and only our app allow-listed. iPad: supervised with MDM single-app mode, or Guided Access with a passcode for small sites.
- The screen stays on while the app is in the foreground (`expo-keep-awake`); brightness and sleep schedules come from the MDM.
- Attendance tablets: the server stamps the time; the tablet's clock is never the clock-in time (`domains/hr/attendance-shifts.md`); offline punches carry a client id and are flagged as offline with the device time for review.
- Kitchen displays and order kiosks receive updates by SSE (`backend/api/realtime-sse.md`) with polling fallback; a display that lost the stream for over 30 s shows a red "offline" bar.
- The device list shows name, branch, kind, build, last seen; a device silent for 10 minutes during opening hours alerts the branch manager.
- Device tokens rotate on a schedule (default 90 days) through the same authenticated endpoint; re-enrolment replaces the old token.

### Advanced — adds

- QR or zero-touch enrolment that installs the app, applies policy and passes the one-time code, so a new branch is set up without typing.
- App updates pushed by the MDM at night; the server's minimum build per device kind (`mobile/force-update.md`).
- Card payments through the branch's payment terminal SDK; the kiosk never handles card numbers itself.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer walks away with items in the cart | "Still there?" at 75 s; cart and any phone number cleared at 90 s; start screen shown |
| Customer swipes down for settings or presses home | Lock task / single-app mode blocks it; nothing outside the app opens |
| Enrolment code used twice (photo of the QR) | The second exchange finds it used → `404 ENROLLMENT_INVALID`; one device enrolled |
| Tablet stolen from a branch | Admin revokes it; next request `401 AUTH_INVALID`; local data wiped; the token is useless elsewhere |
| Attacker extracts the kiosk's device token and calls `/admin/users` or another branch's orders | Token accepted only on kiosk routes of its tenant and branch: admin route `401`, other branch's ids `404` |
| Staff PIN guessed on a shared cashier tablet | Locked after 5 failures for that staff member and device; manager alerted; each attempt audited |
| Attendance tablet clock set two hours back | Server time stamps the punch; offline punches show the device time flagged for review |
| Wi-Fi drops at the kiosk during lunch | Orders queue locally with client ids (`domains/restaurants/offline-pos.md`); payment by card waits for the terminal; display shows "offline" |
| Data at 100×: 2,000 kiosks across 200 branches polling every 15 s | About 130 requests/s; device lookup is one index hit on the unique `TokenHash`; `LastSeenAt` is written at most every 5 minutes per device, not per request; SSE replaces polling where available |
| Twice / parallel: two tablets enrolled with the same code at the same second | The conditional `UPDATE … WHERE "UsedAt" IS NULL` lets one win; the other gets `404 ENROLLMENT_INVALID` |

## Example — Standard, Bun + Hono + Drizzle (device enrolment and auth)

```ts
const Sha256 = (Value: string) => createHash("sha256").update(Value).digest("hex")

export const KioskEnroll = new Hono().post(
  "/devices/enroll",
  RateLimit("DeviceEnroll", 10),
  zValidator("json", z.object({ Code: z.string().regex(/^[A-HJ-NP-Z2-9]{10}$/), Name: z.string().trim().min(1).max(60) })),
  async (c) => {
    const { Code, Name } = c.req.valid("json")
    const Token = randomBytes(32).toString("base64url")
    const Device = await db.transaction(async (Tx) => {
      const [Enrollment] = await Tx.update(DeviceEnrollments)
        .set({ UsedAt: sql`now()` })
        .where(and(eq(DeviceEnrollments.CodeHash, Sha256(Code)), isNull(DeviceEnrollments.UsedAt), gt(DeviceEnrollments.ExpiresAt, sql`now()`)))
        .returning()
      if (!Enrollment) return null
      const [Row] = await Tx.insert(Devices)
        .values({ TenantId: Enrollment.TenantId, BranchId: Enrollment.BranchId, Kind: Enrollment.Kind, Name, TokenHash: Sha256(Token) })
        .returning({ Id: Devices.Id, Kind: Devices.Kind })
      return Row
    })
    if (!Device) return c.json(ErrorBody("ENROLLMENT_INVALID"), 404)
    return c.json({ Data: { DeviceId: Device.Id, Kind: Device.Kind, DeviceToken: Token } }, 201)
  },
)

export const RequireDevice = (Kinds: string[]): MiddlewareHandler<TEnv> => async (c, next) => {
  const Header = c.req.header("Authorization") ?? ""
  const Token = Header.startsWith("Device ") ? Header.slice(7) : ""
  if (!Token) return c.json(ErrorBody("AUTH_REQUIRED"), 401)
  if (Token.length < 20 || Token.length > 100) return c.json(ErrorBody("AUTH_INVALID"), 401)
  const [Device] = await db.select({ Id: Devices.Id, TenantId: Devices.TenantId, BranchId: Devices.BranchId, Kind: Devices.Kind, LastSeenAt: Devices.LastSeenAt })
    .from(Devices).where(and(eq(Devices.TokenHash, Sha256(Token)), isNull(Devices.RevokedAt))).limit(1)
  if (!Device || !Kinds.includes(Device.Kind)) return c.json(ErrorBody("AUTH_INVALID"), 401)
  if (!Device.LastSeenAt || Date.now() - Device.LastSeenAt.getTime() > 5 * 60_000) {
    await db.update(Devices).set({ LastSeenAt: sql`now()` }).where(and(eq(Devices.Id, Device.Id), eq(Devices.TenantId, Device.TenantId)))
  }
  c.set("Device", { Id: Device.Id, TenantId: Device.TenantId, BranchId: Device.BranchId, Kind: Device.Kind })
  await next()
}
```

```tsx
export function KioskSession({ IdleMs, OnIdle, children }: { IdleMs: number; OnIdle: () => void; children: ReactNode }) {
  useKeepAwake()
  const Timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const Arm = useCallback(() => {
    if (Timer.current) clearTimeout(Timer.current)
    Timer.current = setTimeout(OnIdle, IdleMs)
  }, [IdleMs, OnIdle])
  useEffect(() => {
    Arm()
    const Sub = AppState.addEventListener("change", (S) => { if (S === "active") Arm() })
    return () => { Sub.remove(); if (Timer.current) clearTimeout(Timer.current) }
  }, [Arm])
  return <View style={{ flex: 1 }} onTouchStart={Arm}>{children}</View>
}
```

Typechecked: the server part with `hono` 4, `drizzle-orm` 0.45 and `zod` 4 (`db`, `ErrorBody`, `RateLimit`, `TEnv` and the two tables are the project's own; `TokenHash` and `CodeHash` have unique indexes); the client part with React Native 0.81 and `expo-keep-awake` 15. Every kiosk route reads tenant and branch from `c.get("Device")` and filters by both. Token hashes need no slow hash: the token is 256 random bits. `OnIdle` clears the cart and navigates to the start screen.

Other stacks: Flutter with `wakelock_plus` and the same server contract; native Android kiosks call `startLockTask()` once the app is device owner.

## Verify

- [ ] `[M]` A kiosk token calling an admin endpoint gets `401`; calling another branch's order gets `404`.
- [ ] `[M]` After 90 s idle the cart and phone field are empty.
- [ ] `[M]` A revoked device is back at the enrolment screen after its next request, with local data wiped.
- [ ] `[S]` On a provisioned Android tablet, the status bar, home and recents do not leave the app.
- [ ] `[S]` Five wrong PINs lock that staff member on that device and create audit rows.
- [ ] `[A]` A new tablet enrolled by QR reaches the start screen without typing.

## Pitfalls

- **Staff account left signed in on the kiosk** → anyone can act as that person → device identity plus per-action PIN.
- **Kiosk mode in app code only** → escaped through notifications or the back gesture → OS lock task / single-app mode via MDM.
- **Device token stored in plain text on the server** → a database leak enrols an attacker's tablet → store the hash.
- **No idle reset** → the next customer sees the last one's phone and order → reset with a warning.

## Related

`mobile/token-storage-auth.md` · `mobile/bluetooth-printers.md` · `mobile/force-update.md` · `domains/restaurants/offline-pos.md` · `domains/hr/attendance-shifts.md` · `backend/api/realtime-sse.md` · `security/brute-force-lockout.md` · `backend/data/audit-log.md`
