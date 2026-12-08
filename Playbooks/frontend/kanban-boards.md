# Kanban boards

- **Situation:** a board of columns and cards: tasks, leads pipeline, order or ticket statuses, kitchen or workshop stages, "drag the card to the next column", "the card jumps back after refresh", "two people moving cards at once", "the board is slow with 3,000 cards", "can I move cards without a mouse".
- **Skip when:** the order of items never changes by hand and status changes only through a form or action button (a plain list or table is simpler).
- **Decision:** a drop sends one relative move `{ CardId, ListId, AfterId | null }` to the server (`backend/data/manual-ordering-positions.md`); the card moves optimistically only when the columns are plain ordering, while a column that is a status with side effects (stock, money, customer message) waits for the server's transition (`backend/workflows/state-machines.md`). Drag uses one library with pointer, touch and keyboard sensors plus a "Move to…" menu, and every column loads a page of cards, never the whole board. The project's drag library, move endpoint and codes win over the defaults below; the server-side transition check, tenant filter and the non-drag alternative stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One user per board, columns are plain lists, under ~200 cards |
| Standard | Shared boards, columns that are statuses, keyboard and touch users, live updates |
| Advanced | Thousands of cards, WIP limits, swimlanes, offline or heavy multi-user editing |

## Rules

### Minimum — always, never cut

- The client never sends an index, a `SortOrder` number or a full ordering array for a long list; it sends `AfterId` (the card now before it in the target column, `null` at the top).
- Allowed target columns come from the server per card (`AllowedTransitions`); the UI only greys out the others. The server still answers `409 INVALID_TRANSITION` for a forbidden drop, and the card returns to where it was with the reason in words.
- Every drag has a non-drag way to do the same move: a "Move to…" menu on the card with the column and position (WCAG 2.2 2.5.7 Dragging Movements).
- Card text is rendered as text, never `dangerouslySetInnerHTML` (`security/xss-user-content.md`); cards carry only the fields they show.
- A drop that does not change column or position sends nothing.

### Standard — adds

- Sensors: `PointerSensor` with an 8 px distance, `TouchSensor` with a 250 ms press delay (so the page still scrolls), `KeyboardSensor` with `sortableKeyboardCoordinates`. Screen-reader announcements in the UI language: picked up, over column X position N, dropped, cancelled.
- Plain ordering: optimistic move with snapshot and rollback (`frontend/optimistic-ui.md`); moves on one board share a mutation `scope` so they reach the server in drop order.
- Status columns: the card stays in place with a pending style and `aria-busy` until the server confirms, then moves; never show "Shipped" before the server says so.
- The board query returns each column's first 50 cards plus its server `Count`; "Show more" loads the next page with the API's cursor. Column headers show the server count, not the number loaded.
- Live updates: SSE hints `{ Type, EntityId, Version }` invalidate the board key (`frontend/realtime-ui.md`); an event whose `Version` is not newer than what the screen has is ignored. Do not refetch while a drag is in progress; refetch on drop.
- A `404 CARD_NOT_FOUND` on move removes the card from the screen with a message ("moved or deleted by someone else") and refetches the column.

### Advanced — adds

- Virtualise a column once it renders more than ~100 cards (`@tanstack/react-virtual`), keeping the dragged card mounted while it is out of view.
- WIP limits are checked by the server inside the move; the header shows `Count / Limit` and a full column refuses with the server's `409` reason.
- Swimlanes (by assignee or priority) are a second grouping key on the same move: `{ ListId, LaneId, AfterId }`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Card dropped back on its own place | No request, no toast |
| Card dragged from "Packed" to "New" when the transition map forbids it | Column greyed during the drag; if forced (stale map), the server returns `409 INVALID_TRANSITION`, the card returns, the toast names the current status |
| Card was deleted by another user before the drop | `404 CARD_NOT_FOUND`; card removed from the screen, message shown, column refetched |
| Board filtered to "my cards", dropped after a visible card | `AfterId` is that visible card; the server places it right after it in the full list, so clearing the filter shows the expected order |
| User drags the same card twice quickly | Mutations share the board `scope`; the second waits for the first, the final position is the last drop |
| Twice / parallel: two users drop different cards after the same card at the same second | The server serialises both under the list lock; both clients receive the SSE hint and converge on the server order within a second |
| Two users move the same card to different columns at once | The second gets `409 EDIT_CONFLICT`; its card returns, the board refetches and shows where the card went |
| Attacker edits the request to put `ListId` of another tenant's board | `404 LIST_NOT_FOUND`; nothing moves; the UI never decides access from the board it rendered |
| Data at 100×: 6,000 cards across 8 columns | Board loads 8 × 50 cards plus counts in one request; "Show more" pages by cursor; virtualised columns keep DOM under ~800 nodes; a move updates one row on the server |
| Network drops during an optimistic move | Only the two touched columns are restored from the snapshot; toast "Could not move, restored" with Retry, which resends the same `{ CardId, ListId, AfterId }` (a repeated move lands in the same place) |
| Keyboard-only user | Tab to the card, Space picks up, arrows move in the direction shown on screen (also in RTL), Space drops, Escape cancels; each step announced in the UI language |
| Phone user scrolls the board horizontally | The 250 ms press delay lets the swipe scroll; a long press starts the drag |
| SSE event arrives while the user is mid-drag | Ignored until the drop; the board refetches after the move settles |

