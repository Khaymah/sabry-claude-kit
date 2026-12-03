# Inbound email parsing

- **Situation:** customers reply to our emails and the reply must land on the right ticket, order or conversation; "email us at support@" creates a ticket; invoices or orders arrive by email with attachments; "الرد على الايميل ما وصلش للتذكرة", reply loops with auto-responders.
- **Skip when:** outgoing email only (`domains/messaging/email.md`), or a hosted helpdesk (Zendesk, Freshdesk) owns the mailbox.
- **Decision:** receive mail through the provider's inbound webhook (SES, Postmark, Mailgun, SendGrid Inbound Parse), never by polling IMAP; the endpoint verifies the provider signature, stores the raw MIME in object storage, inserts one row and enqueues a parse job, then answers `200`; the job routes a message by a random reply token in the address (`reply+<Token>@in.example.com`) first, then `In-Reply-To`/`References`, never by subject or `From` alone, and dedupes on `(TenantId, MessageIdHeader)`. Names, limits and codes are defaults when the project has none; the owner's provider and existing code win. Signature check, tenant routing from our own token table, size limits and HTML sanitising stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Replies to one kind of thread, text only |
| Standard | Several tenants, attachments, auto-reply detection, quote stripping, HTML bodies |
| Advanced | Per-tenant custom inbound domains, email commands, spam scoring, high volume bursts |

## Rules

### Minimum — always, never cut

- The webhook checks the provider's signature or basic-auth secret on the raw bytes before anything else, with a constant-time compare and the provider's timestamp window (`security/incoming-webhook-verification.md`); failure → `401`, nothing stored.
- `From` is a claim, not an identity: an email never performs a privileged action (close, refund, approve) unless the reply token matches and the sender is that thread's participant.
- The tenant and thread come only from our `ReplyTokens` row (random 128-bit token, stored with `TenantId` and `ThreadId`) or our own `Message-ID` in `In-Reply-To`; a token that matches nothing creates a new thread only for the address it was sent to, never attaches elsewhere.
- Size caps at the edge: request ≤ 30 MB (Nginx `client_max_body_size` and Hono `bodyLimit`, checked before the body is read) → else `413`; at most 20 attachments of ≤ 10 MB each, each through `backend/files/uploads.md` byte-level type checks and malware scanning before an agent can download it; blocked types (`.exe`, `.js`, `.scr`, macro Office files) are dropped and noted on the message.
- Content is untrusted: HTML bodies go through the one sanitiser of `security/xss-user-content.md` before storage or display; remote images are not loaded by default; the server never fetches, previews or follows a link from an email (no auto-confirm, no unfurl), and links render with `rel="noopener noreferrer nofollow"`.

### Standard — adds

- Webhook stays under 100 ms: raw to storage, one insert, one job (`backend/reliability/background-jobs.md`); parsing, routing and attachment work happen in the job.
- Dedupe on `(TenantId, MessageIdHeader)`; a mail without `Message-ID` uses `sha256` of the raw MIME.
- Auto-replies are detected by `Auto-Submitted` not `no`, `X-Autoreply`, `Precedence: bulk|auto_reply|list` or an empty `Return-Path`: stored, never reopen a thread, never answered.
- Every outgoing mail carries our `Message-ID` and an `X-Loop` header; inbound mail carrying our `X-Loop` is dropped, so we never answer ourselves.
- Charsets are decoded to UTF-8 (`windows-1256`, `iso-8859-6`, RFC 2047 subjects); the raw MIME stays the source for re-parsing.
- The visible reply is the text above the quote marker, including Arabic Gmail and Outlook markers ("في … كتب:", "من:"); the full body is kept behind "show quoted text".

### Advanced — adds

- Tenant custom domains verify MX and SPF/DKIM before routing; DKIM/DMARC failure marks the message `Unverified`.
- Email commands (`#close`) run only for verified senders with permission, through the same service call as the UI.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Provider retries the same email three times | One stored message: unique `(TenantId, MessageIdHeader)` → later inserts do nothing; webhook answers `200` each time |
| Reply token of a tenant-A thread sent to tenant B's support address | Token lookup is scoped to the recipient's tenant: no match, a new tenant-B thread; nothing reaches tenant A |
| Forged `From: manager@client.com` with `#close` and no valid token | Stored as a new unverified message; no command runs; thread status unchanged |
| Out-of-office reply to our notification | Stored with `IsAutoReply = true`; thread not reopened, no acknowledgement sent, no loop |
| Our own notification bounces back into the inbound address | `X-Loop` or our `Message-ID` domain detected → dropped and logged once |
| Webhook with a bad signature | `401`; no row, no storage write, nothing logged except the provider id and reason |
| 32 MB message, or 45 attachments, or one 15 MB attachment | `413 PAYLOAD_TOO_LARGE` from the webhook before the body is read; under the cap but over 20 attachments or over 10 MB each → those dropped and listed on the message |
| Arabic subject `=?windows-1256?B?…?=` and body in `windows-1256` | Decoded to UTF-8; no mojibake; search finds the Arabic words (`domains/egypt/arabic-text-search.md`) |
| HTML body with `<script>` and a 1×1 tracking pixel | Script removed by the sanitiser, pixel not fetched; display shows text and safe tags only |
| Customer replies from a different address than the thread's | Attached to the thread by token but flagged "different sender"; no privileged action |
| Data at 100×: 50k emails/day with a burst of 200/s | Webhook does storage put + insert + enqueue only; parse workers at concurrency 10 drain the queue; lookups hit unique `(TenantId, MessageIdHeader)` and `ReplyTokens(Token)` |
| Twice / parallel: two parse jobs for the same raw email | Both may parse; the insert into `ThreadMessages` with `onConflictDoNothing` on `(TenantId, MessageIdHeader)` lets one win; attachments are linked to that row only |

