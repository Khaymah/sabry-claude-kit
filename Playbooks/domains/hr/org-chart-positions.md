# Org chart and positions

- **Situation:** departments and sections, job positions and headcount, who reports to whom, vacant positions, acting managers, an employee moved to another department from a date, "مين المدير المباشر", "الهيكل التنظيمي", approvals going to the wrong manager after a reorganisation.
- **Skip when:** a flat company with a handful of people and one approver: an `Employees.ManagerId` column is enough, no positions.
- **Decision:** the structure is positions, not people: `Departments` form a tree (materialised `Path`, `backend/data/hierarchies-trees.md`), each `Positions` row has a department, a grade and a reports-to position, and people hold positions through effective-dated `PositionAssignments`; an employee's manager is the current holder of their position's reports-to position (walking up past vacancies), and `Employees.ManagerId`, used by leave, attendance and approval scopes, is a cache rewritten in the same transaction as every assignment or structure change. Depth caps, codes and the vacancy rule are defaults when the project has none; the owner's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Departments and a direct manager per employee; no positions |
| Standard | Positions with grades and headcount, vacancies, dated transfers, acting managers |
| Advanced | Matrix reporting (functional plus line manager), org history and as-of charts, budgeted headcount by cost centre |

## Rules

### Minimum — always, never cut

