# Copy and share links

- **Situation:** a "Copy link" button on an order, report or filtered list, "Share" on a phone (WhatsApp, Telegram), copy buttons next to an order number, IBAN or tracking code, a public link for a customer who has no account, "the copied link opens the wrong company", "the link includes my email and the session id", "copy does nothing on iPhone", "the pasted number has strange characters", a shared link that previews private data in WhatsApp.
- **Skip when:** the link itself is the product's sharing model with grants, folders and roles (`domains/content/file-sharing.md` owns the tokens and checks); URL-encoded filter state: `frontend/filters-url-state.md`; social previews of public pages: `frontend/seo-technical.md`.
- **Decision:** a copied or shared URL is built from the configured `SiteUrl`, the route path and an allow-list of query keys (filters yes; tokens, emails, phones, session or tracking ids never); an internal link grants nothing, so the recipient sees the record only through their own permissions; a link for someone outside the app is a server-issued random token with expiry and revoke, never a record id; the copy uses `navigator.clipboard` inside the click with a selectable-text fallback and a polite "Copied" announcement, and `navigator.share` on devices that have it. The allow-list, lifetimes and wording are defaults when the project has none; "a link is not a grant" and no secrets in URLs are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Copy link and copy value buttons inside the app |
| Standard | Mobile share sheet, links to filtered views, multi-tenant links, external share links |
| Advanced | Expiring links with passwords, link analytics, links sent from the server in SMS or email |

## Rules

### Minimum — always, never cut

