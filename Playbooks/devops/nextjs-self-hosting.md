# Self-hosting Next.js on a VPS

- **Situation:** "deploy the Next.js app on our server, not Vercel", `next start` vs standalone, `ChunkLoadError` or "Failed to find Server Action" after a deploy, ISR pages not updating, `/_next/image` slow or abused, `NEXT_PUBLIC_` values wrong in production, Next beside the Bun API on one box.
- **Skip when:** the site is fully static (`output: "export"`: `devops/static-site-hosting.md`); the client hosts on Vercel or another Next-aware platform; what server components and actions may do (`frontend/server-actions-rsc.md`).
- **Decision:** CI builds with `output: "standalone"` and a build id equal to the git SHA, ships the standalone folder with `public` and `.next/static` copied in, and the server runs it on a pinned Node LTS under the same blue/green systemd pattern as the API (`web@.service` on 3100/3101 when it sits beside the Bun API); Nginx serves `/_next/static` from a shared directory that keeps old builds' chunks, strips `x-middleware-subrequest`, and every environment-specific value is read at runtime on the server, never baked into a `NEXT_PUBLIC_` variable.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any self-hosted Next: standalone build in CI, pinned Node, systemd as `app`, `127.0.0.1`, Nginx in front, header strip |
| Standard | Production: blue/green, shared `_next/static`, stable `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`, restricted image `remotePatterns`, ISR cache decided, runtime config |
| Advanced | Several instances or heavy ISR: shared `cacheHandler` (Redis), images through a CDN or pre-sized, one instance per core |

## Rules

### Minimum — always, never cut

- `output: "standalone"` and `generateBuildId: () => process.env.GIT_SHA`; CI builds once and copies `public/` to `.next/standalone/public` and `.next/static` to `.next/standalone/.next/static` (the standalone folder does not include them).
- Run with a pinned Node LTS (`/usr/local/bin/node`, same version as CI), not `next dev`, not `next start` from a full `node_modules` checkout. `HOSTNAME=127.0.0.1` and `PORT` come from the unit; `NEXT_TELEMETRY_DISABLED=1`.
- The unit runs as `app` with the sandboxing of `devops/process-manager-systemd.md`; secrets come from `EnvironmentFile` (`devops/env-config-management.md`).
- Nginx clears the internal header: `proxy_set_header x-middleware-subrequest "";`. Middleware (or `proxy.ts` in newer versions) is never the only auth check: every page, route handler and action checks the session itself (`frontend/server-actions-rsc.md`).
- `NEXT_PUBLIC_*` is inlined at build time and public. Values that differ between staging and production (API URL, environment name) are read on the server at request time and passed down, so one artifact can be promoted.
- `images.remotePatterns` lists exact hosts and path prefixes; never `hostname: "**"`, which turns `/_next/image` into an open image proxy.
- Pages that read `cookies()`, headers or the session stay dynamic; nothing per-user is cached by ISR or the data cache without the user and tenant in the key.

### Standard — adds

- Blue/green exactly like `devops/deploy-zero-downtime.md`: `web@3100` and `web@3101`, release directories, health check on `/api/health`, Nginx switch; `deploy`'s sudoers lists the two `web@` units by name.
- `/_next/static/` is served by Nginx from `/srv/web/shared/_next/static`, copied without delete on every deploy and pruned after 30 days, with `public, max-age=31536000, immutable`; open tabs keep loading old chunks (`quality/performance/cdn-static-assets.md`).
- `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` (from `openssl rand -base64 32`) is set in the env file and stays the same across builds and instances; the client handles "Failed to find Server Action" after a deploy with one full reload.
- ISR and the data cache are written under the release's `.next` directory (`.next/server`, `.next/cache/fetch-cache`), which `app` cannot write (`ProtectSystem=strict`). Either keep pages dynamic with HTTP caching, or configure a `cacheHandler` on a shared store; never give `app` write access to the release. The image optimizer's cache (`.next/cache/images`) is moved out instead: the deploy makes `.next/cache/images` a symlink to `/srv/web/shared/image-cache` and the unit adds `ReadWritePaths=/srv/web/shared/image-cache`; otherwise every image is re-optimised on every request (the write error is only logged).
- `sharp` is a production dependency for image optimisation; `MemoryMax=1G` and `NODE_OPTIONS=--max-old-space-size=768` on a 2–4 GB box.
- `SIGTERM` lets in-flight requests finish (`TimeoutStopSec=30`): the standalone server closes its listener, waits for open requests and exits `143`, hence `SuccessExitStatus=143` so a stop is not a failure (Next 16.5; `NEXT_MANUAL_SIG_HANDLE` must stay unset). Checked in Verify, because the behaviour depends on the Next version.

### Advanced — adds