## Example — Standard, Next.js + dnd-kit + TanStack Query

```tsx
"use client"

import { DndContext, KeyboardSensor, PointerSensor, TouchSensor, closestCorners, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core"
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable"
import { useMutation, useQueryClient } from "@tanstack/react-query"

export function ComputeMove(Lists: TList[], ActiveId: string, OverId: string): TMove | null {
  if (ActiveId === OverId) return null
  const From = Lists.find((L) => L.CardIds.includes(ActiveId))
  const To = Lists.find((L) => L.Id === OverId || L.CardIds.includes(OverId))
  if (!From || !To) return null
  const Without = To.CardIds.filter((Id) => Id !== ActiveId)
  const OverPos = Without.indexOf(OverId)
  const Down = From.Id === To.Id && From.CardIds.indexOf(ActiveId) < From.CardIds.indexOf(OverId)
  const At = OverPos === -1 ? Without.length : OverPos + (Down ? 1 : 0)
  const Order = [...Without.slice(0, At), ActiveId, ...Without.slice(At)]
  if (From.Id === To.Id && Order.every((Id, I) => Id === From.CardIds[I])) return null
  return { CardId: ActiveId, FromListId: From.Id, ListId: To.Id, AfterId: Order[At - 1] ?? null, Order }
}

export function Board({ BoardId, Scope, Lists }: TBoardProps) {
  const Client = useQueryClient()
  const Key = Keys.Board(Scope, BoardId)
  const Sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )
  const Move = useMutation({
    mutationKey: ["BoardMove", BoardId],
    scope: { id: `board-${BoardId}` },
    mutationFn: (M: TMove) => PostMove({ CardId: M.CardId, ListId: M.ListId, AfterId: M.AfterId }),
    onMutate: async (M) => {
      await Client.cancelQueries({ queryKey: Key })
      const Before = Client.getQueryData<TBoard>(Key)
      Client.setQueryData<TBoard>(Key, (B) => B && ApplyMove(B, M))
      return { Before }
    },
    onError: (Error: ApiError, M, Ctx) => {
      const Saved = Ctx?.Before?.Lists.filter((L) => L.Id === M.FromListId || L.Id === M.ListId) ?? []
      Client.setQueryData<TBoard>(Key, (B) => B && { ...B, Lists: B.Lists.map((L) => Saved.find((S) => S.Id === L.Id) ?? L) })
      Toast.Error(MoveErrorText(Error.Code))
    },
    onSettled: () => {
      if (Client.isMutating({ mutationKey: ["BoardMove", BoardId] }) === 1) Client.invalidateQueries({ queryKey: Key })
    },
  })
  const OnDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over) return
    const M = ComputeMove(Lists, String(active.id), String(over.id))
    if (M) Move.mutate(M)
  }
  return (
    <DndContext sensors={Sensors} collisionDetection={closestCorners} onDragEnd={OnDragEnd} accessibility={{ announcements: Announcements, screenReaderInstructions: { draggable: Labels.DragHelp } }}>
      {Lists.map((L) => <Column key={L.Id} List={L} />)}
    </DndContext>
  )
}
```

`ApplyMove` patches only the two touched columns and rollback restores only those two; the board refetches once the last queued move settles; status boards skip `onMutate` and show the pending card until `onSuccess`. Other stacks: Vue uses `vue-draggable-plus` or `@dnd-kit/vue` with the same move payload; Pragmatic drag and drop sends the same `AfterId`.

## Verify

- [ ] `[M]` Moving a card and reloading keeps the order; the request body has `AfterId`, not an index.
- [ ] `[M]` A forbidden drop forced through the API returns `409` and the card returns with a message.
- [ ] `[M]` Every move is possible from the "Move to…" menu with the keyboard only.
- [ ] `[S]` Two browsers: a move in one appears in the other within a second, no duplicate cards.
- [ ] `[S]` On a phone, the board scrolls with a swipe and drags after a long press.
- [ ] `[A]` A column with 3,000 cards scrolls smoothly and the header shows the server count.

## Pitfalls

- **Sending the whole column's id array on every drop** → races overwrite each other's moves → one relative move.
- **Rolling back the whole board snapshot** → erases a teammate's move that arrived meanwhile → patch the touched columns only.
- **Optimistic "Delivered"** → customer notified, then the server refuses → status columns wait for the server.
- **Drag-only UI** → keyboard and switch users cannot work → "Move to…" menu.
- **Refetching during the drag** → card jumps under the pointer → hold refetches until drop.

## Related

`backend/data/manual-ordering-positions.md` · `backend/workflows/state-machines.md` · `frontend/optimistic-ui.md` · `frontend/realtime-ui.md` · `frontend/accessibility.md` · `frontend/rtl-i18n.md`