- Never copy `window.location.href` blindly: rebuild the URL from `SiteUrl` + path + allow-listed params, so session ids, `Next` targets, OTP codes, `utm_*`, `fbclid` and any token in the current URL never travel in a shared link.
- An internal link (`/orders/123`) is only an address: opening it runs the normal session and permission checks; a recipient without access gets the no-access or `404` state (another tenant's record is `404`), after sign-in returns via `SafeNext` (`frontend/auth-ui.md`).
- A link for people without an account is created by the server: 32 random bytes in the URL, only the SHA-256 stored, scoped to one resource and one permission (view), with expiry and revoke (`domains/content/file-sharing.md`). Never a sequential id, a signed storage URL or an id plus a guessable code.
- Copy buttons copy the raw value: `INV-2026-0012`, `EG380019000500000000263180002`, `+201012345678`, without RLM marks, Arabic-Indic digits or currency text (`frontend/arabic-latin-numerals.md`).
- The copy result is announced in a `role="status"` region ("Link copied") and shown next to the button for about 4 seconds; failure shows the text in a read-only, pre-selected field to copy by hand (`frontend/toasts-feedback.md`).

### Standard — adds

- Call `navigator.clipboard.writeText` (or `write` with a `ClipboardItem`) synchronously inside the click handler: Safari refuses clipboard writes after an `await` on the network. When the link must be created on the server first, pass a `Promise<Blob>` to `ClipboardItem` so the write starts inside the gesture.
- Mobile: `navigator.share({ title, url })` when `navigator.canShare` is true, else copy; an `AbortError` (user closed the sheet) is silent, not an error.
- WhatsApp: `https://wa.me/?text=` with `encodeURIComponent(Text + " " + Url)`; the URL is the percent-encoded `href` (Arabic slugs encoded) so every app linkifies it.
- Multi-tenant apps put the tenant slug in the path (`/t/acme/orders/123`) or resolve the record's tenant on open; a member of both tenants is switched with confirmation, a non-member gets `404` (`frontend/tenant-switcher.md`).
- Private pages send `noindex` and generic Open Graph tags (app name only): link-preview bots fetch without cookies and must get the login page, never record data.
- URLs render inside `<bdi dir="ltr">` in Arabic text; long URLs truncate in the middle visually, never in the copied value.
- External links list "Who has a link" with created by, expiry and a Revoke button; creating one is audit-logged.

### Advanced — adds

- Optional password on external links, checked by the server with a per-link attempt limit; a wrong password and an unknown token answer the same way.
- Links sent in SMS or email are created per recipient so one revoke does not cut everyone, and opens are counted per link.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Current URL is `/orders?Status=Paid&Page=2&Next=%2Fadmin&utm_source=fb&Token=abc` | Copied link keeps `Status` and `Page` only: `https://app.example/orders?Status=Paid&Page=2` |
| Path passed to the builder is `//evil.example/x`, or `/orders?Token=abc#x` | `new URL` resolves the first to another origin and the builder refuses (`FOREIGN_ORIGIN`); a query or hash inside the path is dropped, only allow-listed `Params` are added |
| Colleague without permission opens the copied order link | No-access state or `404`; nothing of the order is rendered; never "you need access" with the customer name |
| Attacker changes the order id in a shared internal link to another tenant's id | `404`; same response as a missing order |
| Attacker guesses external tokens | Hash lookup finds nothing → `404`; per-IP rate limit on the link route; 32-byte tokens make guessing hopeless |
| External link opened after expiry or after revoke | Expired → `410 LINK_EXPIRED` page with "ask the sender for a new link"; revoked → `404` |
| iPhone Safari, link created on the server on click | `ClipboardItem` with a promise keeps the gesture; copy works; old browsers fall back to the selected field |
| Share sheet cancelled by the user | Nothing shown; no error toast |
| WhatsApp preview of an internal app link | Generic app title and icon; no customer name, amount or address |
| Data at 100×: a list of 500 rows each with a copy button | Buttons are plain elements with one delegated handler or memoised rows; no per-row clipboard permission query; external links are created only on click, not per row on render |
| Twice / parallel: "Create external link" double-clicked | The server returns the existing active link for the same resource, creator and permission (unique while not revoked); one row, one audit entry |

## Example — Standard, Next.js client helpers

```tsx
"use client"

export function ShareableUrl(SiteUrl: string, Path: string, Params: URLSearchParams, Allowed: readonly string[]) {
  const Url = new URL(Path, SiteUrl)
  if (Url.origin !== new URL(SiteUrl).origin) throw new Error("FOREIGN_ORIGIN")
  Url.search = ""
  Url.hash = ""
  for (const Key of Allowed) for (const Value of Params.getAll(Key).slice(0, 20)) Url.searchParams.append(Key, Value.slice(0, 200))
  return Url.href
}

async function WriteText(Text: string | Promise<string>) {
  if (navigator.clipboard && typeof ClipboardItem !== "undefined" && typeof Text !== "string") {
    await navigator.clipboard.write([new ClipboardItem({ "text/plain": Text.then((T) => new Blob([T], { type: "text/plain" })) })])
    return
  }
  await navigator.clipboard.writeText(await Text)
}

export function CopyButton({ Value, Label, Copied, Failed }: { Value: string | (() => Promise<string>); Label: string; Copied: string; Failed: string }) {
  const [Status, SetStatus] = useState("")
  const [Fallback, SetFallback] = useState<string | null>(null)
  const Timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const OnClick = async () => {
    const Pending = typeof Value === "string" ? Value : Value()
    try {
      await WriteText(Pending)
      SetStatus(Copied)
    } catch {
      SetFallback(await Promise.resolve(Pending).catch(() => null))
      SetStatus(Failed)
    }
    clearTimeout(Timer.current)
    Timer.current = setTimeout(() => SetStatus(""), 4_000)
  }
  return (
    <>
      <button type="button" onClick={OnClick}>{Label}</button>
      <span role="status" className="sr-only">{Status}</span>
      {Fallback && <input readOnly dir="ltr" value={Fallback} onFocus={(E) => E.currentTarget.select()} autoFocus aria-label={Label} />}
    </>
  )
}

export async function ShareOrCopy(Data: { title: string; url: string }, Copy: () => Promise<void>) {
  if (navigator.share && navigator.canShare?.(Data)) {
    try {
      await navigator.share(Data)
      return "Shared"
    } catch (E) {
      if (E instanceof DOMException && E.name === "AbortError") return "Cancelled"
    }
  }
  await Copy()
  return "Copied"
}
```

The external-link button passes `Value={() => CreateShareLink(OrderId).then((L) => L.Url)}`; `CreateShareLink` posts to the API, which checks the tenant and permission on the order and returns the existing active link or a new one. Typechecked with React 19 and TypeScript 5.9 (DOM lib types accept a `Promise<Blob>` in `ClipboardItem`); Node 22 confirmed `new URL("//evil.com/x", SiteUrl)` resolves to the foreign host and that Arabic slugs come out percent-encoded in `href`. Other stacks: Vue and Svelte use the same three functions; React Native uses `Share.share` and `expo-clipboard`.

## Verify

- [ ] `[M]` Copy a link from a URL holding `Next`, `utm_*` and a token: the pasted link holds only allow-listed keys.
- [ ] `[M]` Open a copied link as a user of another tenant: `404`, no data in the HTML.
- [ ] `[M]` Screen reader announces "Link copied"; the copied IBAN pastes as plain ASCII.
- [ ] `[S]` iPhone Safari: copying an external link created on click works.
- [ ] `[S]` WhatsApp preview of an internal link shows only the app name.
- [ ] `[A]` Revoke an external link: the next open is `404` and the audit log has the revoke.

## Pitfalls

- **`navigator.clipboard.writeText(location.href)`** → leaks tokens and tracking ids → rebuild from allow-listed params.
- **Record id as the public link** → anyone can walk ids → server-issued random token.
- **`await fetch(...)` then `writeText`** → silently fails on Safari → `ClipboardItem` with a promise.
- **Copying the formatted value** → invisible marks and Arabic digits break pasting into banks and Excel → raw value.

## Related

`domains/content/file-sharing.md` · `frontend/filters-url-state.md` · `frontend/tenant-switcher.md` · `frontend/auth-ui.md` · `frontend/toasts-feedback.md` · `frontend/arabic-latin-numerals.md` · `security/open-redirect.md`