- `cacheHandler` on Redis with `cacheMaxMemorySize: 0`, so every instance sees the same revalidated pages and `revalidateTag` reaches all of them.
- Product images resized at upload or by a CDN; `/_next/image` only for a fixed set of sizes (`images.deviceSizes`, `images.imageSizes`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Request with `x-middleware-subrequest: middleware` (middleware bypass, CVE-2025-29927 class) | Nginx empties the header; even on an unpatched version the page's own session check returns the login redirect or `401` |
| `/_next/image?url=https://evil.example/x.png&w=640&q=75` | Host not in `remotePatterns`: `400`; the server never fetches it |
| Tab opened before the deploy calls a server action | Encryption key is unchanged; if the action id no longer exists the client gets the action-not-found error and reloads once |
| User with the old HTML open loads a lazy chunk | Served from `shared/_next/static`, `200`; no `ChunkLoadError` |
| Staging artifact promoted to production | Environment values come from the env file at runtime; nothing staging-specific is baked into the bundle |
| `revalidatePath` on a page while releases are read-only | With no `cacheHandler`, the new HTML lives only in that instance's 50 MB memory cache and the disk write fails (logged `EROFS`); the other slot, a restart or an eviction serves the build-time HTML again; hence the Standard rule: dynamic pages or a shared cache handler (checked on Next 16.5) |
| A dashboard page cached with `revalidate = 60` reads the session | Another tenant could get the cached HTML; forbidden: pages reading `cookies()` stay dynamic and the cross-tenant test from `frontend/server-actions-rsc.md` runs on staging |
| Data at 100×: 300 SSR requests/s on a 4-core box | One Node process saturates a core; run one instance per core behind `least_conn`, cache public pages with `s-maxage` at the CDN, keep per-request queries batched (no N+1 across components) |
| Image optimisation spikes CPU on a product grid of 100 images | Fixed sizes only, results cached; past that, pre-sized images from upload (`backend/files/image-thumbnails.md`) |
| Twice / parallel: two deploys at once | The deploy script's `flock` lets one run; the other exits; `shared/_next/static` only gains files, so readers never see a half-copied build |

## Example — Standard, config, unit and Nginx

```ts
import type { NextConfig } from "next"

const Config: NextConfig = {
  output: "standalone",
  generateBuildId: async () => process.env.GIT_SHA ?? null,
  poweredByHeader: false,
  images: {
    remotePatterns: [{ protocol: "https", hostname: "files.example.com", pathname: "/public/**" }],
  },
}

export default Config
```

```ini
[Unit]
Description=Next.js on port %i
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
User=app
WorkingDirectory=/srv/web/slots/%i
EnvironmentFile=/etc/app/web.env
Environment=PORT=%i HOSTNAME=127.0.0.1 NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 NODE_OPTIONS=--max-old-space-size=768
ExecStart=/usr/local/bin/node server.js
ReadWritePaths=/srv/web/shared/image-cache
Restart=on-failure
SuccessExitStatus=143
TimeoutStopSec=30
MemoryMax=1G
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
```

```nginx
location /_next/static/ {
    alias /srv/web/shared/_next/static/;
    add_header Cache-Control "public, max-age=31536000, immutable" always;
}
location / {
    proxy_set_header x-middleware-subrequest "";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_pass http://Web;
}
```

`generateBuildId` falls back to Next's random id when `GIT_SHA` is missing. The `Web` upstream includes `/etc/nginx/web-live/live.inc`, written by the deploy script exactly like the API's. The deploy script runs `rsync -a release/.next/static/ /srv/web/shared/_next/static/` before the switch, so new HTML never references a chunk that is not there. Other stacks: running the standalone server on Bun works for many apps but is not what Next tests against; test it on staging before choosing it. Docker clients use the official `with-docker` standalone pattern with the same headers and env rules.

## Verify

- [ ] `[M]` `curl -H 'x-middleware-subrequest: middleware' https://site/dashboard` without a session gets the login redirect.
- [ ] `[M]` `/_next/image?url=https://example.org/a.png&w=64&q=75` returns `400`.
- [ ] `[M]` `ss -ltnp` shows Node on `127.0.0.1:3100/3101` only.
- [ ] `[S]` Deploy while a tab is open, then navigate and submit a form in that tab: it works or reloads once, no white screen.
- [ ] `[S]` `kill -TERM` during a slow request: it completes before exit.
- [ ] `[A]` `revalidateTag` on one instance updates the page on the other.

## Pitfalls

- **`git pull && next build && pm2 restart` on the server** → build eats RAM, site down for minutes, no rollback → CI build, release directories.
- **`NEXT_PUBLIC_API_URL` per environment** → staging artifact calls staging API in production → runtime config.
- **`remotePatterns` with `**`** → anyone uses your CPU and bandwidth as an image proxy → exact hosts.
- **Auth only in middleware** → one header or matcher mistake exposes every page → check in each page and action.

## Related

`frontend/server-actions-rsc.md` · `devops/deploy-zero-downtime.md` · `quality/performance/cdn-static-assets.md` · `devops/process-manager-systemd.md` · `devops/static-site-hosting.md` · `Stacks/NextJS.md`
