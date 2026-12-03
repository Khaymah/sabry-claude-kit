# AML transaction monitoring

- **Situation:** after the money moved, finding patterns compliance must look at: many cash deposits just under a reporting threshold, money in and straight out (mule accounts), many senders to one wallet, a dormant account suddenly busy, volume far above the declared income, alerts, cases, suspicious transaction reports (STR, "اخطار عن معاملة مشبوهة"), "التنبيهات كتير ومحدش بيراجعها".
- **Skip when:** blocking a payment in real time (`domains/fintech/fraud-velocity-rules.md`); name screening against lists (`domains/fintech/aml-sanctions-screening.md`); a partner bank monitors and files for us (store its requests and our responses).
- **Decision:** monitoring is a batch over closed business dates: the end-of-day run builds per-identity daily fact rows from the ledger, versioned scenario rules read windows of those facts and write alerts deduplicated per identity, scenario and window, alerts are grouped into one case per identity, and every analyst action and STR filing is an insert-only record with four-eyes on closing high-risk cases. Scenarios, thresholds, reporting thresholds, STR deadlines and retention are dated configuration confirmed with the compliance officer against the AML law and current EMLCU and CBE/FRA instructions; names and codes the project uses win, while identity-level aggregation, dedupe, no tipping off and the audit trail stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few scenarios as daily reports reviewed by a compliance officer |
| Standard | Fact tables, versioned scenarios, alerts and cases, SLA, STR records |
| Advanced | Risk-based thresholds per segment, shadow tuning, network (linked-account) scenarios, regulator exports |

## Rules

### Minimum — always, never cut

- Monitor identities, not accounts: facts aggregate every wallet of the same `IdentityKey` (keyed national ID hash); agents and merchants are their own subjects.
- `MonitoringFacts (TenantId, IdentityKey, BusinessDate, TxnKind, Direction, Count, AmountMinor, MaxMinor)` unique `(TenantId, IdentityKey, BusinessDate, TxnKind, Direction)`, built from `Postings`/`Journals` of the closed date (`domains/fintech/wallet-double-entry.md`) by the end-of-day run (`domains/fintech/end-of-day-cutoffs.md`), never from live tables during the day.
- `Scenarios (Id, Version, Kind, Params, EffectiveFrom, Mode)` with `Mode` `Live` or `Shadow`; parameters are data, never constants in code.
- `MonitoringAlerts (TenantId, IdentityKey, ScenarioId, ScenarioVersion, WindowStart, WindowEnd, Evidence, Score, Status)` unique `(TenantId, IdentityKey, ScenarioId, WindowEnd)`; re-running a date creates nothing new. A later alert for the same identity and scenario needs evidence dated after the previous alert's `WindowEnd`, so a sliding window never re-alerts on the same deposits; the identity's case groups them.
- Alerts are never shown to the customer, support or agents; actions that follow (holds, closure) use generic wording (no tipping off).
- Case decisions: `CaseActions (CaseId, Kind, ActorId, At, Note)` insert-only; closing with no action above the risk threshold, and filing an STR, need two different analysts with `Compliance.Decide` (`backend/auth/rbac.md`).
- STR filings record the date filed, the channel reference and the analysts; the deadline from detection is a dated `ReportingRules` row and the case shows the time left.

### Standard — adds