## Example — Standard, Bun + Hono + Drizzle

```ts
const TooLarge = (C: Context) => C.json({ Code: "PAYLOAD_TOO_LARGE" }, 413)

App.post("/webhooks/inbound-email", bodyLimit({ maxSize: 30 * 1024 * 1024, onError: TooLarge }), async (C) => {
  const Raw = new Uint8Array(await C.req.arrayBuffer())
  if (!VerifyInboundSignature(Raw, C.req.header())) return C.json({ Code: "INVALID_SIGNATURE" }, 401)
  const Id = crypto.randomUUID()
  const StorageKey = `inbound/${new Date().toISOString().slice(0, 10)}/${Id}.eml`
  await Storage.put(StorageKey, Raw)
  await Db.insert(InboundEmails).values({ Id, StorageKey, Status: "Received" })
  await Boss.send("inbound-email.parse", { InboundEmailId: Id })
  return C.body(null, 200)
})

export async function ParseInbound(InboundEmailId: string) {
  const [Row] = await Db.select({ StorageKey: InboundEmails.StorageKey }).from(InboundEmails).where(eq(InboundEmails.Id, InboundEmailId))
  if (!Row) return
  const Raw = await Storage.getBytes(Row.StorageKey)
  const Mail = await PostalMime.parse(Raw)
  if (Mail.headers.some((H) => H.key === "x-loop" && H.value === LOOP_MARK)) return MarkInbound(InboundEmailId, "Dropped")
  const Route = await ResolveRoute(Mail.to ?? [], Mail.inReplyTo, Mail.references)
  const MessageIdHeader = Mail.messageId ?? await Sha256Hex(Raw)
  const [Saved] = await Db.insert(ThreadMessages).values({
    TenantId: Route.TenantId, ThreadId: Route.ThreadId, MessageIdHeader, Direction: "Inbound",
    FromAddress: Mail.from?.address ?? "", Body: StripQuoted(Mail.text ?? HtmlToText(Mail.html ?? "")),
    Html: SanitizeHtml(Mail.html ?? ""), IsAutoReply: IsAutoReply(Mail.headers), Verified: Route.SenderIsParticipant,
  }).onConflictDoNothing({ target: [ThreadMessages.TenantId, ThreadMessages.MessageIdHeader] }).returning({ Id: ThreadMessages.Id })
  if (Saved) await SaveAttachments(Route.TenantId, Saved.Id, Mail.attachments.slice(0, 20).filter((A) => A.content.byteLength <= 10 * 1024 * 1024))
  await MarkInbound(InboundEmailId, "Processed", Route.TenantId)
}
```

`bodyLimit` comes from `hono/body-limit`. `SaveAttachments` sends each file through the upload pipeline (type by bytes, scan job, `Pending` until clean). `InboundEmails` is a platform intake table: the tenant is unknown until routing, so its `TenantId` is set by `MarkInbound` and every later row is tenant-scoped. `ResolveRoute` looks up `ReplyTokens` by token and recipient domain, then our `Message-ID`s, and creates a new thread when neither matches; it never reads the subject.

Other stacks: `mailparser` (Node) or Python `email` parse the same MIME; SES writes raw mail to S3 and sends SNS, which maps to the same storage-then-job flow.

## Verify

- [ ] `[M]` A webhook call with a wrong signature returns `401` and creates no row.
- [ ] `[M]` A reply token from tenant A sent to tenant B's address never attaches to tenant A's thread.
- [ ] `[S]` Posting the same raw email twice yields one `ThreadMessages` row.
- [ ] `[S]` An `Auto-Submitted: auto-replied` message does not reopen a solved thread and triggers no outgoing mail.
- [ ] `[A]` A DKIM-failing email with `#close` from a staff address leaves the thread open.

## Pitfalls

- **Routing by subject `[#1234]` or by `From`** → anyone can inject into any ticket by guessing numbers → random reply token.
- **Parsing inside the webhook** → provider timeouts and duplicate deliveries → store raw, parse in a job.
- **Answering every inbound mail with an auto-ack** → infinite loop with another auto-responder → auto-reply detection and `X-Loop`.
- **Rendering inbound HTML as is** → stored XSS in the agent console → sanitise on save.

## Related

`domains/messaging/email.md` · `domains/support/helpdesk-tickets.md` · `security/incoming-webhook-verification.md` · `backend/files/uploads.md` · `backend/reliability/background-jobs.md` · `backend/reliability/idempotency.md`
