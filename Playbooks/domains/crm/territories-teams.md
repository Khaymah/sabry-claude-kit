# Sales teams, territories and visibility

- **Situation:** "كل سيلز يشوف عملاءه بس", the team leader sees the team, the sales manager sees all teams under them, territories by governorate or city ("فريق الصعيد", "فريق القاهرة الجديدة"), key accounts versus SMB, a rep in two teams, redrawing territories at the start of the year, "the rep exported the whole customer list".
- **Skip when:** everyone in the tenant sees everything and no team structure exists (tenant filter only, `backend/data/multi-tenancy.md`). Branch or store scopes outside sales: `backend/auth/scoped-access.md`.
- **Decision:** teams are a tree (`Teams.ParentTeamId` plus a materialised `Path`); each user's CRM scope is resolved on the server once per request from `TeamMembers` (`Own`, `Team` or `All` by role) and applied by one helper `InCrmScope(Table, Scope)` on every CRM read, write, count, export and search; records carry `OwnerId` and `TeamId`, an out-of-scope id is `404`; territories are ordered rule rows that set an account's `TerritoryId` (and so its team), and redrawing them is a dated, batched, audited job that moves open uncontacted leads and leaves deals in negotiation with their owner. Names and defaults apply when the project has none; the owner's structure wins. Tenant filter, server-side scope and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Reps see their own records, managers see all |
| Standard | Teams with leaders, a manager over several teams, territories by governorate, scoped exports and reports |
| Advanced | Deep hierarchies, overlay teams (key accounts across territories), yearly realignment with effective dates, temporary coverage |

## Rules

### Minimum — always, never cut

- Leads, deals, contacts, activities and tasks carry `TenantId`, `OwnerId` and `TeamId`; indexes start `(TenantId, TeamId, …)` and `(TenantId, OwnerId, …)`.
- Scope comes from `TeamMembers(TenantId, TeamId, UserId, Role)` read on the server; a `TeamId` or `OwnerId` in a query string only narrows within it (intersection), never widens.
- `InCrmScope` is the only place the visibility condition is written (its sibling `InCrmPool` only tells a lost claim from an unknown id): `All` → tenant only; otherwise own records (`OwnerId = me`), plus every record of teams the user leads or manages (subtree), plus unassigned records (`OwnerId IS NULL`) of teams the user belongs to (the pool). An empty set yields `false`, never "no filter".
- Fetch, update and delete by id include the scope condition in the same statement; out of scope or another tenant → `404 NOT_FOUND`, the same body as a missing id.
- Exports, counts, dashboards, global search, autocomplete and file downloads use the same helper; a router test fails on any CRM route that does not (`backend/auth/scoped-access.md` has the enumeration test).

### Standard — adds

- `Teams(TenantId, Id, ParentTeamId, Path)` where `Path` is `/<root>/<child>/`; subtree = `Path LIKE $prefix || '%'` on a `text_pattern_ops` index. A parent change that would make a cycle → `409 TEAM_CYCLE`; moving a team rewrites the subtree's paths in one statement.
- A user may be in several teams (unique `(TenantId, TeamId, UserId)`); `Role` is `Rep`, `Lead` or `Manager`; `Lead` and `Manager` see their team's subtree.
- The resolved scope is cached by `(TenantId, UserId, ScopeVersion)`; any membership or team-tree change bumps the version in the same transaction (`backend/reliability/caching.md`).
- `Territories(TenantId, Id, Name, TeamId, Position, IsDefault)` with `TerritoryRules(TenantId, TerritoryId, Field, Values)`; fields are an allow-list (`GovernorateCode`, `CityCode`, `Industry`, `SizeBand`) using the codes of `domains/egypt/addresses-governorates.md`. The first territory by `Position` whose rules all match wins; one `IsDefault` territory per tenant catches the rest (partial unique index).
- Accounts store `TerritoryId`, set at create and when an address field changes; a lead from that account goes to the territory's team (`domains/crm/lead-assignment.md`).
- Realignment: an admin saves a new rule set with `EffectiveFrom`; a job recomputes accounts in keyset batches of 1,000, writes `OwnershipChanges` rows, moves open leads with no first contact to the new team's pool, and leaves open deals with their owner until won or lost (default; the owner may choose "move everything").
- Past sales credits keep the team stored on them (`domains/crm/sales-targets.md`); a realignment never rewrites history.
- A rep who leaves: their records stay owned and flagged "owner inactive" until bulk reassignment (`domains/crm/leads-pipeline.md`); scope rows are removed in the same transaction as the deactivation.

### Advanced — adds

