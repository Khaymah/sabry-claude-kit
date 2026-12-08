# Project task boards

- **Situation:** projects with tasks on a board (To do, In progress, Review, Done), task keys like `ERP-142`, assignees, a WIP limit on a column, moving a card to Done while its checklist is open, a client who should see some tasks but not internal ones, archiving a finished project, moving a task to another project, "the board is slow with 8,000 tasks".
- **Skip when:** a personal to-do list with no projects or members; the drag-and-drop UI itself is `frontend/kanban-boards.md`, item ordering is `backend/data/manual-ordering-positions.md`, checklists inside a task are `backend/workflows/checklists-tasks.md`.
- **Decision:** every task belongs to one project and is read only through the caller's project membership; a board column is a `BoardColumns` row per project and status, so a drop is one transaction that locks the target column row, then the task row, checks the target's WIP limit by count, runs the task's guarded status transition (`backend/workflows/state-machines.md`) and sets `SortOrder` with the midpoint scheme of `manual-ordering-positions.md` scoped to `(ProjectId, Status)`; task keys come from a per-project counter and never change. Column names, roles, limits and codes are defaults when the project has none and the owner's rules win; membership in the query, the guarded transition, the column lock and validation at the edge are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Projects, members, tasks with statuses and assignees, one board per project |
| Standard | WIP limits, task keys, client-visible tasks, archive, move between projects, realtime board |
| Advanced | Per-project workflows edited by admins, swimlanes, cross-project boards and saved views |

## Rules

### Minimum — always, never cut

- `Projects(Id, TenantId, Key, Name, Status, Version)` with `Key` 2–10 uppercase letters unique per tenant; `ProjectMembers(TenantId, ProjectId, UserId, Role)` unique `(TenantId, ProjectId, UserId)`, roles `Owner | Member | Viewer | Client`.
- Every task query joins `ProjectMembers` for the caller (ownership in the query, `backend/auth/rbac.md`); a task of a project the caller is not in, or of another tenant → `404 TASK_NOT_FOUND`.
- `Tasks(Id, TenantId, ProjectId, Number, Title, Status, AssigneeId, SortOrder, ClientVisible, ParentTaskId, IsDeleted, Version)`; status changes only through the move or action endpoints; a `PATCH` with `Status` → `400 FIELD_NOT_EDITABLE`.
- An assignee must be a current `Owner` or `Member` of the project → else `400 VALIDATION_FAILED` on `AssigneeId`.
- `Viewer` and `Client` cannot write (`403`); a `Client` reads only `ClientVisible` tasks and never internal comments, time or cost fields.
- An `Archived` project is read-only: any write → `409 PROJECT_ARCHIVED`.
- Title 1–300 characters, description ≤ 20,000 characters; list and board endpoints are keyset-paged, 50 cards per column page (`backend/api/pagination.md`).

### Standard — adds

- `Number` comes from `NextNumber(Tx, TenantId, "Task:" + ProjectId, 0)` (`backend/data/ids-and-numbers.md`, year 0 = never resets), taken last in the create transaction; the key shown is `Key-Number`, unique `(TenantId, ProjectId, Number)`.
- `BoardColumns(Id, TenantId, ProjectId, Status, WipLimit, SortOrder)` unique `(TenantId, ProjectId, Status)`; creating a task into a column and moving one both lock the target column row before counting or positioning; a move then locks the task row and re-reads its status.
- WIP limit: count of non-deleted tasks in the target status ≥ `WipLimit` → `409 WIP_LIMIT_REACHED { Limit, Count }`; moving within the same column never counts against it.
- Moving to `Done` runs the checklist precondition (`RequiredOpenCount = 0`, `backend/workflows/checklists-tasks.md`) inside the same guarded transition → `409 CHECKLIST_INCOMPLETE`.
- Moving a task to another project gives it the new project's next number; the old key stays in `TaskKeyAliases(TenantId, Key, TaskId)` (unique `(TenantId, Key)`) so links and mentions still resolve, and a client of the old project loses access.
- Each move writes a `{ Type: "TaskMoved", EntityId, Version }` event with `PublishChange` (`backend/api/realtime-sse.md`) in the move transaction, delivered to the project's members after commit; the activity feed gets one event (`backend/workflows/activity-feed.md`).
- Deleting a column with tasks → `409 COLUMN_NOT_EMPTY` unless a target column is given, which moves them in one statement.

### Advanced — adds

