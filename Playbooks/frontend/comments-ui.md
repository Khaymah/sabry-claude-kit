# Comments UI

- **Situation:** the comments box under a task, ticket, order or document: writing a comment, "@Ahmed" with a picker, showing mentions as names, edit and delete, "deleted user", replies, "the comment was posted twice", "the mention list shows people from another branch", a long thread that loads slowly.
- **Skip when:** a single free-text notes field, or chat between people (`frontend/chat-ui.md`). Server rules (parsing mentions, who is notified, edit window, dedupe): `backend/workflows/comments-mentions.md`.
- **Decision:** the composer shows mentions as names but submits stored tokens (`<@UserId>`) only for people picked from the server's mentionable list for that record; the thread renders bodies as escaped text, turning tokens into names from the map the API returns, never from text the user typed. Posting carries a `RequestId` made once per draft; edits carry `Version` and handle `409 EDIT_CONFLICT`. Token format, endpoints and limits are defaults from `backend/workflows/comments-mentions.md` when the project has none; the project's editor wins. Escaped rendering, the server deciding who is mentioned and record-scoped mention search stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Plain comments, newest page plus "load earlier", no mentions |
| Standard | Mentions with a picker, edit and delete, deleted placeholders, optimistic post, conflict handling |
| Advanced | One-level replies, reactions, live updates, Markdown |

## Rules

### Minimum — always, never cut

- Render the body as text (`whitespace-pre-wrap break-words`, `dir="auto"`); never `dangerouslySetInnerHTML`. Markdown only through a renderer with raw HTML off (react-markdown without `rehype-raw`), links limited to `https:` and internal paths.
- The composer checks the server cap (default 10,000 characters, trimmed, not empty) and shows a counter near it; the server still decides.
- Post sends a `RequestId` created when the draft starts; a retry or second click reuses it and gets the first comment back. Renew it only after success.
- Never clear the composer until the server confirmed; on failure the text stays with Retry.
- Edit and Delete buttons are shown from the `AllowedActions` list the API returns per comment (`frontend/permission-aware-ui.md`); hiding them is a convenience, the server enforces.

### Standard — adds

- Mentions: typing `@` at the start or after a space opens a listbox fed by `GET /records/:Id/mentionable?Q=` (1–50 characters, debounced 200 ms, at most 10 results, `frontend/search-as-you-type.md`). Arrow keys move, Enter or Tab picks, Escape closes; the textarea keeps focus with `aria-activedescendant`.
- A picked person is shown as `@Name` in the textarea and kept in a `Picked` list; at submit, `@Name` text for picked people becomes `<@UserId>`, longest names first. Text that merely looks like a mention stays text.
- Rendering: split the body on `<@uuid>` tokens; a token in the response's `Mentions` map shows `@Name`, or "مستخدم محذوف" when the map has `null`; a token not in the map was never a valid mention (the server stored it as text) and renders as that literal text, never resolved by the client.
- Optimistic post: show the comment greyed with "جارٍ الإرسال" at the end of the thread; replace it with the server copy matched by `RequestId`.
- Edit opens the text with tokens turned back into `@Name` and `Picked` filled; save sends `Version`. `409 EDIT_CONFLICT` shows the current body next to the user's text with "استخدم نسختي" or "إلغاء", never a silent overwrite.
- Delete asks for confirmation (`frontend/modals-dialogs.md`); a deleted comment with replies shows "تم حذف هذا التعليق" in place.
- Thread paging: newest 20 first, "عرض التعليقات الأقدم" loads earlier pages with the API's cursor; a new comment from the user scrolls into view and moves focus to it.
- Times: relative under 24 h, then the date in the tenant zone; "(معدل)" when `EditedAt` is set, with the edit time in a tooltip and the accessible name.

### Advanced — adds

