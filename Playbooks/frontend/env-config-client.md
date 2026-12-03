# Browser config and environment values

- **Situation:** the browser needs a value that differs per environment: API base URL, maps browser key, Sentry DSN, support WhatsApp number, build id; "`process.env.X` is undefined in the browser", "we changed `.env` on the server and the site still uses the old URL", "staging build went to production and calls the staging API", "a secret showed up in the JS bundle", one build promoted from staging to production.
- **Skip when:** the value is a secret (it never reaches the browser: `security/secrets.md`); it is an operational or per-tenant setting (`SystemSettings` / `TenantSettings`, `architecture/configuration-strategy.md`); it is a rollout switch (`frontend/feature-flags-client.md`). Server-side env validation and folder layout: `frontend/nextjs-app-router-structure.md`.
- **Decision:** the browser gets environment values from one typed `PublicConfig` object that a dynamic server layout builds at request time from server env vars (allow-listed keys, Zod-validated) and passes to a client provider, so one build runs unchanged in staging and production; `NEXT_PUBLIC_*` is kept for values identical in every environment or for static pages that are built per environment. Key names and the provider are defaults when the project has none; "no secret in the browser" and validation of every public value are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One environment, built on the server it runs on |
| Standard | Staging and production, one build promoted between them, VPS with systemd |
| Advanced | Several deployments of one build (white-label domains, regions), config changes without restart |

## Rules

### Minimum — always, never cut

- Nothing secret is public: provider secret keys, database URLs, signing secrets, SMS or gateway credentials never carry `NEXT_PUBLIC_`, never sit in `next.config` `env` (every key there is inlined into any client code that reads it, prefix or not), and never pass through `PublicConfig`.
- `NEXT_PUBLIC_X` is replaced as literal text at build time: read it only as `process.env.NEXT_PUBLIC_X`. `process.env[Name]`, destructuring `const { NEXT_PUBLIC_X } = process.env` or passing `process.env` around yields `undefined` in the browser.
- Changing a `NEXT_PUBLIC_*` value needs a rebuild; editing the server's env file and restarting changes nothing for client code already built.
- Every public value is validated once on the server (URL is `https`, key matches its charset, phone is E.164) and the app fails at boot or first request with the variable name, never the value.
- Browser keys that are public by design (maps, reCAPTCHA or Turnstile site key, Sentry DSN) are restricted at the provider: HTTP referrer or domain allow-list, API allow-list, quota. A public key without restrictions is a bill waiting to happen.

### Standard — adds

- One `PublicConfigSchema` lists every value the browser may see; the server builds it from env in a `server-only` module and caches it per process.
- The `(app)` layout (already dynamic because it reads the session) renders `<PublicConfigProvider Value={GetPublicConfig()}>`; components read `usePublicConfig()`. No component reads `process.env` directly.
- A layout that would otherwise be prerendered calls `await connection()` before reading env, or the value is frozen at build. Static marketing pages do not call it: they use `NEXT_PUBLIC_*` and are built per environment, or take no environment value at all.
- The build is environment-neutral: no `APP_ENV`, API URL or DSN is baked into client code of the app, so the artefact tested on staging is byte-for-byte the one deployed.
- `BuildId` is part of `PublicConfig` and equals the server's build id; error reports and `X-Client-Version` use it (`frontend/error-reporting-client.md`, `frontend/shared-api-types.md`).
- CI scans the built `.next/static` for secret prefixes (`sk_live_`, `postgres://`, `-----BEGIN`) and known secret values from the environment, and fails the build on a hit.

### Advanced — adds

- One build serving several domains (white-label): `PublicConfig` is chosen by the request host from an allow-list held on the server, never by a host header value copied into the config.
- Values the owner changes without a deploy come from `SystemSettings` through the same object, refreshed by the server cache (at most 60 s old); the client picks them up on the next navigation.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Component uses `process.env[Key]` for a public value | `undefined` in the browser; replaced by `usePublicConfig()` or a literal `process.env.NEXT_PUBLIC_X` |
| Staging build promoted to production | `PublicConfig` is read from production env at request time; the app calls the production API; no rebuild |
| `.env` edited on the VPS, service restarted, `NEXT_PUBLIC_API_URL` changed | Client still has the old value; either rebuild, or the value moves to `PublicConfig` |
| Developer adds `STRIPE_SECRET_KEY` under `next.config` `env` "to make it work" | It is inlined into the client bundle; the CI bundle scan fails the build; the key is rotated (`security/secret-rotation-runbook.md`) |
| `SUPPORT_WHATSAPP` set to `01012345678` or empty in production | Schema rejects it at first request with the variable name in the log; the value itself is not logged |
| Attacker copies our maps browser key from page source to use on their site | Provider rejects their referrer; quota and alerts cap the damage; the key is never treated as secret |
| Request with `Host: evil.example` on a multi-domain build | Host not on the allow-list → `404`; config never built from the raw header |
| Data at 100×: 2,000 page requests/s | `GetPublicConfig` parses env once per process; the object is under 1 KB in the RSC payload; no file or database read per request |
| Twice / parallel: two tabs, one opened before a config change and one after | Each tab uses the config of its own page load; a value that must change at once (API host move) keeps the old host working until old tabs have reloaded (`BuildId` mismatch prompts a reload) |
| Static marketing page needs the support number | Read from `NEXT_PUBLIC_SUPPORT_WHATSAPP` at build; the page is built per environment, or the number is the same everywhere |

