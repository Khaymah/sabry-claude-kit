# SSRF: every place the server fetches

- **Situation:** link previews, "import image from URL", webhook URLs a tenant types, HTML-to-PDF with user content, SSO setup where a tenant enters an OIDC issuer or metadata URL, RSS or calendar feeds, avatar from a URL, a pentest finding about SSRF or cloud metadata.
- **Skip when:** the server never fetches anything whose URL, host or HTML a user can influence. The `SafeFetch` mechanics (resolve DNS, block private ranges, pin the IP, re-check redirects, port allowlist) live in `security/injection.md`; this file covers the sinks and behaviours it does not.
- **Decision:** every outbound request whose URL, host or HTML a user can influence goes through the one `SafeFetch` (or an egress proxy enforcing the same rules), including indirect fetchers (HTML-to-PDF browsers, image tools, XML parsers, OIDC discovery); it is checked on every use, not only when the URL was saved, and the caller only ever learns "worked" or one generic failure code, never the target's body, status or error text. Codes are defaults when the project has none; the check on every fetch and the generic failure stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any feature that fetches a user-supplied URL or renders user HTML on the server |
| Standard | Production: webhook URLs, PDF rendering, previews in jobs, egress firewall, security events |
| Advanced | Fetching arbitrary customer URLs at volume, enterprise tenants, shared hosting with internal services |

## Rules

### Minimum — always, never cut

- Inventory the sinks once: `grep -rnE "fetch\(|axios|got\(|undici|page\.goto|setContent|convert |magick|soffice" src/`. Every hit that can see user input calls `SafeFetch` or is listed as reviewed.
- Validate on every fetch, never only on save: a webhook URL that resolved to a public IP last month can resolve to `10.0.0.5` today.
- The client sees one outcome: `422 FETCH_FAILED` (or a `null` preview), never the upstream status, headers, body, error text or how long it took. Blocked targets and dead targets look the same from outside.
- Send a fixed header set to the target; never forward the user's cookies, `Authorization`, internal headers or the request id of an admin call.
- HTML rendered to PDF or images by a headless browser: JavaScript off, every request intercepted and aborted unless it goes to our own asset origin, and the HTML built from escaped templates (`backend/files/pdf-generation.md`). Never `page.goto` a user URL.
- User-supplied HTML that reaches the renderer is sanitised first: no `iframe`, `object`, `embed`, `link`, `base`, `meta http-equiv`, `svg` `<use href>` (`security/xss-user-content.md`).
- ImageMagick, if present, has a `policy.xml` that disables the `URL`, `HTTPS`, `MSL`, `MVG`, `TEXT` and `EPHEMERAL` coders; images are decoded with `sharp` where possible (`security/file-upload-attacks.md`). XML input follows `security/xml-xxe.md`.
- Tenant-entered OIDC issuers, JWKS URLs and SAML metadata URLs are `https` and fetched through `SafeFetch`, including every URL the discovery document points to.

### Standard — adds

- Webhook URLs are checked when saved (`400 VALIDATION_FAILED`, `Details: [{ Field: "Url", Code: "url_forbidden" }]`) and again by `SafeFetch` on each delivery; a delivery blocked by the check counts as a failed delivery (`backend/reliability/webhooks-outgoing.md`).
- Previews and imports run in a job (`backend/reliability/background-jobs.md`), not in the request: 5 s timeout, body read as a stream and capped (512 KB for previews, 5 MB for imports), per-host concurrency 2.
- The VPS firewall drops the metadata address for the app's user: `iptables -A OUTPUT -m owner --uid-owner app -d 169.254.169.254 -j DROP` (and `ip6tables … -d fd00:ec2::254` where the cloud has an IPv6 metadata address). Services on the box (Redis, Postgres, `/metrics`, admin ports) listen on `127.0.0.1` or a private interface and still require auth.
- A blocked attempt writes `Fetch.TargetForbidden` with the tenant and hostname only (`security/security-events.md`); never the full URL with its query string.

### Advanced — adds

- Fetches run on a separate worker host or network namespace with no route to the database, Redis or the private network; or through an egress proxy (Smokescreen) that applies the same rules.
- Known partners use a host allowlist from `SystemSettings` instead of the blocklist.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Webhook saved with a public host whose DNS later points to `10.0.0.5` | `SafeFetch` re-resolves on each delivery and blocks it; the delivery is recorded as failed, the endpoint is disabled after the usual failure count |
| Preview of `https://intranet.local/`, a host that does not resolve, or a refused connection | `null` preview, identical to a dead public site (every error is caught); event `Fetch.TargetForbidden` only for the private-range case |
| `https://203.0.113.5:22/` (port scan through our server) | `400 VALIDATION_FAILED` on save, or `422 FETCH_FAILED` at fetch: the port is not 443, so no connection is opened |
| Customer name `<img src="http://169.254.169.254/latest/meta-data/">` on an invoice PDF | Escaped as text by the template; even if markup slipped through, the interceptor aborts the request and the PDF renders without it |
| Rich-text description containing `<iframe src="file:///etc/passwd">` sent to the PDF renderer | Stripped by the sanitiser; the renderer allows only the asset origin and runs as an unprivileged user |
| Target answers with a 2 GB body or drips one byte per second | The stream cap (512 KB preview, 5 MB import) or the 5 s timeout aborts it; `null` preview or `422 FETCH_FAILED`, the worker is free again |
| Upstream error page contains internal JSON or a stack trace | Never returned or stored for the user; only the generic code |
| Tenant A calls "send test delivery" with tenant B's webhook id | `404 WEBHOOK_NOT_FOUND`: the endpoint is loaded by `(TenantId, Id)` |
| SSO setup: issuer is public but its discovery `jwks_uri` is `http://127.0.0.1:8080/keys` | Each URL from the discovery document goes through `SafeFetch`; `http` and the loopback address are refused, setup fails with `400 VALIDATION_FAILED` |
| Data at 100×: 50,000 previews an hour | `LinkPreviews` keyed by `UrlHash` (primary key) cached 24 h; the message is saved without a preview and updated over SSE when the job finishes; requests never wait on a fetch |
| Twice / parallel: 200 users paste the same link at once | `RequestPreview` inserts or claims the row with `ON CONFLICT ("UrlHash") DO UPDATE … WHERE` older than 24 h: one caller gets the row back and enqueues one job, the other 199 enqueue nothing and read the row |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ReadCapped(Res: Response, MaxBytes: number) {
  const Reader = Res.body?.getReader()
  if (!Reader) return Buffer.alloc(0)
  const Chunks: Uint8Array[] = []
  let Size = 0
  for (;;) {
    const { done, value } = await Reader.read()
    if (done) break
    Size += value.byteLength
    if (Size > MaxBytes) {
      await Reader.cancel()
      throw new AppError("FETCH_FAILED", 422)
    }
    Chunks.push(value)
  }
  return Buffer.concat(Chunks)
}

