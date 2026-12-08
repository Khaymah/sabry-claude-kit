# Background tasks in the mobile app

- **Situation:** "sync the orders while the app is closed", refresh data every few hours, upload queued photos later, "the background job never runs on iPhone", "it stops on Xiaomi / Oppo / Huawei", Expo `expo-background-task`, WorkManager, BGTaskScheduler, a job that ran twice, a task that runs after the user logged out.
- **Skip when:** continuous location (`mobile/background-location.md`); a reminder at an exact time (`mobile/local-notifications.md`); the sync protocol itself (`mobile/offline-sync.md`). If the work can wait until the user opens the app, do it on open and skip this file.
- **Decision:** background work is a best-effort extra, never the only trigger: the same idempotent `RunSync` runs on app open, on resume and on reconnect, and the OS scheduler (`expo-background-task`: WorkManager on Android, BGTaskScheduler on iOS) only adds opportunistic runs. Each run holds a lease in the local database so foreground and background never work at once, finishes inside a 25-second budget, resumes from where it stopped, and reaches the server with the same idempotency keys as the foreground. The project's scheduler library wins; idempotency, the lease and logout cleanup are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | No background task: sync on open, resume and reconnect |
| Standard | Offline-first or field apps: one periodic background task for push/pull, lease, budget, logout cleanup |
| Advanced | Large uploads or many devices: native background upload sessions, silent push nudges, per-device health reporting |

## Rules

### Minimum — always, never cut

- Every piece of work the app may do in the background also runs on open, resume and reconnect; a feature that only works if the OS schedules a task is broken on iOS and on aggressive Android brands.
- The work is idempotent and resumable: each queued item has its own idempotency key (`MutationId`, `mobile/offline-sync.md`), progress is saved after each item, and a killed run loses at most the item in flight.
- Never put the meaning of time in the task ("send the reminder at 9:00", "mark the shift late at 9:15"): exact-time actions belong to the server or to scheduled local notifications.
- The server treats a background request like any other: session auth, tenant from the session, validation, rate limits. A background run never gets a special endpoint with weaker checks.

### Standard — adds

- One periodic task (`registerTaskAsync(Name, { minimumInterval: 30 })`, minutes; 15 is the floor and the OS treats the value as a minimum), defined at module top level with `TaskManager.defineTask` in a file imported by the entry point, so a headless start finds it.
- A lease row in the local database (`Sync`, a random run id per run, expiry 2 minutes) taken before work and released in `finally` by that run id only; a second runner (foreground plus background, or two headless starts) returns `Busy` instead of sending the same queue.
- Budget: stop starting new items after 23 s and abort in-flight requests at 25 s (iOS may stop the process at any time; `addExpirationListener` saves state there); requests have their own 10 s timeouts.
- Push before pull; a run with items left over records `Remaining` and the next run continues.
- The token the task uses is written and read with `keychainAccessible: AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`, because the task may run while the phone is locked; a token that requires biometrics or `WHEN_UNLOCKED` is not used in the background (the run ends quietly).
- Logout unregisters the task, deletes the token and the user's local queue (after the user chose sync or discard, `mobile/offline-sync.md`); a task that wakes after logout finds no token and returns `Success` without network calls.
- The app shows "last synced at" from the last successful run, and a field user can tap "sync now"; support asks for this value first.
- iOS: the plugin adds the `processing` background mode; these tasks run at the system's choice (often charging and idle). Android: WorkManager honours Doze; brands with battery killers need the user to exempt the app, explained once in settings (never forced).

### Advanced — adds

- Large uploads (photos, proofs of delivery) use the OS background transfer (iOS background URLSession, Android WorkManager with a foreground notification) with resumable or chunked uploads (`backend/files/uploads.md`).
- A silent push may nudge a sync for urgent changes; it is rate-limited by the OS and never relied on (`domains/messaging/push.md`).
- Devices report `LastSyncAt`, pending count and build on each sync; the server lists devices that have not synced for 24 hours.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User swiped the app away on iPhone and does not open it for two days | No background runs (iOS does not wake force-quit apps for these tasks); everything syncs on next open within the first seconds |
| Xiaomi phone with battery saver kills the app | Background runs rare or none; sync on open and reconnect still delivers; settings screen explains the exemption once |
| Foreground "sync now" while the background task is running | Lease held by the background run; foreground shows "syncing" and waits for it, no second sender |
| Process killed after the server applied an item but before the local status was saved | Next run resends the same `MutationId`; the server replays the stored result; one record |
| Task wakes while the phone is locked | Token stored with `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` is readable after the first unlock since boot; before that the run ends with nothing sent |
| Task wakes after the user logged out | No token; returns `Success` with no request; the task was also unregistered at logout |
| Server answers `401` in the background (refresh token revoked) | Run stops, keeps the queue, marks "sign in required"; no retry loop |
| Attacker: a modified app calls the sync endpoints in a tight background loop with another tenant's record ids | Rate limit per device returns `429`; tenant comes from the session, so foreign ids return `404` per item; nothing is written |
| Data at 100×: 5,000 queued items, 20,000 devices whose tasks fire overnight | 23 s budget per run, batches of 100, resumable; server rate limits per device and spreads load because WorkManager and iOS stagger runs; pull pages use the `(TenantId, ChangeSeq)` index |
| Twice / parallel: two headless starts on Android run the task at once | The local lease lets one through; the other returns `Busy`; server idempotency covers a lease that expired mid-run |

