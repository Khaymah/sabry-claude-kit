# Rich text, markdown and user HTML

- **Situation:** a rich-text editor (TipTap, Quill, Lexical, CKEditor) for descriptions, comments, emails or announcements; markdown fields; showing user HTML in React; user content inside PDFs or emails; links and images in user text; display names with right-to-left override characters; "a customer's product description ran a script".
- **Skip when:** user text is only ever rendered as plain text through the framework's default escaping. The base XSS rules (no `dangerouslySetInnerHTML` without sanitising, scheme allowlist, JSON in pages): `security/injection.md`; CSP as the second layer: `security/headers-cors-csrf.md`.
- **Decision:** rich content is stored as the editor's source (JSON or markdown) plus server-rendered HTML that passed one server-side sanitiser with a tag, attribute and URL-scheme allowlist, tagged with the sanitiser version; clients render only that stored HTML, and every other place (emails, PDFs, notifications, search snippets) uses plain text or the same sanitised HTML, never the raw source. The project's existing convention wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any user-formatted content: server-side sanitiser, scheme allowlist, plain text elsewhere |
| Standard | Rich text in several places: stored sanitised HTML with version, re-sanitise on upgrade, link and image policy |
| Advanced | Content shown to many tenants or the public (marketplace listings, forums): image proxy, Trusted Types, moderation hooks |

## Rules

### Minimum — always, never cut

- Sanitise on the server, after rendering markdown or editor JSON to HTML, with `sanitize-html` (or DOMPurify on a server DOM): the final HTML is what is sanitised, never the source.
- Tag allowlist per field (default: `p br strong em u s a ul ol li blockquote code pre h2 h3`); no `script style iframe object embed form input svg math`, no `on*` attributes, no `style` attribute, no `class` unless from a fixed list.
- Links: schemes `http`, `https`, `mailto` only, protocol-relative URLs rejected, `rel="noopener noreferrer nofollow ugc"` and `target="_blank"` added by the sanitiser.
- Markdown renderers run with raw HTML off (`html: false`); the result is still sanitised.
- Length bounds at the edge: source max 50,000 characters (per field default), nesting depth checked by the sanitiser's parser; over → `400 VALIDATION_FAILED`.
- React: user URLs in `href`/`src` go through `SafeHref` (scheme allowlist) even outside rich text; `dangerouslySetInnerHTML` only with the stored sanitised column.
- Emails, SMS, push and PDF templates receive plain text (or the stored sanitised HTML where the template allows HTML), escaped by the template engine (`backend/files/pdf-generation.md`).
- Display names, file names and titles strip bidi override and isolate controls (`U+202A–202E`, `U+2066–2069`) on write; `U+200F` (RLM) is allowed in Arabic body text.

### Standard — adds

- Store `BodySource`, `BodyHtml`, `SanitizerVersion`; render reads `BodyHtml` only. When the sanitiser config changes, bump the version: rows with an older version are re-sanitised on read and by a background backfill.
- Remote images: either disallowed (default), restricted to our storage domain, or proxied through our image proxy so readers' IPs are not leaked.
- Mentions and internal links are resolved on the server against the author's tenant; unresolved ones render as plain text.
- Previews render the same server-side pipeline; there is no client-only sanitising path.

### Advanced — adds

- Trusted Types and a nonce-based CSP so a missed sink fails closed (`security/headers-cors-csrf.md`).
- Content shown publicly passes a moderation hook (links to known-bad domains, spam) before publishing.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Pasted `<img src=x onerror=alert(1)>` | `img` is not in the default allowlist: the tag and its handler are removed; stored HTML has no handler |
| Markdown `[click](javascript:alert(1))`, `[x](JaVaScRiPt:…)`, `[x](java&#x09;script:…)` | Sanitiser parses and decodes before checking the scheme; the `href` is dropped, the text stays |
| `<a href="//evil.com">` | Protocol-relative rejected; link text kept without `href` |
| `<svg><animate onbegin=…>` or `<math><mtext><table><mglyph><style>…` (mXSS) | Tags not in the allowlist are removed by a parser-based sanitiser on the final HTML; clients never re-parse through another markdown step |
| Display name `"‮gnp.exe"` (right-to-left override) | Override characters stripped on write; shown as typed characters in logical order |
| 300 KB comment with 20,000 nested `<div>`s | `400` at the edge (length); never reaches the parser |
| Old rows saved before the sanitiser existed or with version 1 | Read path sees `SanitizerVersion < current` → re-sanitises before returning; backfill job updates rows in keyset batches |
| Cross-tenant: `@mention` of a user id from another tenant, or a preview request for another tenant's draft | Mention resolved against the author's tenant → plain text; preview → `404` |
| User content in a PDF invoice note: `<img src="http://169.254.169.254/">` | Escaped as text by the template engine; network blocked in the renderer anyway |
| Data at 100×: a page listing 100 comments | Serves stored `BodyHtml`; no per-request sanitising or markdown rendering; one query with the columns needed |
| Twice / parallel: two editors save the same description | Optimistic `Version` check → second gets `409 EDIT_CONFLICT` (`backend/data/concurrency.md`); each save sanitises its own HTML |

