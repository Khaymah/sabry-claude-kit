# Chat UI

- **Situation:** the browser side of chat between people: the conversation list with unread counts, the message pane, the composer, "the message appears twice", "messages jump around", "it scrolls me to the bottom while I read old messages", Arabic and English in one bubble, failed sends, "Enter sends while I'm still typing Arabic".
- **Skip when:** an AI assistant streaming its answer (`ai/streaming-ui.md`), comments on a record (`frontend/comments-ui.md`), or a hosted chat SDK (Stream, Sendbird) whose UI kit owns the pane. Sends use `POST` and the stream is SSE; a socket-based transport follows `frontend/websocket-client.md` with the same merge rules. Server side, `Seq`, membership and limits: `domains/messaging/in-app-chat.md`; typing dots and online state: `domains/messaging/presence-typing.md`.
- **Decision:** the client keeps one ordered list per conversation keyed by the server's `Seq`, shows a sent message at once as a local pending bubble keyed by its `ClientMessageId`, and replaces it when the stored copy arrives (from the send response or the stream), so it never appears twice; the realtime event is only a doorbell that triggers `GET ?AfterSeq=<last Seq>`, and any gap is filled the same way. The view auto-scrolls only when the reader is already at the bottom. Endpoint names and limits follow `domains/messaging/in-app-chat.md` when the project has none; the project's chat components win. Escaped plain-text rendering, server-side membership and no client-decided order stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One-to-one support chat, polling every 5 s while open |
| Standard | Realtime doorbell, pending and failed bubbles, gap fill, unread, scroll anchoring, read receipts |
| Advanced | Virtualised history of thousands of messages, attachments, edits and deletes live, offline send queue |

## Rules

### Minimum — always, never cut

- Order by `Seq` only. Never sort by `CreatedAt` or by arrival order; device clocks and the network reorder them.
- Every send carries a `ClientMessageId` created once with `crypto.randomUUID()`; a retry of that bubble reuses it, so the server returns the same stored message.
- Render bodies as text with `dir="auto"` and `whitespace-pre-wrap break-words`; never `dangerouslySetInnerHTML`. Links are detected and rendered as `<a rel="noopener noreferrer nofollow" target="_blank">` only for `https:` URLs.
- Validate in the composer like the server (trimmed 1–4,000 characters): Send is disabled for empty text, and a counter appears near the limit.
- Enter sends, Shift+Enter makes a new line, and nothing is sent while `event.nativeEvent.isComposing` is true (Arabic and other IME input).
- A conversation the user cannot see (`404`) shows "المحادثة غير متاحة" and removes it from the list; never a retry loop.

### Standard — adds

- Pending bubbles show a clock icon; a failed one shows "لم يتم الإرسال" with Retry and Delete, keeps its text, and stays after reload only if the project keeps drafts locally.
- Merge rule: confirmed messages in a `Map` by `Seq`; drop a pending bubble when a confirmed message with the same `ClientMessageId` exists; pending bubbles render after all confirmed ones in creation order.
- On the `chat.message` event, on reconnect and when a `Seq` arrives more than 1 above the last known one, fetch `AfterSeq=<last Seq>&Limit=100` in a loop until empty; only one catch-up per conversation runs at a time.
- Older history loads upward in pages of 50 when the user scrolls to the top (`BeforeSeq`, validated on the server like `AfterSeq`), keeping the visible message in place (`frontend/infinite-lists.md`).
- Scroll anchoring: if the reader is within 80 px of the bottom, new messages scroll into view; otherwise a "رسائل جديدة ↓" button with the count appears and nothing moves.
- Read receipts: send the highest `Seq` actually visible (IntersectionObserver), at most once per 2 s per conversation, only while the tab is visible.
- Unread per conversation comes from the server (`LastSeq − LastReadSeq`); the list sorts by the last message `Seq`/time from the server.
- The message list is `role="log"` with `aria-live="polite"`; the composer has a visible label or `aria-label`; each bubble names the sender for screen readers even when grouped visually.
- Typing dots and presence follow `domains/messaging/presence-typing.md`: send at most one typing hint per 3 s, hide it after 6 s without a refresh.

### Advanced — adds