## Example — Standard, Expo SDK 54 + `expo-background-task`

```ts
import * as BackgroundTask from "expo-background-task"
import * as TaskManager from "expo-task-manager"
import * as SecureStore from "expo-secure-store"
import * as Crypto from "expo-crypto"

export const SYNC_TASK = "OutboxSync"
const BUDGET_MS = 25_000

export async function RunSync(Owner: "Foreground" | "Background") {
  const RunId = `${Owner}:${Crypto.randomUUID()}`
  if (!(await LocalDb.AcquireLease("Sync", RunId, 120_000))) return "Busy"
  const Controller = new AbortController()
  const Timer = setTimeout(() => Controller.abort(), BUDGET_MS)
  try {
    const Deadline = Date.now() + BUDGET_MS - 2_000
    const Push = await FlushOutbox({ Deadline, Signal: Controller.signal })
    if (Push.Remaining === 0 && Date.now() < Deadline) await PullChanges({ Deadline, Signal: Controller.signal })
    await LocalDb.SetMeta("LastSyncAt", new Date().toISOString())
    return "Done"
  } finally {
    clearTimeout(Timer)
    await LocalDb.ReleaseLease("Sync", RunId)
  }
}

TaskManager.defineTask(SYNC_TASK, async () => {
  try {
    const Token = await SecureStore.getItemAsync("RefreshToken", { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY })
    if (!Token) return BackgroundTask.BackgroundTaskResult.Success
    await RunSync("Background")
    return BackgroundTask.BackgroundTaskResult.Success
  } catch {
    return BackgroundTask.BackgroundTaskResult.Failed
  }
})

export async function EnableBackgroundSync() {
  const Status = await BackgroundTask.getStatusAsync()
  if (Status !== BackgroundTask.BackgroundTaskStatus.Available) return false
  if (!(await TaskManager.isTaskRegisteredAsync(SYNC_TASK))) await BackgroundTask.registerTaskAsync(SYNC_TASK, { minimumInterval: 30 })
  return true
}

export async function DisableBackgroundSync() {
  if (await TaskManager.isTaskRegisteredAsync(SYNC_TASK)) await BackgroundTask.unregisterTaskAsync(SYNC_TASK)
}
```

Typechecked against `expo-background-task` 1.0, `expo-task-manager` 14, `expo-secure-store` 15 and `expo-crypto` 15. `LocalDb.AcquireLease` is one conditional `UPDATE` on a local SQLite row (`SET Owner = RunId, Expiry = now + 2 min WHERE Name = 'Sync' AND Expiry < now`, the row created once at install) and reports whether it changed a row, so two runs, even two background runs, cannot both take it; `ReleaseLease` clears it only `WHERE Owner = RunId`. `FlushOutbox` and `PullChanges` are the sync functions of `mobile/offline-sync.md` and check `Deadline` before each batch. `RunSync("Foreground")` is called on open, resume and reconnect. `BackgroundTask.triggerTaskWorkerForTestingAsync()` runs the task in debug builds.

Other stacks: bare React Native with `react-native-background-fetch`; Flutter with `workmanager`; native Android `WorkManager` with `PeriodicWorkRequest` and network constraints.

## Verify

- [ ] `[M]` With background tasks disabled, every queued item still syncs within seconds of opening the app.
- [ ] `[S]` Trigger the task (`triggerTaskWorkerForTestingAsync`) while a foreground sync runs: one runner, the other returns `Busy`.
- [ ] `[S]` Kill the app mid-run, reopen: no duplicate records on the server.
- [ ] `[S]` Log out, trigger the task: no network request is made.
- [ ] `[A]` The server's stale-device list shows a test device that has been offline for 24 hours.

## Pitfalls

- **Background task as the only sync** → data stuck on iPhones and Xiaomis → sync on open, resume and reconnect too.
- **`defineTask` inside a component** → headless start finds no task → module top level, imported by the entry file.
- **In-memory "isSyncing" flag, or a lease keyed by "Background"** → two runs both sync → lease in the local database keyed by a random run id.
- **Token with `WHEN_UNLOCKED` read in the task** → silent failures at night → `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` for the background token.

## Related

`mobile/offline-sync.md` · `mobile/background-location.md` · `mobile/local-notifications.md` · `mobile/token-storage-auth.md` · `backend/reliability/idempotency.md` · `backend/reliability/rate-limit.md` · `domains/messaging/push.md`