## Example — Standard, Next.js 15

```tsx
export const PublicConfigSchema = z.object({
  ApiBaseUrl: z.url().refine((V) => { const U = new URL(V); return U.protocol === "https:" || U.hostname === "localhost" }, "https only"),
  MapsBrowserKey: z.string().max(200).regex(/^[A-Za-z0-9_-]*$/),
  SentryDsn: z.url().or(z.literal("")),
  SupportWhatsApp: z.string().regex(/^\+\d{8,15}$/),
  BuildId: z.string().max(64),
})
export type TPublicConfig = z.infer<typeof PublicConfigSchema>
```

```tsx
"use client"

const PublicConfigContext = createContext<TPublicConfig | null>(null)

export function PublicConfigProvider({ Value, children }: { Value: TPublicConfig; children: React.ReactNode }) {
  return <PublicConfigContext.Provider value={Value}>{children}</PublicConfigContext.Provider>
}

export function usePublicConfig() {
  const Value = useContext(PublicConfigContext)
  if (!Value) throw new Error("PublicConfigProvider missing")
  return Value
}
```

```tsx
import "server-only"

const ServerEnv = z.object({
  API_BASE_URL: z.url(),
  MAPS_BROWSER_KEY: z.string().default(""),
  SENTRY_DSN: z.string().default(""),
  SUPPORT_WHATSAPP: z.string(),
  BUILD_ID: z.string().default("dev"),
})

let Cached: TPublicConfig | null = null

export function GetPublicConfig(): TPublicConfig {
  if (Cached) return Cached
  const Env = ServerEnv.parse(process.env)
  Cached = PublicConfigSchema.parse({ ApiBaseUrl: Env.API_BASE_URL, MapsBrowserKey: Env.MAPS_BROWSER_KEY, SentryDsn: Env.SENTRY_DSN, SupportWhatsApp: Env.SUPPORT_WHATSAPP, BuildId: Env.BUILD_ID })
  return Cached
}

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  await connection()
  return <PublicConfigProvider Value={GetPublicConfig()}>{children}</PublicConfigProvider>
}
```

The blocks are `src/config/public-config-schema.ts` (no directive: a server module that imports a schema from a `"use client"` file gets a client reference, not the schema), `src/config/public-config.tsx`, then `src/server/public-config.ts` plus `app/(app)/layout.tsx` (`connection` from `next/server`). Typechecked with Next 15.5, React 19 and Zod 4. The inlining behaviour (literal `process.env.KEY` text replaced at build, `next.config` `env` keys inlined too) was checked in Next 15.5's `static-env` source. A Zod error lists paths, not values; log `error.issues.map((I) => I.path)` only. Other stacks: Vite inlines `import.meta.env.VITE_*` the same way; serve a `/config.json` from the server (no-cache) or inject it into `index.html` at deploy for a build-once SPA.

## Verify

- [ ] `[M]` `grep -rE "sk_live_|postgres://|BEGIN .*PRIVATE" .next/static` finds nothing.
- [ ] `[M]` `grep -rn "process.env\[" src` and `next.config` `env` hold no secret or dynamic public lookup.
- [ ] `[S]` Deploy the staging artefact with production env: network calls go to the production API.
- [ ] `[S]` Set `SUPPORT_WHATSAPP` to an invalid value: the error names the variable and not the value.
- [ ] `[S]` The maps key fails from a page on another domain (provider console shows the referrer restriction).
- [ ] `[A]` Two domains on one build each get their own `PublicConfig`; an unknown host gets `404`.

## Pitfalls

- **Expecting a restart to change `NEXT_PUBLIC_*`** → old value forever → rebuild or `PublicConfig`.
- **`next.config` `env` for a server secret** → inlined into the bundle → server-only env.
- **`await connection()` in the root layout** → every marketing page becomes dynamic → only in the `(app)` layout.
- **One build per environment** → the tested artefact is not the deployed one → environment-neutral build.

## Related

`frontend/nextjs-app-router-structure.md` · `security/secrets.md` · `architecture/configuration-strategy.md` · `frontend/feature-flags-client.md` · `frontend/error-reporting-client.md` · `devops/nextjs-self-hosting.md`
