# Tasks with checklists and subtasks

- **Situation:** tasks with checklist items ("onboarding: 7 steps"), subtasks, "3/7 done" progress on a list of tasks, required items that block closing a task, checklist templates per task type, reordering items by drag and drop, two people ticking the same item, "the task closed while one item was still open".
- **Skip when:** a single to-do with no items; status rules of the task itself (`backend/workflows/state-machines.md`); inspection checklists with defects and sign-off (`domains/real-estate/handover-snagging.md`).
- **Decision:** items are `ChecklistItems` rows of a task, set (never toggled) by `PUT …/items/:Id { Done }` under the task's row lock, which also updates `ItemCount`, `DoneCount` and `RequiredOpenCount` on the task with relative increments in the same transaction; completing the task is a guarded update `WHERE "RequiredOpenCount" = 0`; templates are copied into items when the task is created. Names, caps and codes are defaults when the project has none, and the owner's or project's existing ones win; tenant filter, atomic counters and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Items with done/undone on one task type |
| Standard | Required items, counters for lists, templates, reorder, one level of subtasks |
| Advanced | Per-item assignees and due dates, item dependencies, tenant-edited templates with versions |

## Rules

### Minimum — always, never cut

- The request states the target value (`Done: true`), never "toggle": a retried or double click cannot undo itself.
- Items are always loaded and changed through their task with the tenant filter (`WHERE "TenantId" = $1 AND "TaskId" = $2 AND "Id" = $3`); an item id from another task or tenant → `404`.
- Caps at the edge: title 1–500 characters, at most 200 items per task, moves are an `AfterId` uuid or null, never an index.
- A completed task's items are read-only: changing one → `409 TASK_COMPLETED` (reopen first).

### Standard — adds

- `Tasks` carries `ItemCount`, `DoneCount`, `RequiredOpenCount` with `CHECK (0 <= "DoneCount" AND "DoneCount" <= "ItemCount" AND "RequiredOpenCount" >= 0)`; lists show progress from these columns, never a `COUNT` per row.
- Every item change locks the task row (`SELECT … FOR UPDATE`) first, so counters and the completion check never race.
- Completion: `UPDATE "Tasks" … SET "Status" = 'Done' WHERE … AND "RequiredOpenCount" = 0 AND "Status" IN ('Open', 'InProgress')`; no row → re-read and return `409 CHECKLIST_INCOMPLETE { OpenItems }` with the open required titles.
- Templates: `ChecklistTemplates(TenantId, TaskType, Items jsonb)` copied at task creation; editing a template never changes existing tasks.
- Order follows `backend/data/manual-ordering-positions.md` with the task as the list: `SortOrder` integers in steps of 1,024, a relative move (`AfterId`), the midpoint under the task row lock, one-statement renumber when the gap is used up, reads `ORDER BY "SortOrder", "Id"`.
- Subtasks are tasks with `ParentTaskId`, one level deep by default (`backend/data/hierarchies-trees.md` for deeper trees); a parent with open subtasks completes only if the owner's rule allows it, else `409 SUBTASKS_OPEN`.
- Who ticked what and when: `DoneBy`, `DoneAt` on the item; the activity feed gets one event per change (`backend/workflows/activity-feed.md`).

### Advanced — adds