- Every department, position and assignment carries `TenantId`; a parent department or reports-to position is loaded in the same tenant in the same statement; a foreign id → `404`.
- No cycles in departments or in reporting lines: before setting a reports-to, check the target's `Path` does not contain the position → `409 TREE_CYCLE`; depth cap 15 → `400 TREE_TOO_DEEP`. Structure changes take a per-tenant advisory lock (`backend/data/advisory-locks.md`).
- Nobody is their own manager, directly or through a vacancy walk-up: the resolver stops at the first holder who is not the employee and skips self.
- `Employees.ManagerId` is written only by the resolver, inside the transaction that changed the assignment or structure, for every affected employee (the moved subtree's direct reports), never by a form.
- The org chart shown to employees carries names, titles, departments and photos only; grades, salaries and personal data are omitted unless the caller has the HR permission for them (`domains/hr/salary-structures-grades.md`).

### Standard — adds

- `Positions (TenantId, DepartmentId, Title, GradeCode, ReportsToPositionId, Path, Capacity, Status)` and `PositionAssignments (TenantId, PositionId, EmploymentId, IsPrimary, IsActing, EffectiveFrom, EffectiveTo)`.
- One primary assignment per employment at a time: `EXCLUDE USING gist ("TenantId" WITH =, "EmploymentId" WITH =, daterange("EffectiveFrom", "EffectiveTo") WITH &&) WHERE ("IsPrimary")` (needs `btree_gist`).
- Capacity: assigning locks the position `FOR UPDATE` and counts holders overlapping the new range; more than `Capacity` → `409 POSITION_FILLED`.
- Vacancy: when a position has no holder, its reports resolve to the next filled position up the path; an acting assignment (`IsActing`) on the vacant position takes precedence for its dates.
- A transfer is a new assignment from a date that closes the old one; department, cost centre and manager in reports, payroll cost allocation and approval routing are read as of each record's own date.
- Approvals already pending when the manager changes are re-routed to the new manager by a job (`backend/workflows/approvals.md`); decided ones keep their approver.
- Closing a position with holders → `409 POSITION_HAS_HOLDERS`; positions are never hard-deleted once used.

### Advanced — adds

- Matrix: a second, typed reporting line (`Functional`) that grants read-only scope, never approval rights unless the policy says so.
- As-of chart for any past date from assignment ranges; a nightly snapshot only for very large tenants.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Manager resigns; her position is vacant from the 1st | Her six reports resolve to the next filled position up; their `ManagerId` rows rewritten in the same transaction as her assignment's end |
| An acting manager appointed for the vacancy, 1–31 March | Reports resolve to the acting holder for those dates only; from 1 April back to the walk-up rule |
| HR moves a department under one of its own sub-departments | `409 TREE_CYCLE`; nothing moves |
| A manager is assigned to a position that reports to a position he leads | Cycle in the reporting path → `409 TREE_CYCLE` |
| Walk-up reaches the employee himself (he holds the vacant parent too) | He is skipped; the next holder up is the manager; the CEO has `ManagerId = NULL` |
| Transfer to another department effective the 15th | Leave approvals from the 15th go to the new manager; a request dated before the 15th still pending is routed by the job to the current manager |
| Two HR users assign two people to a single-seat position at once | Position row locked: the first commits, the second gets `409 POSITION_FILLED` |
| HR of tenant A assigns an employee of tenant B, or uses a position id of tenant B | `404 NOT_FOUND`; nothing is written |
| Employee requests the org chart | Names and titles only; no grade, salary or phone unless in their own record |
| Data at 100×: 20,000 positions, moving a department with 3,000 employees | One `UPDATE` rewrites the subtree paths; affected employees' `ManagerId` recomputed with one set-based query on the `(TenantId, Path text_pattern_ops)` index; no per-employee loop over HTTP |
| Twice / parallel: two structure moves at once in one tenant | The advisory lock serialises them; the second re-checks the cycle against the committed paths |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ResolveManager(Tx: TTx, TenantId: string, EmploymentId: string, OnDate: string) {
  const Active = (P: typeof PositionAssignments) => and(eq(P.TenantId, TenantId), lte(P.EffectiveFrom, OnDate),
    or(isNull(P.EffectiveTo), gt(P.EffectiveTo, OnDate)))
  const [Own] = await Tx.select({ Path: Positions.Path }).from(PositionAssignments)
    .innerJoin(Positions, and(eq(Positions.Id, PositionAssignments.PositionId), eq(Positions.TenantId, TenantId)))
    .where(and(Active(PositionAssignments), eq(PositionAssignments.EmploymentId, EmploymentId), eq(PositionAssignments.IsPrimary, true)))
  if (!Own) return null
  const Ancestors = Own.Path.split("/").filter(Boolean).slice(0, -1).reverse()
  if (Ancestors.length === 0) return null
  const Holders = await Tx.select({ PositionId: PositionAssignments.PositionId, EmploymentId: PositionAssignments.EmploymentId, IsActing: PositionAssignments.IsActing })
    .from(PositionAssignments)
    .where(and(Active(PositionAssignments), inArray(PositionAssignments.PositionId, Ancestors), ne(PositionAssignments.EmploymentId, EmploymentId)))
    .orderBy(asc(PositionAssignments.EffectiveFrom), asc(PositionAssignments.Id))
  for (const PositionId of Ancestors) {
    const Here = Holders.filter((H) => H.PositionId === PositionId)
    const Pick = Here.find((H) => H.IsActing) ?? Here[0]
    if (Pick) return Pick.EmploymentId
  }
  return null
}
```

One query for the employee's position path and one for all holders on it: the walk-up is in memory, bounded by the depth cap. On a multi-seat position the earliest holder wins (ordered), so the answer never depends on row order. The caller writes `Employees.ManagerId` for every affected employee in the same transaction.

## Verify

- [ ] `[M]` Setting a reports-to that would close a loop returns `409 TREE_CYCLE` (test on a three-level chain).
- [ ] `[M]` After any assignment change, `Employees.ManagerId` equals `ResolveManager` for every employee (reconciliation query returns zero rows).
- [ ] `[S]` A vacancy routes reports to the next filled position; an acting holder overrides it for the acting dates only.
- [ ] `[S]` Parallel assignment to a single-seat position yields one holder.
- [ ] `[A]` The chart as of last year's date shows the structure of that date.

## Pitfalls

- **`ManagerId` edited by hand on a profile form** → approvals and scopes drift from the chart → written only by the resolver.
- **People as nodes of the tree** → a resignation deletes a branch of the chart → positions as nodes, people assigned.
- **Manager read today for an old request** → the wrong person approves after a reorganisation → as of the record's date, plus re-routing pending items.

## Related

`backend/data/hierarchies-trees.md` · `backend/auth/scoped-access.md` · `backend/workflows/approvals.md` · `domains/hr/leave-balances.md` · `domains/hr/salary-structures-grades.md` · `backend/data/advisory-locks.md`