- Starter scenarios (parameters from compliance): `Structuring` (count of cash-ins in a band just below the reporting threshold over N days), `RapidInOut` (outflow at least X% of inflow within 48 hours), `FanIn` (distinct senders above N in 7 days), `FanOut`, `Dormant` (no activity 180 days, then volume above N), `IncomeMismatch` (30-day inflow above the declared monthly income × k), `RoundAmounts`, `AgentConcentration` (one agent above X% of an identity's cash-ins).
- Volume scenarios read windows of fact rows (sum of daily rows), so a 30-day window is 30 rows per identity, not millions of postings; band scenarios such as `Structuring` read only that kind's journals in the window. `FanIn`/`FanOut` count distinct keys in a daily `CounterpartyFacts (TenantId, IdentityKey, BusinessDate, Direction, CounterpartyKey)` unique set.
- Cases group open alerts per identity; one open case per identity (partial unique); SLA timers per risk tier (`backend/workflows/sla-timers.md`).
- New scenario versions run in `Shadow` for at least one full window; their alert volume and hit rate are compared before going `Live`.
- Late events posted on a later business date are monitored in that date's facts; facts of closed dates are never edited.
- Evidence stores the fact rows and transaction ids that triggered the alert, so the decision can be reproduced after scenarios change.

### Advanced — adds

- Linked-identity scenarios: identities sharing a device, a phone history or a payout bank account are monitored as a network for fan-in and rapid movement.
- Risk-based parameters per customer risk tier (from KYC and screening); a tier change applies from the next run.
- Regulator exports of alerts, cases and STRs per period from the insert-only rows.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Eight cash-ins of 9,900.00 in five days, threshold row at 10,000.00 (example value) | `Structuring` alert on the identity with all eight transaction ids as evidence |
| The same deposits spread over three wallets of one person and four agents | Facts aggregate by `IdentityKey`, so the pattern is the same; `AgentConcentration` and `Structuring` both see it |
| 50 new accounts each receive 2,000.00 from different people and cash out within hours | `FanIn` and `RapidInOut` per identity; the Advanced network scenario links them by device |
| Monitoring run for a date re-executed after a crash | Unique `(TenantId, IdentityKey, ScenarioId, WindowEnd)`: no duplicate alerts; facts upserted to the same values |
| Analyst closed an alert yesterday as no action; today's window still includes the same deposits | No new alert: the window has no deposit after the last alert's `WindowEnd`; a new deposit that pushes the scenario over again raises one, grouped into the identity's case |
| A transaction for date D posted late on D+1 | Counted in D+1 facts; D's facts and alerts are not rewritten |
| Scenario parameters changed mid-month | New version from `EffectiveFrom`; alerts keep the version they ran with |
| Insider: an analyst closes the alert of a relative, or one analyst files and closes alone | Analyst cannot act on declared relations; closing high-risk and filing need a second analyst: `403 DECISION_NOT_ALLOWED` |
| Support agent or the customer asks why the account is restricted | Generic answer; the support tool shows no alert or case data without the compliance role |
| Analyst of tenant A opens a case of tenant B | `404 CASE_NOT_FOUND`; all queries filter `TenantId` |
| Data at 100×: 5M identities, 20M postings a day | Facts built with one grouped `INSERT … SELECT` per business date in identity-hash batches; scenarios scan fact rows on `(TenantId, BusinessDate, TxnKind)` and `(TenantId, IdentityKey, BusinessDate)`; old facts partitioned by month |
| Twice / parallel: two monitoring workers for the same date | Advisory lock per tenant and date; unique keys make a second pass a no-op |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function BuildFacts(Tx: TTx, TenantId: string, BusinessDate: string) {
  await Tx.execute(sql`
    INSERT INTO "MonitoringFacts" ("TenantId", "IdentityKey", "BusinessDate", "TxnKind", "Direction", "Count", "AmountMinor", "MaxMinor")
    SELECT J."TenantId", C."IdentityKey", J."BusinessDate", J."Kind",
           CASE WHEN P."AmountMinor" < 0 THEN 'In' ELSE 'Out' END,
           count(*), SUM(ABS(P."AmountMinor")), MAX(ABS(P."AmountMinor"))
    FROM "Journals" J
    JOIN "Postings" P ON P."JournalId" = J."Id"
    JOIN "LedgerAccounts" A ON A."Id" = P."AccountId" AND A."TenantId" = J."TenantId" AND A."Kind" = 'CustomerWallet'
    JOIN "Customers" C ON C."Id" = A."OwnerId" AND C."TenantId" = J."TenantId"
    WHERE J."TenantId" = ${TenantId} AND J."BusinessDate" = ${BusinessDate}::date
    GROUP BY J."TenantId", C."IdentityKey", J."BusinessDate", J."Kind", CASE WHEN P."AmountMinor" < 0 THEN 'In' ELSE 'Out' END
    ON CONFLICT ("TenantId", "IdentityKey", "BusinessDate", "TxnKind", "Direction")
    DO UPDATE SET "Count" = EXCLUDED."Count", "AmountMinor" = EXCLUDED."AmountMinor", "MaxMinor" = EXCLUDED."MaxMinor"`)
}

export async function RunStructuring(Tx: TTx, TenantId: string, Scenario: TStructuringScenario, WindowEnd: string) {
  return Tx.execute<{ IdentityKey: string }>(sql`
    INSERT INTO "MonitoringAlerts" ("TenantId", "IdentityKey", "ScenarioId", "ScenarioVersion", "WindowStart", "WindowEnd", "Evidence", "Score", "Status")
    SELECT ${TenantId}, C."IdentityKey", ${Scenario.Id}, ${Scenario.Version},
           ${WindowEnd}::date - ${Scenario.Days - 1}::int, ${WindowEnd}::date,
           jsonb_build_object('JournalIds', jsonb_agg(J."Id"), 'AmountMinor', SUM(-P."AmountMinor")::text), count(*), ${Scenario.Mode === "Live" ? "Open" : "Shadow"}
    FROM "Journals" J
    JOIN "Postings" P ON P."JournalId" = J."Id"
    JOIN "LedgerAccounts" A ON A."Id" = P."AccountId" AND A."TenantId" = J."TenantId" AND A."Kind" = 'CustomerWallet'
    JOIN "Customers" C ON C."Id" = A."OwnerId" AND C."TenantId" = J."TenantId"
    WHERE J."TenantId" = ${TenantId} AND J."Kind" = 'CashIn'
      AND J."BusinessDate" BETWEEN ${WindowEnd}::date - ${Scenario.Days - 1}::int AND ${WindowEnd}::date
      AND -P."AmountMinor" >= ${Scenario.BandFromMinor} AND -P."AmountMinor" < ${Scenario.ThresholdMinor}
    GROUP BY C."IdentityKey"
    HAVING count(*) >= ${Scenario.MinCount}
      AND MAX(J."BusinessDate") > COALESCE((SELECT MAX(O."WindowEnd") FROM "MonitoringAlerts" O
        WHERE O."TenantId" = ${TenantId} AND O."IdentityKey" = C."IdentityKey" AND O."ScenarioId" = ${Scenario.Id}), '-infinity'::date)
    ON CONFLICT ("TenantId", "IdentityKey", "ScenarioId", "WindowEnd") DO NOTHING
    RETURNING "IdentityKey"`)
}
```

A wallet's liability account is credited (negative posting) when money comes in, hence the sign tests. `Structuring` reads cash-in journals of the window directly, a small subset found by an index on `Journals (TenantId, Kind, BusinessDate)`, because a band test needs individual amounts; volume scenarios (`FanIn`, `RapidInOut`, `IncomeMismatch`) read only `MonitoringFacts`. Shadow versions write `Status = 'Shadow'` and never open cases. The `::int` casts matter: an untyped parameter after `date -` is read as a `date`, and the query fails with `operator does not exist: date >= integer`. Ran on PostgreSQL 16: eight 9,900.00 cash-ins over five days across two wallets of one identity give one alert with eight journal ids; re-running the date and the next day's window add nothing.

Other stacks: daily facts per identity plus set-based scenario queries over windows, in any warehouse or database.

## Verify

- [ ] `[M]` The seeded structuring pattern across two wallets and three agents of one identity raises exactly one alert.
- [ ] `[M]` Re-running a business date creates no new alerts.
- [ ] `[M]` No customer-facing endpoint or notification exposes alert or case fields.
- [ ] `[S]` A shadow scenario writes shadow alerts and never opens cases.
- [ ] `[S]` Closing a high-risk case with one analyst is refused.
- [ ] `[A]` Accounts sharing a device are evaluated as one network for fan-in.

## Pitfalls

- **Scenarios querying raw postings for every window** → nightly run never finishes → daily facts per identity.
- **Alert per day for the same ongoing pattern** → analysts drown and miss real cases → dedupe per window and absorb into the open alert.
- **Monitoring per account** → structuring across accounts and agents is invisible → identity key.
- **Thresholds hard-coded from a circular** → stale the day the rule changes → dated scenario versions.

## Related

`domains/fintech/aml-sanctions-screening.md` · `domains/fintech/fraud-velocity-rules.md` · `domains/fintech/kyc-onboarding.md` · `domains/fintech/end-of-day-cutoffs.md` · `domains/fintech/agent-cash-in-out.md` · `domains/fintech/wallet-double-entry.md` · `backend/workflows/sla-timers.md` · `backend/data/partitioning-time-series.md`