## Example — Standard, Bun + Hono + Drizzle + React

```ts
import sanitizeHtml from "sanitize-html"
import MarkdownIt from "markdown-it"

export const SANITIZER_VERSION = 3
const Markdown = new MarkdownIt({ html: false, linkify: true })

const Policy: sanitizeHtml.IOptions = {
  allowedTags: ["p", "br", "strong", "em", "u", "s", "a", "ul", "ol", "li", "blockquote", "code", "pre", "h2", "h3"],
  allowedAttributes: { a: ["href", "rel", "target"] },
  allowedSchemes: ["http", "https", "mailto"],
  allowProtocolRelative: false,
  transformTags: { a: sanitizeHtml.simpleTransform("a", { rel: "noopener noreferrer nofollow ugc", target: "_blank" }) },
}

export const RenderUserMarkdown = (Source: string) => sanitizeHtml(Markdown.render(Source), Policy)

const Bidi = /[\u202a-\u202e\u2066-\u2069]/g
export const CleanDisplayName = (Value: string) => Value.replace(Bidi, "").trim().slice(0, 80)

const SaveComment = z.object({ Body: z.string().trim().min(1).max(50_000) })

CommentRoutes.post("/tickets/:TicketId/comments", zValidator("json", SaveComment), async (C) => {
  const User = C.get("User")
  const TicketId = z.uuid().parse(C.req.param("TicketId"))
  const { Body } = C.req.valid("json")
  const [Ticket] = await db.select({ Id: Tickets.Id }).from(Tickets)
    .where(and(eq(Tickets.Id, TicketId), eq(Tickets.TenantId, User.TenantId), eq(Tickets.IsDeleted, false)))
  if (!Ticket) throw new AppError("NOT_FOUND", 404)
  const [Row] = await db.insert(Comments).values({
    Id: uuidv7(), TenantId: User.TenantId, TicketId, AuthorId: User.Id,
    BodySource: Body, BodyHtml: RenderUserMarkdown(Body), SanitizerVersion: SANITIZER_VERSION,
  }).returning({ Id: Comments.Id, BodyHtml: Comments.BodyHtml })
  return C.json(Row, 201)
})
```

```tsx
export const SafeHref = (Url: string) => (/^(https?:|mailto:)/i.test(Url.trim()) ? Url : undefined)

export function CommentBody({ Html }: { Html: string }) {
  return <div className="prose" dir="auto" dangerouslySetInnerHTML={{ __html: Html }} />
}
```

`CommentBody` receives only `BodyHtml` from the API; that stored column is the sanitised value `security/injection.md` requires before `dangerouslySetInnerHTML`, so the client does not sanitise again. For a TipTap editor, store its JSON as `BodySource` and render with `generateHTML` on the server, then the same `sanitizeHtml(…, Policy)`. `rel` and `target` are in `allowedAttributes` because `sanitize-html` filters attributes after `transformTags`; the transform overwrites any value the user sent. `dir="auto"` lets Arabic and English comments align by their own first strong character.

Other stacks: DOMPurify needs a DOM on the server (`isomorphic-dompurify`/`jsdom`), slower than `sanitize-html` for bulk backfills; Rails `sanitize` with an explicit tag list; Laravel `mews/purifier` (HTML Purifier).

## Verify

- [ ] `[M]` Each payload in the edge table, saved and viewed, runs no script (manual check plus an automated test on `RenderUserMarkdown`).
- [ ] `[M]` `grep -rn "dangerouslySetInnerHTML" src/` shows only uses fed by a `*Html` column from the API.
- [ ] `[M]` A link in a comment has `rel="noopener noreferrer nofollow ugc"`.
- [ ] `[S]` Bumping `SANITIZER_VERSION` re-sanitises an old row on read and the backfill job reaches zero old rows.
- [ ] `[S]` A remote image in markdown is removed or proxied per the owner's choice.
- [ ] `[A]` With Trusted Types enforced, assigning a plain string to `innerHTML` throws in the browser.

## Pitfalls

- **Sanitising the markdown source** → the renderer creates HTML after the check → sanitise the final HTML.
- **Client-only sanitising** → API clients and emails get raw content → server pipeline, stored result.
- **Allowing `style` or `class` freely** → CSS overlays fake login forms → no `style`, fixed classes.
- **Raw rich text in email templates** → the email client runs a different parser → plain text or the stored sanitised HTML.

## Related

`security/injection.md` · `security/headers-cors-csrf.md` · `backend/files/pdf-generation.md` · `backend/workflows/comments-mentions.md` · `frontend/rtl-i18n.md`
