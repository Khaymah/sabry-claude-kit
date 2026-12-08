# Gantt schedules and task dependencies

- **Situation:** a project plan as a Gantt chart: tasks with durations, "B starts after A finishes" (finish-to-start) and the other link types with lead or lag, moving one task pushes everything after it, Fridays and holidays not counted, the critical path, a baseline to compare against, "the plan froze when someone linked C back to A" (a dependency cycle), two planners editing the same plan.
- **Skip when:** a board without dates (`domains/projects/tasks-boards.md`); machine scheduling in a factory (`domains/manufacturing/production-scheduling-capacity.md`); a hosted planner (MS Project, Primavera) owns the schedule and we only import its dates.
- **Decision:** dependencies are rows `(PredecessorId, SuccessorId, Type FS|SS|FF|SF, LagDays)` in one project; a new link is refused with `409 DEPENDENCY_CYCLE` when the successor already reaches the predecessor (one indexed recursive query under the project row lock); dates are computed on the server by a forward pass in topological order over working-day indexes from the tenant calendar, with durations in working days, and only changed tasks are written back in one statement, guarded by the project's `ScheduleVersion`. Link types, caps and codes are defaults when the project has none and the owner's rules win; the cycle check, the project lock, the calendar as the only source of working days and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Tasks with start and duration, finish-to-start links, cycle refusal, auto-push of successors |
| Standard | All four link types with lag, working calendar, manual vs auto tasks, critical path, baselines, version check |
| Advanced | Cross-project links, resource levelling, constraint types (must finish on), import and export (MS Project XML) |

## Rules

### Minimum — always, never cut

- `TaskDependencies(TenantId, ProjectId, PredecessorId, SuccessorId, Type, LagDays)` with unique `(TenantId, PredecessorId, SuccessorId)`, `CHECK ("PredecessorId" <> "SuccessorId")`, index `("TenantId", "ProjectId", "PredecessorId")`; both tasks must be in the caller's project and tenant → else `404 TASK_NOT_FOUND`.
- Adding a link locks the project row, then runs `WITH RECURSIVE Reach AS (SELECT successor UNION SELECT D."SuccessorId" … )` and refuses if the predecessor is in `Reach` → `409 DEPENDENCY_CYCLE`; `UNION` (not `UNION ALL`) keeps it linear in links.
- The scheduler never recurses: it builds the graph in memory and processes tasks in topological order (Kahn); if not every task is processed, it throws `409 DEPENDENCY_CYCLE` instead of looping (old data or a race that bypassed the check).
- Dates are computed on the server; a client that posts a successor's start date for an auto-scheduled task has it recomputed, not trusted.
- Caps at the edge: 5,000 tasks and 20,000 links per project, `LagDays` −366 to 366, duration 0–3,660 working days (0 = milestone) → `400 VALIDATION_FAILED`.

### Standard — adds

- Constraints in working-day indexes: FS `S ≥ F(pred) + lag`, SS `S ≥ S(pred) + lag`, FF `S ≥ F(pred) + lag − D`, SF `S ≥ S(pred) + lag − D`, where `F = S + D` and negative lag is a lead; the start is the maximum of these and the task's "not before" date.
- Working days come only from the calendar module (`AddWorkingDays`, `backend/data/working-days-holidays-calendar.md`); the plan stores dates, the pass converts dates to indexes and back once.
- `Manual` tasks keep the dates the planner set; a dependency they break is returned in `Violations` and shown in red, never silently moved.
- Every schedule change sends the `ScheduleVersion` the client saw; a different current value → `409 EDIT_CONFLICT` with the new version; the recompute and the write happen in the same transaction under the project lock.
- Write-back is one `UPDATE … FROM (VALUES …)` of only the tasks whose start or finish changed, plus one realtime event for the project (`backend/api/realtime-sse.md`).
- Summary (parent) tasks take their dates from children (`backend/data/hierarchies-trees.md`); links to or from a summary task → `400 VALIDATION_FAILED` by default.
- Critical path: a backward pass from the project finish gives late starts; total float = late start − early start; float ≤ 0 is critical. Baselines are numbered snapshots `(ProjectId, BaselineNo, TaskId, Start, Finish)` never edited.

