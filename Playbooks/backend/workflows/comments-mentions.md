# Comments and @mentions

- **Situation:** comments on tasks, tickets, orders or documents; "@Ahmed check this"; notify mentioned people and followers; edit or delete a comment; the mentioned user left the company or was renamed.
- **Skip when:** a single free-text notes field with no authors, threads or notifications.
- **Decision:** comment bodies store mentions as stable tokens (`<@UserId>`) that the server parses itself, keeps only for users who can read the parent record, saves in `CommentMentions`, and resolves to display names at read time; notifications go through the outbox with a dedupe key per comment and user, so edits notify only newly added mentions. Names, limits and codes are defaults when the project has none, and the owner's or project's existing ones win; tenant filter, parent-access checks and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Comments with mentions on one entity type |
| Standard | Edits and deletes, followers, autocomplete, several entity types |
| Advanced | Threads, reactions, real-time updates, digest emails |

## Rules

### Minimum — always, never cut

- Reading or writing a comment requires read access to its parent record (`backend/auth/rbac.md`, `backend/auth/scoped-access.md`); a comment id alone never grants access.
- The server parses mentions from the body; a mention list sent by the client is ignored.
- A mention is kept only when the user is active, in the same tenant and can read the parent; otherwise the token is stored as plain text and nobody is notified, with no error that reveals whether the user exists.
- Body is plain text or Markdown, capped (default 10,000 characters), stored as sent and escaped when rendered; raw HTML is never rendered.
- `CommentMentions(CommentId, UserId)` unique; one user mentioned five times is one mention.
- Notifications are outbox rows written in the comment's transaction with `DedupeKey = Comment:<Id>:Mention:<UserId>` (`domains/messaging/notifications.md`); the author is never notified of their own comment or self-mention.

### Standard — adds

- Edits by the author only, with `Version` (`409 EDIT_CONFLICT`), `EditedAt` set and the previous body kept in `CommentRevisions`. Added mentions notify; removed mentions delete the user's still-unread in-app notification; sent emails stay sent.
- Deletes are soft (`backend/data/soft-delete.md`); a deleted comment with replies shows a "deleted" placeholder, its body is not returned; moderators may delete others' comments, recorded in the audit log.
- Followers: the author and mentioned users follow the parent; new comments notify followers once per comment, with a mute option per record.
- Autocomplete `GET /records/:Id/mentionable?Q=` returns at most 10 users who can read that record, tenant-scoped, prefix match on normalised names with `Q` at 1–50 characters (`backend/data/search.md`).
- Mentions per comment capped (default 20); `@all` only for roles the owner allows, fanned out in chunks.
- A deactivated or deleted user's comments stay; author and mention render as "Deleted user" / "مستخدم محذوف"; after a personal-data purge the name is gone from every render (`backend/data/data-retention.md`).
- A client `RequestId` per post, unique per author, makes a resubmit return the first comment.

### Advanced — adds

- Threads one level deep (`ParentCommentId`), reactions as a unique `(TenantId, CommentId, UserId, Emoji)`.
- Live updates over SSE scoped by the same parent-access check.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Body contains `<@id>` of a user in another tenant | Stored as plain text, no notification, `201` like any comment; existence not revealed |
| Mentioned user is in the tenant but has no access to this branch's record | No notification and no access granted; rendered as plain text |
| User renamed from "Ahmed" to "Ahmed Ali" | Old comments show "Ahmed Ali": tokens are resolved at read time |
| Mentioned user deleted later | Renders "Deleted user"; no notifications are sent to them |
| Edit adds @Mona and keeps @Omar | Only Mona is notified; Omar's dedupe key already exists |
| Edit removes @Omar before he opened the notification | His unread in-app notification is removed; the email already sent is not recalled |
| The same comment saved twice with the same mentions | No new notifications: dedupe key per comment and user |
| Body of 50,000 characters, or `<script>` in it | Over the cap → `400 VALIDATION_FAILED` (`too_big` on `Body`); script stored as text, escaped on render |
| Parent record soft-deleted | Comments hidden and not listable; restoring the parent restores them |
| Data at 100×: one record with 20,000 comments | Keyset paging on `(EntityType, EntityId, CreatedAt, Id)`; author and mention names resolved in one query per page |
| Twice / parallel: Post clicked twice | Unique `(TenantId, AuthorId, RequestId)`: the second returns the first comment with `200`; one notification |
| Two edits of the same comment from two tabs | The second gets `409 EDIT_CONFLICT` with the current body |

