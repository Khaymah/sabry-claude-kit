# Free trials

- **Situation:** "14-day free trial", trial with or without a card, trial ending reminders, converting to paid, extending a trial for a sales lead, the same person signing up again for another free trial.
- **Skip when:** the provider runs trials (Stripe `trial_end`) and we only mirror its status; or there is a free plan with no time limit (that is a plan, `domains/saas/plans-limits.md`).
- **Decision:** a trial is the subscription in status `trialing` with a `TrialEndsAt timestamptz` (`domains/billing/subscriptions.md`); its end is computed once at start from the tenant zone's end of day, extensions are explicit audited changes, a job moves it to `active` (paid) or `expired` exactly once, and "one trial per" rules are unique constraints on normalised identifiers, not checks in code. Trial length, statuses and codes below are defaults when the project has none; the owner's rules and existing code win. Tenant filter, atomic transitions and idempotent conversion charges stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Fixed trial length, manual conversion, no card at signup |
| Standard | Reminders, automatic conversion with a card or expiry without one, extensions, abuse limits |
| Advanced | Trials per plan or feature, reverse trials (start on top plan, fall to free), scoring signups for abuse |

## Rules

### Minimum — always, never cut

- Trial state lives on the subscription: `Status = 'trialing'`, `TrialStartedAt`, `TrialEndsAt`; access checks read the status and the date on the server, never a flag stored in the client.
- `TrialEndsAt` = end of day N in the tenant zone (default 14 days, `Africa/Cairo`, `backend/data/time-zones.md`), stored as an instant; the UI shows days left from it.
- A tenant gets one trial: unique partial index on `Subscriptions(TenantId) WHERE "TrialStartedAt" IS NOT NULL`; starting a second → `409 TRIAL_ALREADY_USED`.
- After expiry without payment, data is kept (read-only by default) for a retention period, never deleted on day 15 (`domains/saas/tenant-offboarding.md`).

### Standard — adds

