# Fleet version tracking

- **Situation:** "which clients are still on 3.2", a security fix and "who needs it", a hotfix for three different versions, "this client's contract expired, do we still support them", an EOL notice, "what version is client X on" with nobody sure.
- **Skip when:** a single client or a hosted product (one version is live); license issuing (`onprem/license-file-activation.md`); sales CRM.
- **Decision:** the vendor keeps one internal registry of every installation, a table in our own database, filled from what the client sends us (the license request, the support bundle, the optional update check) and from our own release deliveries, never from remote access into their servers. Backports go only to the last two minor lines, each with a `release/X.Y` branch; hotfixes follow a fixed order across lines and clients; unsupported versions get no fixes and the reason is in the contract. The registry is a table and a saved query, not a product. Dates and counts are defaults when the project has none; the registry holding no client data beyond what the contract allows is absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Up to ~5 clients: one spreadsheet or table, updated on every delivery and support contact |
| Standard | 5-50 clients, several versions: `Installations` table, release branches, hotfix and EOL process, one internal dashboard |
| Advanced | 50+ clients or regulated sectors: automatic fill from the opt-in check, alerts for EOL and unpatched CVEs, quarterly fleet review |

## Rules

### Minimum — always, never cut

- Per installation record: customer, `InstanceId` (from the license), environment (`prod`, `staging`, `dr`), core version, enabled modules with versions, OS and Postgres version, `Network.Mode` (`Online` or `AirGapped`), contact person, last contact date and its source, last support bundle date, maintenance contract status and `SupportUntil`.
- The record is updated at every event: install, upgrade, license renewal, support bundle received, incident. An unknown version is written as `unknown`, never guessed.
- Registry data stays on our side: no telemetry is added to the product for it. Anything the product sends is opt-in, documented, and listed in the contract (`onprem/seats-usage-reporting.md`).
- Every client-facing statement about support ("you are supported", "this fix is for you") is answered from the registry and the contract, not from memory.

### Standard — adds

