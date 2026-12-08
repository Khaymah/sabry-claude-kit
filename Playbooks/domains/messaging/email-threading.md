# Email threading (outbound)

- **Situation:** all emails about one ticket, order or request should appear as one conversation in Gmail and Outlook, "every update opens a new email", or the opposite: "all our password-reset emails are stacked in one Gmail thread", replies from the customer must continue the same thread, `Message-ID`, `In-Reply-To` and `References` headers, a ticket renamed or merged.
- **Skip when:** each email stands alone and nobody replies (receipts, OTP): then only the "avoid unwanted threading" rules apply. Receiving replies, reply tokens, loop and auto-reply detection: `domains/messaging/inbound-email.md`; sending, suppression and templates: `domains/messaging/email.md`.
- **Decision:** a thread is an `EmailThreads` row per `(TenantId, EntityType, EntityId)` that stores a fixed base subject, the root `Message-ID` and the latest message id in the conversation (ours or the customer's); every email for that entity gets our own `Message-ID` derived from its send row, `In-Reply-To` the latest id, `References` the root plus the last ten ids, the same base subject, and a `Reply-To` carrying the thread's reply token; after the provider accepts, the id it really used is stored. Stand-alone emails get distinct subjects and no thread headers. Names and caps are defaults when the project has none; the owner's subject format and helpdesk wins. Header sanitising and never leaking another tenant's ids in headers are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Ticket or order update emails that should group, no inbound replies |
| Standard | Two-way email on tickets or requests, inbound replies continue the thread |
| Advanced | Merged and split threads, several mailboxes per tenant, Outlook-specific grouping |

## Rules

### Minimum — always, never cut

- `Message-ID` is `<SendId@mail.<domain>>` with the send row's random UUID: stable for that row across retries (so a resent copy is recognised as the same message), unique across rows, and free of tenant names, emails or sequential numbers.
- Thread headers: `In-Reply-To: <latest id>` and `References: <root> … <last ten ids>`, space-separated, folded by the mail library; never longer than about 900 characters on one logical header.
- Same base subject for the whole thread, with a stable reference in it (`[#10234] Delivery delayed`); Gmail splits a conversation when the subject changes, so the thread keeps the subject it started with even if the ticket title is edited.
- Subject and any header value built from user data have CR, LF and control characters removed, and are encoded by the mail library (RFC 2047 for Arabic), never concatenated into raw headers (`domains/messaging/email.md`).
- Every query on `EmailThreads` filters by `TenantId`; a reply token or message id that belongs to another tenant is treated as unknown.
- Some providers replace the `Message-ID` you set: Amazon SES's header-fields page (checked 2026-12) says it overrides any `Message-ID` you provide. Store the id the customer actually receives as the thread's latest id, not the one you generated. SES's API returns only the local part; the header is `<that-id@` + an SES domain `>` that depends on the region, so confirm the full form once from a received copy and build it the same way. SES leaves `References` alone, so our own ids there still help.

### Standard — adds

- `Reply-To: reply+<token>@inbound.<domain>` with the thread's random token (`domains/messaging/inbound-email.md` `ReplyTokens`), so a reply routes to the thread even when the client drops `In-Reply-To`.
- When the customer replies, the inbound handler stores their `Message-ID` as the thread's latest id and appends it to `References`; our next email answers their message, so it threads under it in their client.
- Stand-alone emails that share a template (password reset, OTP, "new sign-in") must not group: include something unique in the subject or body preview (time, reference), and optionally add `X-Entity-Ref-ID: <SendId>`, which Gmail is widely reported to use to keep such messages apart; Google does not document it, so rely on the unique subject part and check in a test Gmail account.
- The first email of a thread has no `In-Reply-To`; it becomes the root. If the root send fails permanently, the next successful one becomes the root.
- Outlook groups by subject and `Thread-Topic`/`Thread-Index` as well; keep the base subject identical and, at Advanced, set `Thread-Topic` to it.

### Advanced — adds

- Merged tickets: the surviving thread keeps its root; later emails carry both roots in `References` so both old conversations attach; the merged thread's token keeps routing to the survivor.
- Split threads (a new topic in an old thread) start a new `EmailThreads` row with a new subject and root.
- Several sending mailboxes per tenant (`sales@`, `support@`): the thread stores which one it uses and keeps it, or the conversation splits in the customer's client.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Five status emails on one ticket | One conversation in Gmail and Outlook: same base subject, each `In-Reply-To` the previous latest id, `References` from the root |
| Agent renames the ticket title | Emails keep the thread's original base subject; the new title appears in the body |
| Customer replies from their phone, then we answer | Our answer's `In-Reply-To` is the customer's `Message-ID`; it threads under their reply |
| Customer's client strips `In-Reply-To` | The reply still routes by the `reply+<token>` address; the thread's latest id updates from the inbound row |
| Ten password-reset emails to one user in a week | Ten separate conversations: unique subject part (and `X-Entity-Ref-ID`), no thread headers |
| SES rewrites our `Message-ID` | The id SES used, in its full `<…@…>` form, is stored after the send; later `In-Reply-To` points to the id the customer actually received |
| Thread with 400 messages | `References` holds the root and the last ten ids, folded; the header stays far under line limits |
| Ticket title `"Hi\r\nBcc: x@y.com"` | CR/LF stripped before it becomes a subject; no injected header |
| Reply token or message id from tenant A arrives at tenant B's inbound address | Unknown to tenant B: a new thread for the address it was sent to, never attached to A's ticket |
| Data at 100×: 2M threaded emails a month | One indexed read of `EmailThreads` by `(TenantId, EntityType, EntityId)` per send and one update of `LastMessageId`; no scan of past sends to rebuild `References` |
| Twice / parallel: two updates on one ticket are sent in the same second | Both reply to the same latest id (a small fork that clients still group); the last committed id becomes latest; no lock needed |

## Example — Standard, Bun + Hono + Drizzle

```ts
const HeaderUnsafe = /[\u0000-\u001F\u007F]/g

export const CleanSubject = (Value: string) => Value.replace(HeaderUnsafe, " ").replace(/\s+/g, " ").trim().slice(0, 150)

export async function ThreadFor(Tx: TTx, TenantId: string, EntityType: string, EntityId: string, Reference: string, Title: string) {
  const [Row] = await Tx.insert(EmailThreads).values({ TenantId, EntityType, EntityId, Subject: CleanSubject(`[#${Reference}] ${Title}`), Token: randomBytes(16).toString("hex") })
    .onConflictDoUpdate({ target: [EmailThreads.TenantId, EmailThreads.EntityType, EmailThreads.EntityId], set: { EntityId: sql`excluded."EntityId"` } })
    .returning()
  return Row
}

export function ThreadHeaders(Thread: TEmailThread, SendId: string, Domain: string) {
  const Own = `<${SendId}@mail.${Domain}>`
  const Chain = [Thread.RootMessageId, ...Thread.RecentMessageIds.slice(-10)].filter((X): X is string => Boolean(X))
  const References = [...new Set(Chain)].join(" ")
  return {
    Subject: Thread.Subject,
    Headers: {
      "Message-ID": Own,
      "Reply-To": `reply+${Thread.Token}@inbound.${Domain}`,
      ...(Thread.LatestMessageId ? { "In-Reply-To": Thread.LatestMessageId, References } : {}),
    },
  }
}

export async function RecordSent(TenantId: string, ThreadId: string, SentMessageId: string) {
  if (!/^<[^<>\s]+@[^<>\s]+>$/.test(SentMessageId)) throw new AppError("EMAIL_MESSAGE_ID_INVALID", 500)
  const Id = SentMessageId
  await Db.update(EmailThreads).set({
    LatestMessageId: Id,
    RootMessageId: sql`COALESCE(${EmailThreads.RootMessageId}, ${Id})`,
    RecentMessageIds: sql`(${EmailThreads.RecentMessageIds} || ARRAY[${Id}]::text[])[greatest(1, cardinality(${EmailThreads.RecentMessageIds}) - 8):]`,
  }).where(and(eq(EmailThreads.TenantId, TenantId), eq(EmailThreads.Id, ThreadId)))
}
```

The send job calls `ThreadHeaders` when rendering, passes the headers to the adapter, and calls `RecordSent` with the full `<local@domain>` `Message-ID` the recipient receives (the adapter builds it for providers that return only the local part); the inbound handler calls the same update with the customer's `Message-ID`. `RecentMessageIds` keeps the last ten ids (array slice, 1-based). `X-Entity-Ref-ID` is added only for stand-alone kinds. The array-trimming update was run on PostgreSQL 16 with 15 appends and kept the newest ten.

## Verify

- [ ] `[M]` Three updates on one ticket appear as one conversation in a real Gmail and Outlook inbox.
- [ ] `[M]` A ticket title with CR/LF produces a clean subject and no extra header.
- [ ] `[S]` A customer reply followed by our answer threads under the reply in the customer's Gmail.
- [ ] `[S]` Five password-reset emails show as five conversations in Gmail.
- [ ] `[S]` With the provider mock rewriting `Message-ID`, the next email's `In-Reply-To` uses the rewritten id.
- [ ] `[A]` After merging two tickets, a reply to either old conversation lands on the survivor.

## Pitfalls

- **New random `Message-ID` on each retry of the same send** → duplicates look like different messages → derive it from the send row.
- **Subject rebuilt from the current ticket title** → the conversation splits whenever someone edits the title → store the base subject on the thread.
- **Identical subjects for unrelated system emails** → Gmail stacks resets and codes into one conversation and users open the old one → unique subject part.
- **Trusting the `Message-ID` you generated** → providers that rewrite it break threading → store the provider's id.

## Related

`domains/messaging/inbound-email.md` · `domains/messaging/email.md` · `domains/messaging/templates-localisation.md` · `domains/support/helpdesk-tickets.md` · `backend/data/multi-tenancy.md`