- Per-project status maps edited by admins, validated like `state-machines.md` Advanced; columns follow the map.
- Swimlanes by assignee or epic, saved views per user (`backend/workflows/saved-filters-views.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Column "In progress" has WIP limit 5 and 5 tasks; a card is dropped there | `409 WIP_LIMIT_REACHED { Limit: 5, Count: 5 }`; the card returns to its column |
| Reordering inside a full column | Allowed; only status changes count against the limit |
| Card dropped on Done with one required checklist item open | `409 CHECKLIST_INCOMPLETE`; status and position unchanged |
| `ERP-142` moved to project `HR` | Becomes `HR-37`; `ERP-142` still opens it through the alias for members who can see it |
| Client opens an internal task id, or a member opens a task of another tenant | `404 TASK_NOT_FOUND` |
| Assigning a user who left the project | `400 VALIDATION_FAILED` on `AssigneeId` |
| Any edit on an archived project | `409 PROJECT_ARCHIVED` |
| Two creates in one project at the same instant | Counter row upsert gives 141 and 142; never the same number |
| Data at 100×: 50k tasks in a project, 3,000 in one column | Board loads 50 cards per column by index `("TenantId", "ProjectId", "Status", "SortOrder", "Id") WHERE NOT "IsDeleted"`; WIP count uses the same index; no full-board fetch |
| Twice / parallel: two members drop different cards into a column with one free slot | Target column row lock serialises them: one moves, the other gets `409 WIP_LIMIT_REACHED` |
| Twice / parallel: the same card dropped twice (double drop, retry) | Second move finds the status already equal: `200` with no new history row, position recomputed after the same neighbour |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function MoveTask(Ctx: TCtx, TaskId: string, ToStatus: TTaskStatus, AfterId: string | null) {
  return db.transaction(async (Tx) => {
    const [Task] = await Tx.select({ ProjectId: Tasks.ProjectId, ClientVisible: Tasks.ClientVisible, Role: ProjectMembers.Role, ProjectStatus: Projects.Status }).from(Tasks)
      .innerJoin(Projects, and(eq(Projects.TenantId, Tasks.TenantId), eq(Projects.Id, Tasks.ProjectId)))
      .innerJoin(ProjectMembers, and(eq(ProjectMembers.TenantId, Tasks.TenantId), eq(ProjectMembers.ProjectId, Tasks.ProjectId), eq(ProjectMembers.UserId, Ctx.UserId)))
      .where(and(eq(Tasks.TenantId, Ctx.TenantId), eq(Tasks.Id, TaskId), eq(Tasks.IsDeleted, false)))
    if (!Task || (Task.Role === "Client" && !Task.ClientVisible)) throw new AppError("TASK_NOT_FOUND", 404)
    if (Task.Role === "Viewer" || Task.Role === "Client") throw new AppError("FORBIDDEN", 403)
    if (Task.ProjectStatus === "Archived") throw new AppError("PROJECT_ARCHIVED", 409)
    const [Target] = await Tx.select({ WipLimit: BoardColumns.WipLimit }).from(BoardColumns)
      .where(and(eq(BoardColumns.TenantId, Ctx.TenantId), eq(BoardColumns.ProjectId, Task.ProjectId), eq(BoardColumns.Status, ToStatus))).for("update")
    if (!Target) throw new AppError("COLUMN_NOT_FOUND", 404)
    const [Current] = await Tx.select({ Status: Tasks.Status }).from(Tasks)
      .where(and(eq(Tasks.TenantId, Ctx.TenantId), eq(Tasks.Id, TaskId), eq(Tasks.ProjectId, Task.ProjectId), eq(Tasks.IsDeleted, false))).for("update")
    if (!Current) throw new AppError("TASK_NOT_FOUND", 404)
    if (ToStatus !== Current.Status && Target.WipLimit !== null) {
      const [Count] = await Tx.select({ N: sql<number>`count(*)::int` }).from(Tasks)
        .where(and(eq(Tasks.TenantId, Ctx.TenantId), eq(Tasks.ProjectId, Task.ProjectId), eq(Tasks.Status, ToStatus), eq(Tasks.IsDeleted, false)))
      if (Count.N >= Target.WipLimit) throw new AppError("WIP_LIMIT_REACHED", 409, { Limit: Target.WipLimit, Count: Count.N })
    }
    const Moved = await Transition(Tx, TaskMachine, { TenantId: Ctx.TenantId, UserId: Ctx.UserId, Role: Task.Role, Type: "User" }, TaskId, ToStatus)
    const SortOrder = await PositionAfter(Tx, Ctx.TenantId, { ProjectId: Task.ProjectId, Status: ToStatus }, TaskId, AfterId)
    const [Row] = await Tx.update(Tasks).set({ SortOrder, Version: sql`${Tasks.Version} + 1` })
      .where(and(eq(Tasks.TenantId, Ctx.TenantId), eq(Tasks.Id, TaskId))).returning({ Version: Tasks.Version })
    await PublishChange(Tx, { TenantId: Ctx.TenantId, Type: "TaskMoved", EntityId: TaskId, Version: Row.Version, Audience: `Project:${Task.ProjectId}` })
    return { Changed: Moved.Changed, SortOrder, Version: Row.Version }
  })
}
```

`Transition` is the guarded update of `state-machines.md` (its `TaskMachine` carries the `Done` precondition on `RequiredOpenCount`); `PositionAfter` is `Neighbours` plus `Renumber` from `manual-ordering-positions.md` with the list scope `(ProjectId, Status)`, called after the column lock so two drops cannot take the same midpoint. The task's status is re-read under its row lock after the column lock, so a repeated drop that already landed is not counted against the limit. A task created into a column takes the same column lock before its WIP count and its `max("SortOrder") + 1024`.

## Verify

- [ ] `[M]` A non-member, a client on an internal task and another tenant all get 404 for the same task id.
- [ ] `[M]` `PATCH` with `Status` returns 400; writes on an archived project return 409.
- [ ] `[S]` 10 parallel drops into a column with 1 free slot: one succeeds, nine 409.
- [ ] `[S]` 50 parallel creates in one project produce 50 distinct consecutive numbers.
- [ ] `[S]` An old task key still resolves after the task moved projects.
- [ ] `[A]` Saving a project workflow with an unreachable status is rejected.

## Pitfalls

- **WIP limit checked on the client** → two people overfill the column → count under the column lock.
- **Board columns as free labels unrelated to status** → reports and automations disagree with the board → column = status.
- **Task key derived from `count(*) + 1`** → duplicate keys under parallel creates → counter row.

## Related

`frontend/kanban-boards.md` · `backend/data/manual-ordering-positions.md` · `backend/workflows/state-machines.md` · `backend/workflows/checklists-tasks.md` · `backend/api/realtime-sse.md` · `backend/auth/rbac.md`
