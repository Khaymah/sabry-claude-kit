# Local notifications and on-device reminders

- **Situation:** remind the user of an appointment, a delivery window, a medicine dose or a daily task without a server push, "the reminder came for a cancelled appointment", "reminders stopped after 64", wrong time after travelling or a DST change, a reminder showing private details on the lock screen, reminders still firing after logout.
- **Skip when:** the message depends on something that happens on the server after scheduling (order shipped, new chat message): that is a push (`domains/messaging/push.md`). Server-side reminder rules (when, how many, which channel) live in `domains/booking/reminders-confirmations.md`.
- **Decision:** the server owns which reminders exist (id, absolute UTC fire time, version, link); the app reconciles its scheduled local notifications with that list on every open and sync, using deterministic identifiers (`Reminder:<Id>:<Version>`) so reconciling twice changes nothing, schedules only the soonest 50 inside 30 days, cancels everything on logout, and shows generic text on the lock screen unless the user opts in. A reminder type is delivered by one channel only (local or push), never both. Personal habit reminders the user sets on the device ("every day at 8") are the only ones created and kept locally.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few reminders: deterministic ids, cancel on change and logout, permission asked in context |
| Standard | Appointments or deliveries from the server: reconcile on open and sync, cap and horizon, Android channels, private lock-screen text |
| Advanced | Health or regulated reminders, many per user: delivery confirmation, fallback push when the device has not synced, per-type settings |

## Rules

### Minimum — always, never cut

- Every scheduled notification has an identifier derived from the reminder (`Reminder:<Id>:<Version>`); scheduling the same reminder twice replaces or skips, never duplicates.
- Cancelling or rescheduling the underlying record cancels its notification on the next reconcile; a cancelled appointment never reminds.
- Logout and account switch cancel every scheduled reminder and clear delivered ones; nothing of user A fires for user B.
- Notification permission is requested when the user turns on a reminder or books something (Android 13+ needs `POST_NOTIFICATIONS` at runtime); denial keeps the feature working without reminders and shows how to enable it in settings.
- Lock-screen text is generic by default ("لديك موعد غدًا"); names, diagnoses, amounts and addresses appear only if the user opted in, and never for records marked sensitive (health, finance).
- The payload carries a route path only (`data.Link`), opened through the allow-list of `mobile/push-deep-links.md`; the screen loads the record from the API, which re-checks tenant and permission.

### Standard — adds

- Server reminders have an absolute UTC `FireAt` computed on the server in the tenant's zone (`backend/data/time-zones.md`); the app schedules a `DATE` trigger for that instant and never recomputes it from local wall-clock time.
- Device-local habits ("every day at 8:00 wherever I am") use `DAILY` / `CALENDAR` triggers in the device zone, stored locally with the user id.
- Reconcile runs on open, after each sync, and after a time-zone or locale change: compute the wanted set (future, inside 30 days, soonest 50), cancel scheduled `Reminder:` ids not in it, schedule missing ones. iOS keeps only the soonest 64 pending local notifications per app; 50 leaves room for habits.
- Android: create channels (`Reminders`, `Habits`) before scheduling; importance and sound are fixed by the user once created, so new behaviour needs a new channel id.
- The reminder list comes from one endpoint (`GET /me/reminders?From=&To=`, at most 31 days, at most 200 rows, tenant from the session), not one request per record.
- Android may delay inexact alarms under Doze by minutes; reminders are scheduled with that tolerance (default 10 minutes or more before the event), and exact alarms are requested only for a real alarm-clock use case the owner approved.

### Advanced — adds

- The app reports which reminders are scheduled (ids and versions) on sync; the server sends a push fallback for a critical reminder whose device has not synced the latest version within 24 hours, and marks the local one superseded.
- Per-type settings (appointments on, promotions off) stored on the server so they follow the user to a new phone.
- Delivered-and-opened is tracked as an analytics event (`mobile/analytics-mobile.md`), never as proof that the patient took the dose.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Appointment cancelled on the web while the phone is offline | Reminder still fires if the phone never syncs before it; on the next sync it is cancelled. For critical cases the server pushes "cancelled" (Advanced) |
| Appointment moved from 10:00 to 12:00 | Version 2 → new identifier scheduled, `Reminder:<Id>:1` cancelled in the same reconcile |
| User flies from Cairo to Dubai | Server appointment reminder fires at the same instant (absolute trigger); the body shows the time in the clinic's zone; daily habits follow the new local time |
| Cairo DST switch between scheduling and the appointment | `FireAt` was computed by the server with zone rules, so the instant is right; no fixed +02:00 offset anywhere |
| User has 300 future appointments (a clinic staff account) | Only the soonest 50 within 30 days are scheduled; reconcile tops up as they fire |
| User A logs out, user B logs in on a shared tablet | All `Reminder:` notifications cancelled and delivered ones cleared at logout; B gets only B's reminders after the first sync |
| Notification permission denied | Feature works; a banner offers settings; nothing is scheduled silently |
| Attacker edits the local reminder link to `/t/other-tenant/appointments/<id>` | The link passes the route allow-list but the API returns `404` for another tenant's id; the "not available" screen shows |
| `GET /me/reminders` with `To` 2 years ahead or 10,000 ids requested | `400 VALIDATION_FAILED`: range at most 31 days, at most 200 rows |
| Data at 100×: 50,000 users open the app at 8 a.m. and reconcile | One indexed query per user on `(TenantId, UserId, FireAt)` returning at most 200 rows; scheduling is local and costs the server nothing |
| Twice / parallel: reconcile triggered by app open and by a sync finishing together | Deterministic identifiers make the second run a no-op; at worst one notification is replaced, never duplicated |