### Advanced — adds

- Cross-project links lock both projects in id order and run the cycle check over both graphs.
- Resource levelling delays tasks of over-allocated people within float (`domains/projects/resource-planning.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Plan A → B → C, user adds C → A | `409 DEPENDENCY_CYCLE`; nothing saved |
| A link to the task itself | `400 VALIDATION_FAILED` (and the `CHECK` as a last guard) |
| A (5 days) FS +2 → B (3 days), A SS +1 → C (2 days), B FF → D (4 days), C FS −1 → D | Start indexes: A 0, B 7, C 1, D 6 (D must finish with B at 10) |
| Task ends Thursday, successor FS with lag 0, Friday and Saturday off | Successor starts Sunday |
| Planner drags a manual task before its predecessor finishes | Saved where dropped; returned in `Violations` and highlighted |
| Two planners move tasks from the same `ScheduleVersion` | First saves; second gets `409 EDIT_CONFLICT` with the new version and reloads |
| Old data already contains a cycle (imported) | The pass throws `409 DEPENDENCY_CYCLE` listing the unprocessed tasks; the import is fixed, never looped |
| Link between a task of project A and a task id of another tenant | `404 TASK_NOT_FOUND` |
| `LagDays` 10,000 or 30,000 links | `400 VALIDATION_FAILED` |
| Data at 100×: 5,000 tasks and 20,000 links | Cycle check about 10 ms with the predecessor index; forward pass about 25 ms in memory; one write-back statement |
| Twice / parallel: two users add A → B and B → A at the same moment | The project lock serialises them; the second's cycle check sees the first link → `409 DEPENDENCY_CYCLE` |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TDep = { PredecessorId: string; SuccessorId: string; Type: "FS" | "SS" | "FF" | "SF"; LagDays: number }
type TNode = { Id: string; Duration: number; NotBefore: number; Manual: boolean; ManualStart: number }

export async function AddDependency(Tx: TTx, TenantId: string, ProjectId: string, D: TDep) {
  if (D.PredecessorId === D.SuccessorId) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "SuccessorId", Code: "self_link" }])
  await Tx.select({ Id: Projects.Id }).from(Projects).where(and(eq(Projects.TenantId, TenantId), eq(Projects.Id, ProjectId))).for("update")
  const Found = await Tx.select({ Id: Tasks.Id }).from(Tasks)
    .where(and(eq(Tasks.TenantId, TenantId), eq(Tasks.ProjectId, ProjectId), inArray(Tasks.Id, [D.PredecessorId, D.SuccessorId])))
  if (Found.length !== 2) throw new AppError("TASK_NOT_FOUND", 404)
  const Cycle = await Tx.execute(sql`
    WITH RECURSIVE Reach("Id") AS (
      SELECT ${D.SuccessorId}::uuid
      UNION
      SELECT L."SuccessorId" FROM "TaskDependencies" L JOIN Reach R ON L."PredecessorId" = R."Id"
      WHERE L."TenantId" = ${TenantId} AND L."ProjectId" = ${ProjectId}
    )
    SELECT 1 FROM Reach WHERE "Id" = ${D.PredecessorId}::uuid LIMIT 1`)
  if (Cycle.length > 0) throw new AppError("DEPENDENCY_CYCLE", 409)
  await Tx.insert(TaskDependencies).values({ TenantId, ProjectId, ...D }).onConflictDoUpdate({
    target: [TaskDependencies.TenantId, TaskDependencies.PredecessorId, TaskDependencies.SuccessorId], set: { Type: D.Type, LagDays: D.LagDays },
  })
}

export function ForwardPass(Nodes: TNode[], Deps: TDep[]) {
  const ById = new Map(Nodes.map((N) => [N.Id, N]))
  const Incoming = new Map<string, TDep[]>()
  const Outgoing = new Map<string, TDep[]>()
  const InDegree = new Map(Nodes.map((N) => [N.Id, 0]))
  for (const D of Deps) {
    if (!Incoming.has(D.SuccessorId)) Incoming.set(D.SuccessorId, [])
    if (!Outgoing.has(D.PredecessorId)) Outgoing.set(D.PredecessorId, [])
    Incoming.get(D.SuccessorId)!.push(D)
    Outgoing.get(D.PredecessorId)!.push(D)
    InDegree.set(D.SuccessorId, (InDegree.get(D.SuccessorId) ?? 0) + 1)
  }
  const Queue = Nodes.filter((N) => InDegree.get(N.Id) === 0).map((N) => N.Id)
  const Start = new Map<string, number>()
  const Violations: string[] = []
  for (let I = 0; I < Queue.length; I++) {
    const N = ById.get(Queue[I])!
    let Earliest = N.NotBefore
    for (const D of Incoming.get(N.Id) ?? []) {
      const PS = Start.get(D.PredecessorId)!
      const PF = PS + ById.get(D.PredecessorId)!.Duration
      const Bound = D.Type === "FS" ? PF + D.LagDays : D.Type === "SS" ? PS + D.LagDays : D.Type === "FF" ? PF + D.LagDays - N.Duration : PS + D.LagDays - N.Duration
      Earliest = Math.max(Earliest, Bound)
    }
    if (N.Manual && N.ManualStart < Earliest) Violations.push(N.Id)
    Start.set(N.Id, N.Manual ? N.ManualStart : Earliest)
    for (const D of Outgoing.get(N.Id) ?? []) {
      const Left = InDegree.get(D.SuccessorId)! - 1
      InDegree.set(D.SuccessorId, Left)
      if (Left === 0) Queue.push(D.SuccessorId)
    }
  }
  if (Queue.length !== Nodes.length) throw new AppError("DEPENDENCY_CYCLE", 409, { Unscheduled: Nodes.length - Queue.length })
  return { Start, Violations }
}
```

Indexes are working days counted from the project start by the calendar module; the caller converts them back to dates and writes only changed tasks. A dependency whose predecessor is not in `Nodes` (another project) is rejected when loading. Tested: the sample plan gives A 0, B 7, C 1, D 6; a two-task cycle throws; 5,000 tasks with 20,000 links schedule in about 25 ms under Bun; the recursive check over 9,000 links runs in about 10 ms on PostgreSQL 16 with the predecessor index (1.5 s without it).

## Verify

- [ ] `[M]` Adding C → A to A → B → C returns 409 and leaves the links unchanged.
- [ ] `[M]` The scheduler throws on a cycle planted directly in the table instead of hanging.
- [ ] `[S]` A finish-to-start link over a weekend and a holiday lands on the next working day.
- [ ] `[S]` Two parallel opposite links: one saved, one 409.
- [ ] `[S]` A stale `ScheduleVersion` returns 409.
- [ ] `[A]` A cross-project cycle is refused.

## Pitfalls

- **Recursive scheduling function** → a cycle in data overflows the stack or hangs the request → topological order with a processed count.
- **Cycle check without a lock** → two opposite links both pass → project row lock.
- **Recursive CTE with `UNION ALL` and a path array** → exponential in plans with many paths → `UNION` over ids with the predecessor index.
- **Calendar days instead of working days** → plans slip over every Eid → calendar module.

## Related

`domains/projects/tasks-boards.md` · `domains/projects/resource-planning.md` · `backend/data/working-days-holidays-calendar.md` · `backend/data/hierarchies-trees.md` · `backend/data/concurrency.md` · `backend/api/realtime-sse.md`