- Replies one level deep; "رد" opens a composer under the parent with its own `RequestId`.
- Reactions as toggles with `aria-pressed` and a count; optimistic with rollback (`frontend/optimistic-ui.md`).
- Live: the record's change event invalidates the thread key (`frontend/realtime-ui.md`); a new comment from others shows a "تعليقات جديدة" button if the user is typing, never a reflow under the cursor.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Post clicked twice, or Enter then click (Twice / parallel) | Same `RequestId`: one comment; the second call returns the first with `200`; one optimistic item |
| User types `@Mona` by hand without picking her | Sent as text; nobody is notified; shown as plain text |
| Picker search for a person in another branch who cannot read the record | Not in the results; the server ignores a hand-written token for them too |
| Attacker pastes `<@uuid-of-another-tenant-user>` into the body | Stored as text by the server; renders as the raw text, no name, no notification |
| Mentioned user deleted later | Token renders "مستخدم محذوف"; no profile link |
| Body contains `<img src=x onerror=alert(1)>` or a `javascript:` link | Shown as text; no link created |
| Two tabs edit the same comment | Second save gets `409 EDIT_CONFLICT`; the conflict view shows both versions |
| Data at 100×: a record with 20,000 comments | First page of 20 renders; earlier pages on demand; names arrive in the page's `Mentions` map, no request per comment |
| Comment of 12,000 characters pasted | Counter shows the excess, Post disabled; if sent anyway the server's `400 VALIDATION_FAILED` (`too_big` on `Body`) shows under the composer |
| Parent record deleted while the thread is open | Next request returns `404`; the thread shows "السجل غير متاح" and the composer is disabled with the draft still visible |
| Post fails offline | Item turns "لم يتم الإرسال" with Retry; Retry reuses the `RequestId` |

## Example — Standard, React

```tsx
const TokenPattern = /<@([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})>/g
const EscapeRegex = (Value: string) => Value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

export function ToStoredBody(Text: string, Picked: { UserId: string; Name: string }[]) {
  const Sorted = [...Picked].sort((A, B) => B.Name.length - A.Name.length)
  return Sorted.reduce((Body, P) => Body.replace(new RegExp(`@${EscapeRegex(P.Name)}(?![\\p{L}\\p{N}])`, "gu"), `<@${P.UserId}>`), Text.trim())
}

export function ToEditableText(Body: string, Mentions: Record<string, string | null>) {
  return Body.replace(TokenPattern, (Token, Id: string) => (Mentions[Id] ? `@${Mentions[Id]}` : Token))
}

export function CommentBody({ Body, Mentions }: { Body: string; Mentions: Record<string, string | null> }) {
  const Parts = Body.split(TokenPattern)
  return (
    <p dir="auto" className="whitespace-pre-wrap break-words">
      {Parts.map((Part, Index) => {
        if (Index % 2 === 0) return Part
        if (!(Part in Mentions)) return `<@${Part}>`
        const Name = Mentions[Part]
        return <bdi key={Index} className="rounded bg-blue-50 px-1 font-medium text-blue-900">@{Name ?? Labels.DeletedUser}</bdi>
      })}
    </p>
  )
}
```

`String.split` with one capture group puts the user id at every odd index, so text parts are rendered as strings that React escapes. `ToStoredBody` replaces only names the user picked, longest first, so "@Ahmed Ali" is not cut by "@Ahmed"; the lookahead stops "@Ahmed" matching "@Ahmed2". Other stacks: Tiptap or Lexical mention nodes serialise to the same `<@UserId>` token; Vue renders the same split.

## Verify

- [ ] `[M]` A comment with `<script>alert(1)</script>` shows as text.
- [ ] `[M]` Double-click Post with a 3 s delay: one comment in the thread and in the database.
- [ ] `[S]` Pick "Ahmed Ali" and also type "@Ahmed" by hand: only Ahmed Ali becomes a token.
- [ ] `[S]` Delete a mentioned user: the comment shows "مستخدم محذوف".
- [ ] `[S]` Edit in two tabs: the second shows the conflict view.
- [ ] `[A]` A reply from another session appears without moving the caret of the user typing.

## Pitfalls

- **Sending mention ids from the client as a separate list** → anyone can notify anyone → server parses tokens from the body.
- **Name stored in the body** → renames break old comments → tokens resolved at read time.
- **Clearing the composer before the response** → text lost on failure → clear on success.
- **Mention picker searching all tenant users** → leaks names across branches → record-scoped endpoint.
- **Markdown renderer with raw HTML on** → stored XSS → raw HTML off, `https:` links only.

## Related

`backend/workflows/comments-mentions.md` · `frontend/search-as-you-type.md` · `frontend/optimistic-ui.md` · `frontend/permission-aware-ui.md` · `frontend/modals-dialogs.md` · `security/xss-user-content.md`
