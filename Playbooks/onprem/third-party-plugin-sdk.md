# Third-party plugin SDK

- **Situation:** "let the client's developers write their own plugins", "partners want to build on our product", "can they upload code".
- **Skip when:** only our own modules exist (`onprem/module-system.md`); one client needs custom behaviour from us (`onprem/client-customizations.md`); an API plus webhooks already covers the integration.
- **Decision:** third-party code is Advanced only and starts with an ADR (`architecture-decision` skill). It runs out of process, never inside our API process or with database credentials: either a separate service using our public API and webhooks, or a sandboxed worker we run with no DB access. Plugins ship as signed packages, declare permission scopes in a manifest that an admin approves, and use a versioned typed SDK client. Untrusted code is never loaded with `import()`. A marketplace is out of scope. Limits are defaults when the project has none.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Do not build it: public API keys and outgoing webhooks cover integrations |
| Standard | Same as Minimum, plus a documented, versioned public API and a typed client package |
| Advanced | A client or partner has a signed need to run their own plugin code; ADR approved and a support price set |

## Rules

### Minimum — always, never cut

- No `import()`, `require`, `eval`, `new Function`, `vm` or `Worker` of code we did not build, in the API process.
- Integrations use scoped API keys (`backend/auth/api-keys.md`) and outgoing webhooks (`backend/reliability/webhooks-outgoing.md`); nothing else is exposed to outsiders.
- Plugin code never receives the database URL, `SystemSettings` secrets, the license file or the signing keys.

### Standard — adds

- The public API is versioned (`/api/v1`) with an OpenAPI file; a published SDK package `@product/sdk` wraps it with generated types, so plugins are typed against the contract and break at compile time, not at the client.
- An API version is supported for at least 12 months after its successor ships; removals follow the deprecate-then-major rule of `onprem/module-compatibility.md`.
- Webhooks are signed (HMAC) and retried; plugins verify the signature with the SDK helper.

### Advanced — adds

- A plugin is a package `<name>-<version>.plugin.tar.gz` with `plugin.json` (`Name`, `Version`, `Requires` SDK range, `Scopes`, `Entry`, `Sha256`) and `plugin.json.sig`; the app verifies the signature with a configured publisher public key before storing it. Unsigned or unknown-publisher packages are refused: `400 PLUGIN_SIGNATURE_INVALID`.
- Scopes are fine-grained (`orders.read`, `invoices.write`), declared in the manifest and shown to the admin to approve at install; the plugin's token carries exactly the approved scopes; adding a scope in an update needs a new approval.
- Execution is out of process: either the plugin runs as its own service (the client hosts it) calling our API with its token, or a sandbox worker we run as a separate systemd unit under a dedicated user, no IP network at all (loopback included, since Postgres listens there); it reaches our API only through a dedicated unix socket `/run/<product>/plugin-api.sock` that serves `/api/v1/…` with the plugin token, no DB role, CPU and memory caps (`MemoryMax=256M`, `CPUQuota=50%`), and a 10 s wall-clock limit per call.
- Plugins receive events by webhook or a queue pull API; their failure never undoes the core action (`architecture/events-side-effects.md`).
- Per-plugin rate limits (default 600 requests/min), an audit log of every call by token, and a kill switch that revokes the token and stops the unit.
- Plugin data lives in a key-value store behind our API (`PluginData (PluginId, Key, Value)`), never in our schemas.
- Support terms state that we do not support plugin code, only the SDK and API.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Plugin package altered after signing | Sha256 or signature mismatch: `400 PLUGIN_SIGNATURE_INVALID`, not stored |
| Plugin update asks for a new scope | Disabled until the admin approves the added scope |
| Plugin loops and burns CPU | Systemd caps and the wall-clock limit stop it; the admin console shows `Throttled`, core unaffected |
| Plugin tries to read another tenant's or module's data | Token scopes and tenant filter apply as for any API client: `403 SCOPE_DENIED` |
| Air-gapped client installs a plugin | Package verified offline against the configured publisher key; no marketplace fetch |
| Plugin built for SDK 1.x, product ships API v2 | v1 stays served for the support window; the admin console warns 90 days before removal |
| Data at 100×: 200 plugins each polling every 5 s | Pull API is paginated with a cursor and long-poll; per-token rate limits keep it flat; webhooks preferred |
| Twice / parallel: the same event delivered to a plugin twice | Events carry `EventId`; the SDK helper dedupes, and plugin handlers must be idempotent |

## Example — Advanced, Bun + Hono + Drizzle

```ts
export const PluginManifest = z.object({
  Name: z.string().regex(/^[a-z][a-z0-9-]{2,40}$/),
  Version: z.string(),
  Requires: z.string(),
  Scopes: z.array(z.enum(["orders.read", "orders.write", "invoices.read", "invoices.write"])).min(1),
  Entry: z.string().optional(),
  Sha256: z.string().length(64),
})

export const InstallPlugin = async (Package: Uint8Array, Signature: Uint8Array, ActorId: string) => {
  const Valid = await VerifyEd25519(PublisherPublicKey, Package, Signature)
  if (!Valid) throw new AppError("PLUGIN_SIGNATURE_INVALID", 400, "Signature does not match")
  const Manifest = PluginManifest.parse(await ReadManifest(Package))
  const [Row] = await Db.insert(Plugins).values({ Name: Manifest.Name, Version: Manifest.Version, Scopes: Manifest.Scopes, Status: "PendingApproval" })
    .onConflictDoNothing().returning()
  if (!Row) throw new AppError("PLUGIN_ALREADY_INSTALLED", 409, { Name: Manifest.Name })
  await WriteAudit(Db, ActorId, "Plugin.Installed", { Name: Manifest.Name, Scopes: Manifest.Scopes })
  return Row
}
```

```ini
[Service]
User=plugin-sandbox
MemoryMax=256M
CPUQuota=50%
NoNewPrivileges=true
ProtectSystem=strict
PrivateTmp=true
IPAddressDeny=any
RestrictAddressFamilies=AF_UNIX
InaccessiblePaths=/etc/<product> /var/lib/<product>
BindReadOnlyPaths=/run/<product>/plugin-api.sock
```

Other stacks: any language works for out-of-process plugins because the contract is HTTP plus the signed webhook; only the SDK package differs.

## Verify

- [ ] `[M]` `grep -rn "import(" src/` shows no dynamic import of a path outside the build.
- [ ] `[S]` The SDK's types fail to compile after a breaking API change.
- [ ] `[A]` A plugin with a flipped byte is refused with `PLUGIN_SIGNATURE_INVALID`.
- [ ] `[A]` From the sandbox unit, connecting to Postgres on `127.0.0.1:5432` fails, any TCP connect fails, and `GET /api/v1/…` through the unix socket works with the plugin token.
- [ ] `[A]` Approving fewer scopes than requested makes calls beyond them return `403 SCOPE_DENIED`.

## Pitfalls

- **Loading plugin JS in the API process "with try/catch"** → one plugin reads secrets or hangs the server → separate process, no credentials.
- **Scopes implied by install** → admin approves unknown power → show and approve scopes explicitly.
- **Supporting plugin bugs for free** → unbounded support cost → exclude plugin code in the contract.
- **Building a marketplace** → review, billing and abuse work for no client need → direct signed packages only.
- **No ADR** → the sandbox decision is lost when the first incident happens → record it first.

## Related

`architecture/extension-points-plugins.md` · `onprem/client-customizations.md` · `onprem/module-system.md` · `onprem/module-compatibility.md` · `onprem/update-delivery-signing.md` · `backend/auth/api-keys.md` · `backend/auth/oauth.md` · `security/ssrf.md`