export async function RequestPreview(TenantId: string, UrlText: string) {
  const UrlHash = Sha256(new URL(UrlText).href)
  await db.transaction(async (Tx) => {
    const [Claimed] = await Tx.insert(LinkPreviews).values({ UrlHash, Url: UrlText, Status: "Pending", FetchedAt: sql`now()` })
      .onConflictDoUpdate({ target: LinkPreviews.UrlHash, set: { Status: "Pending", FetchedAt: sql`now()` }, where: sql`${LinkPreviews.FetchedAt} < now() - interval '24 hours'` })
      .returning({ UrlHash: LinkPreviews.UrlHash })
    if (Claimed) await Enqueue(Tx, TenantId, "Preview.Fetch", { UrlHash })
  })
}

export async function FetchPreview(TenantId: string, UrlText: string) {
  try {
    const Res = await SafeFetch(UrlText)
    const Type = Res.headers.get("content-type") ?? ""
    if (!Res.ok || !Type.startsWith("text/html")) {
      await Res.body?.cancel()
      return null
    }
    return ParsePreview(new TextDecoder().decode(await ReadCapped(Res, 512_000)))
  } catch (Err) {
    if (Err instanceof AppError && Err.Code === "FETCH_TARGET_FORBIDDEN") LogJobSecurityEvent(TenantId, "Fetch.TargetForbidden", { Host: new URL(UrlText).hostname })
    return null
  }
}

const AssetOrigin = "https://assets.example.com/"

export async function RenderPdf(Html: string) {
  const Context = await Browser.newContext({ javaScriptEnabled: false })
  try {
    const Page = await Context.newPage()
    await Page.route("**/*", (Route) => (Route.request().url().startsWith(AssetOrigin) ? Route.continue() : Route.abort()))
    await Page.setContent(Html, { waitUntil: "load", timeout: 10_000 })
    return await Page.pdf({ format: "A4", printBackground: true })
  } finally {
    await Context.close()
  }
}
```

`SafeFetch` is the one from `security/injection.md`; its `AbortSignal.timeout` also aborts the body read. It throws `FETCH_*` errors for blocked targets, but DNS failures, refused connections and timeouts surface as other errors, so `FetchPreview` catches everything: a blocked target and a dead one must look the same. Request-time callers (import from URL) map every error to `422 FETCH_FAILED` the same way. `LogJobSecurityEvent` is the no-request variant of `LogSecurityEvent` (`security/security-events.md`). `ParsePreview` keeps only a capped title, description and image URL; the image is shown through our image proxy, which calls `SafeFetch` again. `AssetOrigin` ends with `/`, so `https://assets.example.com.evil.net` does not match.

Other stacks: Puppeteer uses `page.setRequestInterception(true)` with `request.abort()` / `request.continue()`; Python uses an egress proxy or `advocate`-style resolved-IP checks; Laravel's `Http` client needs the same resolve-then-check wrapper.

## Verify

- [ ] `[M]` The sink grep lists only `SafeFetch` callers or reviewed fixed URLs.
- [ ] `[M]` A preview of `https://127.0.0.1/` and of a dead public host return the same response.
- [ ] `[M]` A PDF built from HTML containing `<img src="http://169.254.169.254/">` makes no request to that address (renderer request log).
- [ ] `[S]` A webhook whose DNS is switched to a private IP after saving is blocked on the next delivery.
- [ ] `[S]` As the app user, `curl http://169.254.169.254/` times out.
- [ ] `[A]` The fetch worker cannot open a connection to the database port.

## Pitfalls

- **Checking the URL when the webhook is saved and trusting it forever** → DNS rebinding later → `SafeFetch` on every delivery.
- **Returning `Upstream said: <body>` to help debugging** → the attacker reads internal services → generic code, details in our logs only.
- **Puppeteer `page.goto(UserUrl)` for "save page as PDF"** → the browser reaches the metadata service → fetch through `SafeFetch`, render the fetched HTML with interception.

## Related

`security/injection.md` · `backend/reliability/outbound-calls.md` · `backend/reliability/webhooks-outgoing.md` · `backend/files/pdf-generation.md` · `security/xml-xxe.md` · `devops/vps-setup.md`
