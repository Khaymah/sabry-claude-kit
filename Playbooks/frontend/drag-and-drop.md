# Drag and drop (sortable lists)

- **Situation:** reordering by dragging in a list or strip: menu items, form questions, product photos, homepage sections, checklist steps, choosing and ordering table columns (available ↔ shown), "the order jumps back after refresh", "dragging on the phone scrolls instead", "clicking the item started a drag", "how does a keyboard user reorder".
- **Skip when:** the order comes from data (sort in the query), the items are cards in status columns (`frontend/kanban-boards.md`), or the drop target is for files (`frontend/file-upload-ui.md`). Positions, gaps and locks on the server: `backend/data/manual-ordering-positions.md`.
- **Decision:** one library (`@dnd-kit/core` + `@dnd-kit/sortable` by default) with mouse, touch and keyboard sensors, a visible drag handle that is a real `<button>`, translated screen-reader announcements, and move earlier / later buttons on every item as the non-drag path; a drop sends one relative move (`POST …/{ItemId}/move` with `{ ListId, AfterId | null }`, the shape of `backend/data/manual-ordering-positions.md`) with an optimistic reorder and rollback, mutations on one list run in drop order, and a drop that changes nothing sends nothing. The project's drag library, endpoint and codes win over the defaults below; the non-drag alternative and the server-side tenant and list checks stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One short list (under ~200 items), one editor at a time |
| Standard | Shared lists, phones, keyboard and screen-reader users, moves between two lists |
| Advanced | Long lists (thousands), nested lists, live updates from other editors |

## Rules

### Minimum — always, never cut

- Every reorderable item has buttons to move it earlier and later (or a "move to position" menu), so dragging is never the only way (WCAG 2.2 2.5.7, AA).
- The client sends `AfterId` (the item now before it, `null` at the start), never an index, a `SortOrder` number or the whole array of a long list.
- Compute `AfterId` from the new logical order (`arrayMove` result), not from screen coordinates; in RTL the first item is on the right and is still index 0.
- The server loads the item, the list and `AfterId` with the tenant filter; anything missing → `404`, and the client rolls back (`backend/data/manual-ordering-positions.md`).
- Items are rendered as text; the drag overlay copies the same component, never `innerHTML`.

### Standard — adds

- Sensors: `MouseSensor` with an 8 px distance (clicks and links inside the item still work), `TouchSensor` with a 250 ms delay and 5 px tolerance (the page scrolls normally), `KeyboardSensor` with `sortableKeyboardCoordinates`. Use `MouseSensor` + `TouchSensor` rather than `PointerSensor` when mouse and touch need different constraints.
- Drag starts only from the handle (`setActivatorNodeRef`); the handle has `touch-action: none`, the rest of the item keeps normal scrolling; the handle's `aria-label` names the item ("Reorder: Delivery fees").
- Announcements in the UI language through `DndContext`'s `accessibility.announcements`: picked up, moved to position N of M, dropped, cancelled. Escape cancels a drag and restores the position.
- Optimistic move with snapshot and rollback (`frontend/optimistic-ui.md`); moves on one list share a mutation `scope` so the second drop waits for the first. A `404` or `409` rolls back, refetches the list and says why.
- Moves between two lists (available ↔ shown columns) send the target `ListId`; a full target list is refused by the server (`409 LIST_FULL`) and the item returns.
- Do not refetch or apply live updates while a drag is active; apply them on drop (`frontend/realtime-ui.md`).
- In a filtered view, `AfterId` is the visible item before it; the server places it right after that item in the full list.

### Advanced — adds

- Lists above ~100 items are virtualised (`@tanstack/react-virtual`) with the active item kept mounted; past ~1,000 items prefer "move to position" with a number input over long drags.
- Nested lists (sections with items) use one `DndContext` with typed ids (`Section:…`, `Item:…`) and refuse drops of a section into an item.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Item dropped where it started, or moved after itself | No request; nothing changes |
| Item deleted by another editor before the drop is saved | Server `404`; the list rolls back, refetches and shows "this item was removed" |
| Attacker sends `AfterId` from another tenant's list | `404` from the tenant-filtered lookup; nothing moves (`backend/data/manual-ordering-positions.md`) |
| Keyboard user: Tab to the handle, Space, arrows, Space | Item lifts, moves one position per arrow with an announcement in Arabic or English, drops; Escape cancels |
| Finger scrolls a long list on a phone | Page scrolls; a drag starts only after holding the handle for 250 ms |
| Clicking the item's title link | Navigates; no drag starts (8 px threshold and handle-only activation) |
| Horizontal photo strip in Arabic | First photo on the right; moving it "later" moves it left visually; the request uses logical order |
| Data at 100×: a 2,000-item list | Virtualised rows (about 30 in the DOM), memoised items so a move re-renders the moved rows only; one request per drop |
| Twice / parallel: two quick drags on one list, or two editors reorder at once | Own drags are queued by the mutation `scope` and applied in order; the other editor's move is serialised by the server's list lock and arrives as a refetch after the drop |
| Moving the 21st column into a "shown" list capped at 20 | Server `409 LIST_FULL`; the column returns to "available" with the reason |