- Overlay teams (key accounts) as a second `TeamId` on the account with read access for the overlay team only.
- Temporary coverage: `ScopeGrants(UserId, TeamId, ExpiresAt)` for a rep covering a colleague on leave, audited and auto-expired.
- RLS on CRM tables with the scope ids as a session setting, as the second line (`security/row-level-security-postgres.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| A rep opens `/leads/<id>` of a colleague's lead in the same team | `404 NOT_FOUND`: reps see own records and their team's pool, not colleagues' owned leads |
| The team leader opens the same lead | `200`: the lead's `TeamId` is in the leader's subtree |
| A rep sends `?TeamId=<another team>` on the list or export | Intersection is empty → empty list and empty file, never the other team's rows |
| Another tenant's lead id or team id | `404 NOT_FOUND`; every statement carries `TenantId` |
| A manager is moved from team A to team B | `ScopeVersion` bumped in the same transaction; the next request sees B's subtree only |
| Making team A a child of its own descendant | `409 TEAM_CYCLE`; nothing saved |
| Account with no governorate, or a governorate no territory lists | Default territory; shown in a "needs territory" list |
| Two territories match an account | The lower `Position` wins; the save screen warns about the overlap |
| Old leads created before teams existed (`TeamId` null) | A backfill sets the owner's primary team; rows still null are visible to `All` users only until fixed |
| Data at 100×: 2,000 reps, 400 teams, 5M leads | Scope resolves to at most a few hundred team ids, cached; lists use `(TenantId, TeamId, StageId)` and `(TenantId, OwnerId, …)` indexes; realignment runs in batches, never one long transaction |
| Twice / parallel: the realignment job restarts mid-way | Each batch records the rule-set version on the account; re-running skips accounts already at that version; ownership changes are unique per `(TenantId, AccountId, RuleSetVersion)` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export type TCrmScope = { TenantId: string; UserId: string; All: boolean; ManagedTeamIds: string[]; MemberTeamIds: string[] }

export async function LoadCrmScope(TenantId: string, UserId: string, IsAdmin: boolean): Promise<TCrmScope> {
  if (IsAdmin) return { TenantId, UserId, All: true, ManagedTeamIds: [], MemberTeamIds: [] }
  const Rows = await db.select({ TeamId: TeamMembers.TeamId, Role: TeamMembers.Role, Path: Teams.Path })
    .from(TeamMembers)
    .innerJoin(Teams, and(eq(Teams.Id, TeamMembers.TeamId), eq(Teams.TenantId, TeamMembers.TenantId)))
    .where(and(eq(TeamMembers.TenantId, TenantId), eq(TeamMembers.UserId, UserId)))
  const Prefixes = Rows.filter((R) => R.Role !== "Rep").map((R) => R.Path)
  const Managed = Prefixes.length === 0 ? [] : await db.select({ Id: Teams.Id }).from(Teams)
    .where(and(eq(Teams.TenantId, TenantId), or(...Prefixes.map((P) => like(Teams.Path, `${P.replace(/[\\%_]/g, "\\$&")}%`)))))
  return { TenantId, UserId, All: false, ManagedTeamIds: Managed.map((T) => T.Id), MemberTeamIds: Rows.map((R) => R.TeamId) }
}

export function InCrmScope(T: { TenantId: PgColumn; OwnerId: PgColumn; TeamId: PgColumn }, S: TCrmScope) {
  if (S.All) return eq(T.TenantId, S.TenantId)
  return and(eq(T.TenantId, S.TenantId), or(
    eq(T.OwnerId, S.UserId),
    inArray(T.TeamId, S.ManagedTeamIds),
    and(isNull(T.OwnerId), inArray(T.TeamId, S.MemberTeamIds)),
  ))
}

export function InCrmPool(T: { TenantId: PgColumn; TeamId: PgColumn }, S: TCrmScope) {
  if (S.All) return eq(T.TenantId, S.TenantId)
  return and(eq(T.TenantId, S.TenantId), inArray(T.TeamId, [...S.MemberTeamIds, ...S.ManagedTeamIds]))
}

type TRule = { Field: "GovernorateCode" | "CityCode" | "Industry" | "SizeBand"; Values: string[] }
type TTerritory = { Id: string; Position: number; IsDefault: boolean; Rules: TRule[] }

export function MatchTerritory(Territories: TTerritory[], Account: Partial<Record<TRule["Field"], string | null>>) {
  const Ordered = [...Territories].sort((A, B) => A.Position - B.Position)
  const Hit = Ordered.find((T) => !T.IsDefault && T.Rules.length > 0 && T.Rules.every((R) => R.Values.includes(Account[R.Field] ?? "")))
  return Hit ?? Ordered.find((T) => T.IsDefault) ?? null
}
```

`inArray` with an empty list compiles to `false` in Drizzle (checked on 0.45), so a user with no teams sees only their own records. `InCrmPool` (records of the teams a user belongs to or manages, whoever owns them) is used only to tell a lost claim (`409`) from an unknown id (`404`), never to return a colleague's record. The cache wrapper around `LoadCrmScope` keys by `ScopeVersion`. Paths are escaped for `LIKE` even though they hold ids only.

Other stacks: the same helper as a Laravel global scope or a Prisma extension; never per-controller conditions.

## Verify

- [ ] `[M]` Rep A requesting rep B's lead, export or count (same team) gets `404` or zero rows.
- [ ] `[M]` A test lists every CRM route and fails if one does not call `InCrmScope`.
- [ ] `[S]` Moving a user between teams changes what they see on the next request.
- [ ] `[S]` A realignment run twice produces the same owners and one ownership-change row per account.
- [ ] `[A]` A coverage grant stops working the minute it expires.

## Pitfalls

- **Visibility filtered in the UI or only on the list endpoint** → `GET /:id`, export and search leak → one helper on every statement.
- **Hierarchy walked in JS with a query per level** → slow and wrong on moves → `Path` prefix in SQL.
- **Realignment moving deals in negotiation** → the customer gets a new rep the day before signing → move only uncontacted leads by default.

## Related

`backend/auth/scoped-access.md` · `backend/data/hierarchies-trees.md` · `domains/crm/lead-assignment.md` · `domains/crm/leads-pipeline.md` · `domains/crm/sales-targets.md` · `domains/egypt/addresses-governorates.md`