- Statuses: `trialing → active` (paid), `trialing → expired` (no payment), `expired → active` (pays later). `expired` is added to the subscription transition map of `domains/billing/subscriptions.md` (or the project's own "trial ended" status is used); transitions go through that single status function with `UPDATE … WHERE "Status" = $from RETURNING`.
- End-of-trial job runs often (default every 15 minutes), selects `trialing` rows past `TrialEndsAt` with `FOR UPDATE SKIP LOCKED`, and converts or expires each in its own transaction.
- With a card on file: conversion charges the first period through the billing run, idempotent per `(SubscriptionId, PeriodStart)` (`domains/billing/subscriptions.md`); a failed charge moves to `past_due` and dunning (`domains/billing/dunning.md`), not to `expired`.
- Without a card: `expired`, read-only, upgrade prompt. "Pay now" during the trial ends the trial immediately and starts the paid period from now unless the owner chose "keep the free days".
- Reminders at fixed offsets (default 7, 3 and 1 day before, plus at expiry) as delayed jobs carrying the `TrialEndsAt` they were made for, deduplicated by `singletonKey = TrialReminder:<SubId>:<Offset>:<TrialEndsAt ISO>` on a queue created with `policy: "short"` (pg-boss ignores the key on `standard` queues); the handler re-reads `TrialEndsAt` and skips if it changed or the tenant converted.
- Extension: staff with `Trials.Extend` set a new `TrialEndsAt` later than the current one, with a reason; capped (default total 60 days); audited (`backend/data/audit-log.md`). Extending an `expired` trial reactivates it to `trialing`.
- Abuse: one trial per verified email domain for business plans only if the owner wants it; at most one trial per normalised email (Gmail dots and `+tags` removed) and per verified phone (`TrialClaims` with unique keys). Disposable-email domains blocked from trials.
- Plan change during trial changes the plan, not the trial end.

### Advanced — adds

- Reverse trial: start on the top plan, at expiry move to the free plan, applying its limits as over-limit (`domains/saas/plans-limits.md`).
- Signup risk score (IP, device, card fingerprint reuse) to require a card for risky signups.
- Card fingerprint from the provider stored to block repeated trials with the same card.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Signup on Dec 3 at 23:40 Cairo, 14-day trial | Ends Dec 17 23:59:59 Cairo (21:59:59Z), not 14×24h from signup and not UTC midnight |
| User pays on the last trial day | Trial ends now, paid period starts now (default); the end-of-trial job finds `active` and does nothing |
| Card charge at conversion fails | `past_due` and dunning; access per the grace rules, not immediate lock-out |
| Staff extends by 7 days after the 3-day reminder was queued | Reminder handler sees a new `TrialEndsAt` and skips; new reminders follow the new date |
| Extension to a date earlier than the current end | `422`; shortening is a separate action with its own permission |
| Same person signs up with `ali.m+2@gmail.com` after `alim@gmail.com` | Normalised to the same claim key; `409 TRIAL_ALREADY_USED`, offered the paid plan |
| Tenant from before trials existed, no `TrialStartedAt` | Treated as never trialled only if the owner agrees; default: marked used by migration |
| Expired tenant tries to create a record | `402` or the project's code with an upgrade prompt; reads still work |
| Data at 100×: 20k trials ending on the same day | Job loops batches of 200 until none are due, reading partial index `("TrialEndsAt") WHERE "Status" = 'trialing'`, with `SKIP LOCKED`; each conversion in its own transaction; charges queued, not inline |
| Twice / parallel: two job workers process the same expiring trial | `FOR UPDATE SKIP LOCKED` plus the `WHERE "Status" = 'trialing'` transition: one converts, the other sees no row |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function StartTrial(Tx: TTx, TenantId: string, PlanId: string, EmailKey: string, Zone: string, Days = 14) {
  const Claimed = await Tx.insert(TrialClaims).values({ Kind: "email", Key: EmailKey, TenantId }).onConflictDoNothing().returning()
  if (!Claimed.length) throw new AppError("TRIAL_ALREADY_USED", 409)
  const EndsAt = EndOfLocalDay(AddLocalDays(new Date(), Days, Zone), Zone)
  const [Sub] = await Tx.insert(Subscriptions).values({
    TenantId, PlanId, Status: "trialing", TrialStartedAt: new Date(), TrialEndsAt: EndsAt,
  }).returning()
  return Sub
}

export async function EndTrials(Now: Date) {
  let After = new Date(0)
  for (;;) {
    const Due = await db.select({ Id: Subscriptions.Id, EndsAt: Subscriptions.TrialEndsAt }).from(Subscriptions)
      .where(and(eq(Subscriptions.Status, "trialing"), gt(Subscriptions.TrialEndsAt, After), lte(Subscriptions.TrialEndsAt, Now)))
      .orderBy(Subscriptions.TrialEndsAt).limit(200)
    if (Due.length === 0) return
    for (const { Id } of Due) {
      await db.transaction(async (Tx) => {
        const [Sub] = await Tx.select().from(Subscriptions)
          .where(and(eq(Subscriptions.Id, Id), eq(Subscriptions.Status, "trialing"))).for("update", { skipLocked: true })
        if (!Sub) return
        if (await HasPaymentMethod(Tx, Sub.TenantId)) return SetStatus(Tx, Sub.Id, "trialing", "active")
        return SetStatus(Tx, Sub.Id, "trialing", "expired")
      })
    }
    After = Due[Due.length - 1].EndsAt
  }
}
```

The cursor on `TrialEndsAt` moves forward each batch, so a row skipped because another worker holds it never makes the loop spin. Moving to `active` makes the subscription due; the billing run charges the first period idempotently.

## Verify

- [ ] `[M]` A second trial for the same tenant or normalised email returns 409.
- [ ] `[S]` Trial ends at Cairo end of day; the job converts or expires it once, even with two workers.
- [ ] `[S]` Extending moves reminders; no reminder is sent for the old date.
- [ ] `[S]` Expired tenant keeps read access to all data.
- [ ] `[A]` Reverse trial lands on the free plan with over-limit flags, nothing deleted.

## Pitfalls

- **Trial end computed on every request from signup + 14×24h** → ends mid-afternoon in Cairo, shifts with zone changes → stored end of local day.
- **`if (user.hadTrial)` check** → two parallel signups both get trials → unique claim rows.
- **Deleting data at expiry** → lost customers who would have paid next week → read-only and retention.

## Related

`domains/billing/subscriptions.md` · `domains/billing/dunning.md` · `domains/saas/plans-limits.md` · `domains/saas/tenant-onboarding.md` · `backend/data/time-zones.md`