## Example — Standard, Expo + `expo-notifications`

```ts
import * as Notifications from "expo-notifications"
import { Platform } from "react-native"

type TReminder = { Id: string; EntityType: "Appointment" | "Delivery"; FireAt: string; Version: number; Link: string; Sensitive: boolean }

const PREFIX = "Reminder:"
const MAX_PENDING = 50
const HORIZON_MS = 30 * 24 * 60 * 60 * 1000

export async function EnsureChannel() {
  if (Platform.OS !== "android") return
  await Notifications.setNotificationChannelAsync("Reminders", { name: T("Channels.Reminders"), importance: Notifications.AndroidImportance.HIGH })
}

export async function ReconcileReminders(Reminders: TReminder[], ShowDetails: boolean) {
  const Now = Date.now()
  const Wanted = Reminders
    .filter((R) => { const At = Date.parse(R.FireAt); return At > Now + 60_000 && At < Now + HORIZON_MS })
    .sort((A, B) => Date.parse(A.FireAt) - Date.parse(B.FireAt))
    .slice(0, MAX_PENDING)
  const WantedIds = new Map(Wanted.map((R) => [`${PREFIX}${R.Id}:${R.Version}`, R]))
  const Pending = await Notifications.getAllScheduledNotificationsAsync()
  for (const P of Pending) {
    if (P.identifier.startsWith(PREFIX) && !WantedIds.has(P.identifier)) await Notifications.cancelScheduledNotificationAsync(P.identifier)
  }
  const Existing = new Set(Pending.map((P) => P.identifier))
  for (const [Identifier, R] of WantedIds) {
    if (Existing.has(Identifier)) continue
    await Notifications.scheduleNotificationAsync({
      identifier: Identifier,
      content: {
        title: T(`Reminders.${R.EntityType}.Title`),
        body: ShowDetails && !R.Sensitive ? T(`Reminders.${R.EntityType}.Body`) : T("Reminders.Generic"),
        data: { Link: R.Link },
      },
      trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: Date.parse(R.FireAt), channelId: "Reminders" },
    })
  }
}

export async function ClearRemindersOnLogout() {
  const Pending = await Notifications.getAllScheduledNotificationsAsync()
  await Promise.all(Pending.filter((P) => P.identifier.startsWith(PREFIX)).map((P) => Notifications.cancelScheduledNotificationAsync(P.identifier)))
  await Notifications.dismissAllNotificationsAsync()
}
```

Typechecked against `expo-notifications` 0.32 (Expo SDK 54); `T` is the app's catalog function. Tapping the notification goes through the same `OpenLink` as a push (`mobile/push-deep-links.md`). The detailed body text is built from catalog strings and ids already on the device, never from values a link or payload supplied.

Other stacks: `@notifee/react-native` for bare apps (same identifiers and reconcile); Flutter `flutter_local_notifications` with `zonedSchedule` and the `timezone` package.

## Verify

- [ ] `[M]` Cancel an appointment on the web, open the app: its reminder is gone from `getAllScheduledNotificationsAsync()`.
- [ ] `[M]` Logout leaves zero `Reminder:` notifications scheduled.
- [ ] `[M]` The lock screen shows the generic text for a sensitive reminder.
- [ ] `[S]` Reconcile run twice in a row schedules nothing new the second time.
- [ ] `[S]` Change the phone's time zone: the appointment reminder fires at the same UTC instant.
- [ ] `[A]` A device that did not sync a cancellation gets the server's fallback push.

## Pitfalls

- **Random identifiers** → duplicates on every reconcile → `Reminder:<Id>:<Version>`.
- **Scheduling every future reminder** → iOS silently drops all but 64 → soonest 50 inside a horizon, topped up.
- **Local wall-clock math for server appointments** → wrong hour after travel or DST → server's UTC `FireAt`.
- **Both a push and a local reminder for the same event** → two alerts → one channel per reminder type.

## Related

`domains/booking/reminders-confirmations.md` · `domains/messaging/push.md` · `domains/messaging/notifications.md` · `mobile/push-deep-links.md` · `mobile/background-tasks.md` · `backend/data/time-zones.md`