## Example — Standard, Bun + Hono + Drizzle

```ts
const MENTION = /<@([0-9a-f-]{36})>/g

export async function CreateComment(Ctx: TCtx, Input: TCreateComment) {
  const { Body, EntityType, EntityId, RequestId } = CreateCommentSchema.parse(Input)
  return Db.transaction(async (Tx) => {
    await AssertCanReadRecord(Tx, Ctx, EntityType, EntityId)
    const [Comment] = await Tx.insert(Comments)
      .values({ TenantId: Ctx.TenantId, EntityType, EntityId, AuthorId: Ctx.UserId, Body, RequestId })
      .onConflictDoNothing({ target: [Comments.TenantId, Comments.AuthorId, Comments.RequestId] })
      .returning()
    if (!Comment) return GetCommentByRequest(Tx, Ctx, RequestId)
    const Wanted = [...new Set([...Body.matchAll(MENTION)].map((M) => M[1]))].filter((Id) => Id !== Ctx.UserId).slice(0, 20)
    const Allowed = await UsersWhoCanRead(Tx, Ctx.TenantId, EntityType, EntityId, Wanted)
    if (Allowed.length) {
      await Tx.insert(CommentMentions).values(Allowed.map((UserId) => ({ CommentId: Comment.Id, UserId }))).onConflictDoNothing()
      await Tx.insert(Outbox).values(Allowed.map((UserId) => ({
        TenantId: Ctx.TenantId, AggregateId: Comment.Id, Topic: "Comments.Mentioned", DedupeKey: `Comment:${Comment.Id}:Mention:${UserId}`,
        Payload: { CommentId: Comment.Id, UserId },
      }))).onConflictDoNothing({ target: [Outbox.TenantId, Outbox.DedupeKey], where: sql`"DedupeKey" IS NOT NULL` })
    }
    return Comment
  })
}
```

`CreateCommentSchema` checks `EntityType` against an allow-list (`z.enum`) that maps to known tables, `EntityId` and `RequestId` as UUIDs and `Body` at 1–10,000 characters, so no raw input reaches the parent lookup. `UsersWhoCanRead` filters by tenant, active status and the record's access rule in one query. The renderer replaces each `<@id>` with the current name for ids in `CommentMentions` and leaves any other token as text.

Other stacks: the same token format works with any editor (Tiptap, Lexical) if the client serialises mentions to `<@id>`.

## Verify

- [ ] `[M]` A user without access to the record gets 404 on its comments and is never notified by a mention.
- [ ] `[M]` Mentioning a user of another tenant creates no mention row and no notification.
- [ ] `[M]` `<img onerror>` in a body renders as text.
- [ ] `[S]` An edit that adds one mention sends exactly one new notification.
- [ ] `[S]` Renaming a user changes the name in old comments.
- [ ] `[S]` Posting twice with the same `RequestId` creates one comment.

## Pitfalls

- **Storing "@Ahmed" text and matching names** → wrong person notified, broken on rename → id tokens.
- **Trusting the client's mention list** → notifications to anyone, including other tenants → parse on the server.
- **Mentions grant access** → data leak to a user outside the branch → access is never granted by a mention.
- **Re-notifying everyone on each edit** → spam → dedupe key per comment and user.

## Related

`domains/messaging/notifications.md` · `backend/auth/rbac.md` · `backend/auth/scoped-access.md` · `backend/data/soft-delete.md` · `backend/data/search.md` · `security/injection.md`