- Virtualise the pane past ~300 messages with a reversed list (`@tanstack/react-virtual`, measured rows), and keep at most ~1,000 messages in memory per conversation.
- Edits and deletes arrive as the same doorbell; the client refetches the affected `Seq` and shows "تم حذف هذه الرسالة" in place, so `Seq` has no visual hole.
- Attachments upload first (`frontend/file-upload-ui.md`), then the message is sent with the `FileId`; images show with fixed aspect boxes to avoid jumps.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Send times out, then the stream delivers the stored message | The confirmed message with the same `ClientMessageId` replaces the pending bubble; one bubble, no Retry shown |
| Retry pressed on a failed bubble that had actually been saved (Twice / parallel) | Same `ClientMessageId` → the server returns the stored message with `200`; one bubble |
| Two events arrive with `Seq` 41 then 44 | Gap detected: one `AfterSeq=41` fetch fills 42 and 43; messages render 41–44 in order |
| Laptop asleep for 3 hours, 900 new messages | On wake: `AfterSeq` pages of 100 until empty, then scroll stays where the reader was with "رسائل جديدة" |
| Data at 100×: a group with 50,000 messages opened | Only the latest 50 load; older pages on scroll up; virtualised rows; memory capped near 1,000 messages |
| User reads an old message while new ones arrive | No scroll jump; the new-messages button counts them |
| Arabic word followed by an English product code and a number | `dir="auto"` per bubble plus `<bdi>` around names; punctuation stays on the correct side |
| Body contains `<script>` or `javascript:` link | Shown as text; only `https:` links are clickable |
| User removed from the group while the pane is open | The next fetch or send returns `404`; the pane shows "المحادثة غير متاحة" and the composer is disabled |
| Composer with 4,500 characters pasted | Counter shows the excess, Send disabled; nothing is sent to be rejected with `400` |
| Sending 40 messages in 10 s | After 30 the server answers `429` with `Retry-After`; the bubbles beyond show failed with Retry after that delay |
| IME composition: Enter pressed to choose a word | No send; Enter after composition ends sends |

## Example — Standard, TanStack Query

```ts
export type Confirmed = { Seq: number; ClientMessageId: string; SenderId: string; Body: string; DeletedAt: string | null }
export type Pending = { ClientMessageId: string; Body: string; Status: "Sending" | "Failed" }

export function MergeMessages(Current: Confirmed[], Incoming: Confirmed[]) {
  const BySeq = new Map(Current.map((M) => [M.Seq, M]))
  for (const M of Incoming) BySeq.set(M.Seq, M)
  return [...BySeq.values()].sort((A, B) => A.Seq - B.Seq).slice(-1000)
}

export const VisiblePending = (Messages: Confirmed[], Local: Pending[]) => {
  const Done = new Set(Messages.map((M) => M.ClientMessageId))
  return Local.filter((P) => !Done.has(P.ClientMessageId))
}

export function useCatchUp(ConversationId: string) {
  const Scope = useScope()
  const Client = useQueryClient()
  const Running = useRef<Promise<void> | null>(null)
  return () => {
    Running.current ??= (async () => {
      const Key = ChatKeys.Messages(Scope, ConversationId)
      for (let Guard = 0; Guard < 50; Guard++) {
        const Last = Client.getQueryData<Confirmed[]>(Key)?.at(-1)?.Seq
        if (Last === undefined) break
        const Page = await GetMessages(ConversationId, { AfterSeq: Last, Limit: 100 })
        Client.setQueryData<Confirmed[]>(Key, (Old) => MergeMessages(Old ?? [], Page.Data))
        if (Page.Data.length < 100) break
      }
    })().finally(() => { Running.current = null })
    return Running.current
  }
}

export function OnComposerKeyDown(Event: React.KeyboardEvent<HTMLTextAreaElement>, Send: () => void) {
  if (Event.key !== "Enter" || Event.shiftKey || Event.nativeEvent.isComposing) return
  Event.preventDefault()
  Send()
}
```

The stream handler calls the catch-up function for its conversation; the send mutation adds a `Pending` row, posts `{ ClientMessageId, Body }`, and on success merges the returned message, which removes the bubble through `VisiblePending`. A second doorbell while a catch-up runs reuses the same promise. A conversation with nothing cached does not catch up from `Seq` 0: its first query loads the latest 50, and catch-up starts from there. Other stacks: React Native uses an inverted `FlatList` with the same merge; Socket.IO or a hosted SDK still dedupes by `ClientMessageId`.

## Verify

- [ ] `[M]` Throttle the send to 10 s and fire the stream event first: one bubble.
- [ ] `[M]` `<b>x</b>` and `javascript:alert(1)` render as text.
- [ ] `[M]` Arabic IME: Enter selecting a suggestion does not send.
- [ ] `[S]` Drop events 42–43 (block one stream message): the pane still shows 41–44 in order.
- [ ] `[S]` Scroll up 3 screens, receive 5 messages: no jump, button shows 5.
- [ ] `[S]` Read receipts: at most one request per 2 s while scrolling.
- [ ] `[A]` Open a 50,000-message conversation: DOM holds under ~60 bubbles.

## Pitfalls

- **Appending stream messages to the array** → duplicates and wrong order → merge by `Seq`.
- **New `ClientMessageId` on Retry** → the message is stored twice → keep the bubble's id.
- **`scrollIntoView` on every message** → reader thrown to the bottom → anchor only when at the bottom.
- **Read receipt per scroll event** → request storm → highest visible `Seq`, throttled.
- **Linkify by regex into HTML** → XSS → build `<a>` elements from parsed parts.

## Related

`domains/messaging/in-app-chat.md` · `domains/messaging/presence-typing.md` · `frontend/realtime-ui.md` · `frontend/infinite-lists.md` · `frontend/optimistic-ui.md` · `frontend/rtl-i18n.md` · `ai/streaming-ui.md` · `frontend/websocket-client.md`