- Per-item assignee and due date; overdue items feed `backend/workflows/reminders-escalations.md`.
- Template versions stored on the task (`TemplateVersionId`) for reporting "which version did this onboarding follow".
- Item dependencies ("sign contract" before "issue badge") checked under the same lock: `409 ITEM_BLOCKED`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `PUT { Done: true }` on an item already done | `200` with the item unchanged; counters unchanged |
| Close a task with 1 required item open | `409 CHECKLIST_INCOMPLETE { OpenItems: ["Sign NDA"] }`; status unchanged |
| Optional items open, all required done | Task completes; progress shows 5/7 |
| Required item added to a task while someone presses Complete | Both lock the task row: either the item lands first and completion gets 409, or completion lands first and the add gets `409 TASK_COMPLETED` |
| Template edited from 7 to 9 items | Existing tasks keep their 7; new tasks get 9 |
| 201st item, or a 5,000-character title | `400 VALIDATION_FAILED` with `too_big` |
| Item id belonging to another tenant's task | `404 ITEM_NOT_FOUND`; nothing changed or revealed |
| Two users drag items into the same gap | The task lock serialises them; the second computes its midpoint from the new neighbours, or renumbers |
| A done item is deleted | `ItemCount` and `DoneCount` each drop by one in the same locked transaction; `RequiredOpenCount` is unchanged because the item was not open |
| Data at 100×: list of 20,000 tasks with progress, 2M items | Progress from the three counter columns, one keyset-paged query; items fetched only for the opened task via index `("TenantId", "TaskId", "SortOrder")` |
| Twice / parallel: two users tick the same item at once | The task lock orders them; the first sets it, the second matches `"DoneAt" IS NULL` = false and changes nothing; `DoneCount` rises once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SetItemDone(Ctx: TCtx, TaskId: string, ItemId: string, Done: boolean) {
  return Db.transaction(async (Tx) => {
    const [Task] = await Tx.select({ Status: Tasks.Status }).from(Tasks)
      .where(and(eq(Tasks.TenantId, Ctx.TenantId), eq(Tasks.Id, TaskId), NotDeleted(Tasks))).for("update")
    if (!Task) throw new AppError("TASK_NOT_FOUND", 404)
    if (Task.Status === "Done") throw new AppError("TASK_COMPLETED", 409)
    const [Item] = await Tx.update(ChecklistItems)
      .set(Done ? { DoneAt: sql`now()`, DoneBy: Ctx.UserId } : { DoneAt: null, DoneBy: null })
      .where(and(eq(ChecklistItems.TenantId, Ctx.TenantId), eq(ChecklistItems.TaskId, TaskId), eq(ChecklistItems.Id, ItemId),
        Done ? isNull(ChecklistItems.DoneAt) : isNotNull(ChecklistItems.DoneAt)))
      .returning({ IsRequired: ChecklistItems.IsRequired })
    if (!Item) {
      const [Exists] = await Tx.select({ Id: ChecklistItems.Id }).from(ChecklistItems)
        .where(and(eq(ChecklistItems.TenantId, Ctx.TenantId), eq(ChecklistItems.TaskId, TaskId), eq(ChecklistItems.Id, ItemId)))
      if (!Exists) throw new AppError("ITEM_NOT_FOUND", 404)
      return { Changed: false }
    }
    const Step = Done ? 1 : -1
    await Tx.update(Tasks).set({
      DoneCount: sql`${Tasks.DoneCount} + ${Step}`,
      RequiredOpenCount: sql`${Tasks.RequiredOpenCount} - ${Item.IsRequired ? Step : 0}`,
    }).where(and(eq(Tasks.TenantId, Ctx.TenantId), eq(Tasks.Id, TaskId)))
    return { Changed: true }
  })
}

export async function CompleteTask(Ctx: TCtx, TaskId: string) {
  const [Row] = await Db.update(Tasks).set({ Status: "Done", CompletedAt: sql`now()`, CompletedBy: Ctx.UserId })
    .where(and(eq(Tasks.TenantId, Ctx.TenantId), eq(Tasks.Id, TaskId), NotDeleted(Tasks),
      eq(Tasks.RequiredOpenCount, 0), inArray(Tasks.Status, ["Open", "InProgress"])))
    .returning({ Id: Tasks.Id })
  if (Row) return Row
  const Open = await Db.select({ Title: ChecklistItems.Title }).from(ChecklistItems)
    .where(and(eq(ChecklistItems.TenantId, Ctx.TenantId), eq(ChecklistItems.TaskId, TaskId), eq(ChecklistItems.IsRequired, true), isNull(ChecklistItems.DoneAt)))
    .limit(20)
  if (Open.length) throw new AppError("CHECKLIST_INCOMPLETE", 409, { OpenItems: Open.map((O) => O.Title) })
  return TransitionFailure(Ctx, TaskId, "Done")
}
```

The route validates `Done` as a boolean and both ids as uuids. `TransitionFailure` is the re-read step of `Transition()` in `backend/workflows/state-machines.md` (`404`, idempotent `200` when already `Done`, or `409 INVALID_TRANSITION`); where the project writes status history, the guarded completion update writes its history row in the same statement as `Transition()` does. Adding or deleting an item takes the same task lock and changes `ItemCount`, `DoneCount` and `RequiredOpenCount` by relative amounts.

Other stacks: the same lock-then-relative-update in any ORM; Prisma `$transaction` with `SELECT … FOR UPDATE` via `$queryRaw`.

## Verify

- [ ] `[M]` Sending `Done: true` twice leaves `DoneCount` raised once.
- [ ] `[M]` An item id of another tenant returns 404.
- [ ] `[S]` Completing with a required item open returns 409 with its title; with optional items open it succeeds.
- [ ] `[S]` 50 parallel ticks on 50 items of one task end with `DoneCount = 50`.
- [ ] `[S]` Editing a template leaves existing tasks' items unchanged.
- [ ] `[A]` A blocked item cannot be set done before its dependency.

## Pitfalls

- **Toggle endpoints** → a double click undoes the tick → set the target value.
- **Progress as `COUNT(*)` per task in the list query** → slow lists at scale → counters updated in the same transaction.
- **Completion checked in JS, then saved** → task closes while an item is added → guarded update on `RequiredOpenCount`.
- **Template linked instead of copied** → editing it rewrites history → copy at creation.

## Related

`backend/workflows/state-machines.md` · `backend/data/concurrency.md` · `backend/workflows/recurring-tasks.md` · `backend/workflows/activity-feed.md` · `backend/data/hierarchies-trees.md`