## Example — Standard, React + dnd-kit + TanStack Query

```tsx
"use client"

import { DndContext, KeyboardSensor, MouseSensor, TouchSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core"
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable"
import { CSS } from "@dnd-kit/utilities"

export function SortableList({ ListId, Items }: { ListId: string; Items: ListItem[] }) {
  const Client = useQueryClient()
  const Key = ["ListItems", ListId]
  const Sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 8 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )
  const Move = useMutation({
    scope: { id: `list-${ListId}` },
    mutationFn: ({ ItemId, ...Body }: { ItemId: string; ListId: string; AfterId: string | null }) => PostJson(`/api/list-items/${ItemId}/move`, Body),
    onError: () => { Client.invalidateQueries({ queryKey: Key }); toast.error(Labels.MoveFailed) },
  })
  const Apply = (From: number, To: number) => {
    if (From < 0 || From === To || To < 0 || To >= Items.length) return
    const Next = arrayMove(Items, From, To)
    Client.setQueryData(Key, Next)
    Move.mutate({ ItemId: Items[From].Id, ListId, AfterId: Next[To - 1]?.Id ?? null })
  }
  const OnDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over) return
    Apply(Items.findIndex((I) => I.Id === active.id), Items.findIndex((I) => I.Id === over.id))
  }
  return (
    <DndContext sensors={Sensors} collisionDetection={closestCenter} onDragEnd={OnDragEnd} accessibility={{ announcements: Announcements, screenReaderInstructions: { draggable: Labels.DragInstructions } }}>
      <SortableContext items={Items.map((I) => I.Id)} strategy={verticalListSortingStrategy}>
        <ul>{Items.map((Item, Index) => <SortableRow key={Item.Id} Item={Item} OnEarlier={() => Apply(Index, Index - 1)} OnLater={() => Apply(Index, Index + 1)} />)}</ul>
      </SortableContext>
    </DndContext>
  )
}

function SortableRow({ Item, OnEarlier, OnLater }: SortableRowProps) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition } = useSortable({ id: Item.Id })
  return (
    <li ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition }} className="flex items-center gap-2">
      <button ref={setActivatorNodeRef} {...attributes} {...listeners} aria-label={`${Labels.Reorder}: ${Item.Name}`} className="touch-none focus-visible:ring-2"><GripIcon aria-hidden="true" /></button>
      <span className="flex-1">{Item.Name}</span>
      <button onClick={OnEarlier} aria-label={`${Labels.MoveEarlier}: ${Item.Name}`}><ChevronUp aria-hidden="true" /></button>
      <button onClick={OnLater} aria-label={`${Labels.MoveLater}: ${Item.Name}`}><ChevronDown aria-hidden="true" /></button>
    </li>
  )
}
```

`Announcements` maps dnd-kit's `onDragStart`, `onDragOver`, `onDragEnd` and `onDragCancel` callbacks to catalog strings with the item name and position. `onError` refetches rather than restoring a snapshot, because a queued second move may already have changed the cache. The endpoint is the move of `backend/data/manual-ordering-positions.md`. Other stacks: `@atlaskit/pragmatic-drag-and-drop` and Vue's `vuedraggable` (SortableJS) work too; keep the buttons and the relative move.

## Verify

- [ ] `[M]` Reorder with the keyboard only, and with the move buttons only: the order survives a reload.
- [ ] `[M]` The request path holds the item id and the body only `ListId` and `AfterId`, never an index or the full array.
- [ ] `[S]` On a phone, scroll a long list by swiping over items: no drag starts.
- [ ] `[S]` With a screen reader in Arabic: pick up, move and drop are announced.
- [ ] `[S]` Make the move endpoint fail: the list returns to the server's order with a message.
- [ ] `[A]` A 2,000-item list keeps about 30 rows in the DOM while dragging.

## Pitfalls

- **Drag without buttons** → keyboard, switch and some touch users cannot reorder → move buttons on every item.
- **Whole item as the drag source** → links and text selection break, phones cannot scroll → handle only.
- **Sending the full order array** → races overwrite each other and long lists are huge → relative move.
- **`PointerSensor` alone on touch screens** → drags start while scrolling → touch sensor with a delay.

## Related

`backend/data/manual-ordering-positions.md` · `frontend/kanban-boards.md` · `frontend/optimistic-ui.md` · `frontend/accessibility.md` · `frontend/image-cropper-gallery.md` · `frontend/realtime-ui.md` · `frontend/touch-mobile-web.md`