- Table `Installations (Id, CustomerId, InstanceId, Environment, CoreVersion, Modules jsonb, PgVersion, Os, LastContactAt, LastContactSource, LastBundleAt, ContractStatus, SupportUntil, EolNotifiedAt, Notes)` unique on `(InstanceId, Environment)`; `ContractStatus` is `Active`, `Lapsed` or `None`, set explicitly at every insert; one row per environment, so staging and production are tracked separately, and each has its own license (`Environment: Production` or `Staging`).
- The `Releases (Version, Channel, PublishedAt, EolAt, Sha256)` table is the source for "supported or not": a version is supported when it is on one of the last two minor lines (its line's `EolAt` is in the future) and the installation's `ContractStatus` is `Active` (`onprem/versioning-release-channels.md`).
- One saved query per question: "installations by version", "installations on an EOL line", "contracts ending within 60 days", "no contact for 180 days". The dashboard is those queries in the internal admin, no charts library, no new service.
- Branches: one `release/X.Y` branch per supported MINOR (the last two minor lines only, no LTS); fixes land on `main` first, then are cherry-picked with `git cherry-pick -x` to every supported branch that has the bug; a fix that exists only on a release branch is a bug in the process.
- Hotfix across clients, in this order: (1) reproduce on the oldest supported line affected, (2) fix on `main`, (3) backport to each affected `release/X.Y`, (4) one PATCH bundle per line, signed (`onprem/update-delivery-signing.md`), (5) query `Installations` for affected installations and send each client the bundle for their line with `Upgrade notes`, critical clients first, (6) record `CoreVersion` as they confirm (`practices/hotfix-process.md`).
- EOL notice: sent 6 months before the line's `EolAt` (and again at 3 months and 1 month) to the contact on record, with the upgrade target and the offer to schedule the window; `EolNotifiedAt` records it. A client who ignores it is told in writing the date support ends.
- Support for an unsupported version (EOL line or lapsed contract): the answer is "upgrade, or renew"; diagnosis of the product itself is paid time-and-materials and no code fix is produced for the old line, and there is no extended-support line (`onprem/pricing-contracts-sla.md`).
- `<product>ctl support-bundle` always includes version, modules and `InstanceId`, so the registry is refreshed at every support ticket (`onprem/diagnostics-support-bundle.md`).

### Advanced — adds

- With the opt-in update check enabled, `LastContactAt` and `CoreVersion` fill automatically (`onprem/update-delivery-signing.md`); a client without it stays manual.
- A CVE feed or advisory is matched against `Installations` automatically; a line with an unpatched known issue and no fix scheduled for 14 days raises an internal alert.
- A fleet review once a quarter: lines nearing EOL, clients with a lapsed contract still running, versions never confirmed after a hotfix.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Client upgraded by themselves and never told us | `LastContactAt` is stale; the next bundle or check updates it; the registry never marks "latest" without evidence |
| Contract lapsed, security fix released | One notice per critical CVE; no update or fix is sent until renewal (reinstatement fee applies) |
| Staging next to production | Two rows, same customer, different `Environment`, each with its own license (staging is `Environment: Staging`); EOL and hotfix tracking cover both. A staging that reuses the production license is rejected at license install |
| Client asks for a feature on an EOL line | Refused; the answer is the upgrade path from `onprem/upgrade-migrations-rollback.md` |
| Data at 100× (50 to 5,000 installations) | The table and queries still work with indexes on `CoreVersion`, `ContractStatus`, `LastContactAt`; at that size notifications are generated from the query, not by hand |
| Twice / parallel: two people record a different version for one installation | Unique `(InstanceId, Environment)`; update with `UpdatedAt` check, the last confirmed source wins and both are noted in `Notes` |

## Example — Standard, SQL on our internal Postgres

```sql
CREATE TABLE "Installations" (
  "Id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "CustomerId" uuid NOT NULL,
  "InstanceId" text NOT NULL,
  "Environment" text NOT NULL CHECK ("Environment" IN ('prod', 'staging', 'dr')),
  "CoreVersion" text NOT NULL DEFAULT 'unknown',
  "Modules" jsonb NOT NULL DEFAULT '[]',
  "LastContactAt" timestamptz,
  "LastContactSource" text,
  "LastBundleAt" timestamptz,
  "ContractStatus" text NOT NULL CHECK ("ContractStatus" IN ('Active', 'Lapsed', 'None')),
  "SupportUntil" date,
  "EolNotifiedAt" timestamptz,
  "UpdatedAt" timestamptz NOT NULL DEFAULT now(),
  UNIQUE ("InstanceId", "Environment")
);

SELECT c."Name", i."Environment", i."CoreVersion", r."EolAt", i."ContractStatus", i."LastContactAt"
FROM "Installations" i
JOIN "Customers" c ON c."Id" = i."CustomerId"
LEFT JOIN "Releases" r ON r."Version" = i."CoreVersion"
WHERE r."EolAt" < now() + interval '6 months' OR i."ContractStatus" <> 'Active'
ORDER BY r."EolAt" NULLS FIRST;
```

At Minimum the same columns are a spreadsheet; the point is that the question "who is on which version" is one query.

## Verify

- [ ] `[M]` Pick any client: version, modules, last contact and contract status are present and dated.
- [ ] `[S]` The "on an EOL line" query returns exactly the rows whose `Releases.EolAt` is in the past.
- [ ] `[S]` Every supported `release/X.Y` branch contains the last hotfix commit (`git branch --contains <sha>`).
- [ ] `[S]` Each line within 6 months of EOL has `EolNotifiedAt` set.
- [ ] `[A]` A test advisory marks the affected installations within one run.

## Pitfalls

- **Versions only in someone's head** → a security fix reaches half the clients → one table, updated at each event.
- **Fixing on a release branch only** → `main` regresses the bug in the next MINOR → fix on `main`, then backport with `-x`.
- **Backporting to every old line** → unbounded maintenance → only the last two minor lines; older ones get the upgrade path.
- **A default `ContractStatus`** → a new row looks covered by a contract nobody checked → no default, explicit values with a `CHECK`.
- **Tracking via remote access or hidden telemetry** → client trust and contract breach → only what the client sends or opted into.
- **One row per customer instead of per environment** → staging looks "current" and production is not noticed → one row per `(InstanceId, Environment)`.

## Related

`onprem/versioning-release-channels.md` · `onprem/update-delivery-signing.md` · `onprem/upgrade-migrations-rollback.md` · `onprem/diagnostics-support-bundle.md` · `onprem/license-file-activation.md` · `onprem/seats-usage-reporting.md` · `onprem/pricing-contracts-sla.md` · `practices/hotfix-process.md` · `practices/maintenance-contracts-sla.md` · `practices/git-workflow.md`
