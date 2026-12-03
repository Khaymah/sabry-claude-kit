# Staging environment

- **Situation:** "the client wants to test before it goes live", a place to try migrations, QA for a release, staging that sent real SMS to customers, staging indexed by Google, "copy production to staging".
- **Skip when:** an internal tool at Minimum whose releases are tested locally and on CI only; a platform that already gives preview environments per branch (use it, with the data and provider rules below).
- **Decision:** one staging per client project, as close to production as the bill allows (same OS, Postgres major, Nginx config, deploy script and artifact), deployed automatically from `main`, with its own database, its own secrets and every outside provider in test mode, hidden behind basic auth and `noindex`, and seeded with synthetic or anonymised data, never a raw production copy.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Staging on the production VPS as a separate user, database, port and env file, capped in memory and connections |
| Standard | Paying client: a separate small VPS, auto-deploy from `main`, production promotes the same artifact, provider sandboxes, outbound message allowlist |
| Advanced | Team or large data: anonymised production-sized copy refreshed monthly for migration rehearsals, per-PR preview environments |

## Rules

### Minimum — always, never cut

- Separate everything that holds state or secrets: database and role, `/etc/app-staging/app.env`, uploads directory, Redis prefix or instance, bucket path, OAuth app, webhook secrets. No value is shared with production.
- Every provider in test mode: payment gateway sandbox keys (Paymob, Fawry, Stripe test), SMS and WhatsApp to a sandbox or an allowlist of team numbers, email to a catch-all (Mailpit, provider sandbox).
- Boot validation refuses a live key when `AppEnv` is `staging` (key prefixes such as `sk_live_`, the production Paymob integration id, the production database host and name): the process exits instead of charging a real card.
- Basic auth (or SSO/IP allowlist) in Nginx on the whole host, plus `X-Robots-Tag: noindex, nofollow`; health endpoint excepted for the uptime check.
- Cookies on staging are host-only (no `Domain=`) and production cookies are not set with `Domain=.example.com`, or a staging session is sent to production and the other way round.
- A visible "STAGING" banner in the UI and the environment name in every log line and error-tracking event.
- On the same VPS (Minimum): `MemoryMax` on staging units, `ALTER ROLE app_staging CONNECTION LIMIT 10`, and staging timers that never touch production paths.

### Standard — adds

- Staging deploys every merge to `main` with the same script and artifact; production deploys that exact artifact after approval (`devops/ci-cd.md`).
- Migrations run on staging first; a release whose migration has not run on staging does not go to production.
- Data: seeded synthetic data at realistic volume (`backend/data/seeding.md`). When production-shaped data is needed, an anonymisation script runs on a restored copy on a private box, masking names, phones, emails, national ids and addresses, before anything reaches staging (`security/personal-data.md`).
- Staging runs the same scheduled jobs and queues, so jobs are tested; their outside effects go to sandboxes.
- Provider webhooks for staging point at the staging URL with staging secrets; production rejects anything signed with a staging secret.
- Staging resets on demand with one script (drop, migrate, seed), never by hand.

### Advanced — adds

- A monthly anonymised production-sized copy for rehearsing slow migrations and load tests (`quality/testability/load-tests.md`).
- Per-PR previews on ports or subdomains with their own database, destroyed when the PR closes.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Someone copies the production `.env` to staging "to save time" | Boot validation sees the production database (same host and database name) or a live key with `AppEnv=staging` and exits non-zero naming the variable, not the value |
| Staging job sends SMS to a phone number from old copied data | The SMS adapter on staging sends only to the allowlist; others are logged as `suppressed`, never sent |
| Attacker finds `staging.example.com` in certificate transparency logs | Basic auth on the whole host; behind it only synthetic or anonymised data; no admin account with a production password |
| Tester on staging requests another tenant's invoice id | `404`, exactly as production; the cross-tenant test suite runs against staging after every deploy |
| A sandbox payment webhook is sent to the production URL | Signature check fails against the production secret: `401`, nothing is marked paid |
| Data at 100×: anonymising a 5-million-row `Customers` table | One set-based `UPDATE` per table in batches of 50,000 by `Id` range on the private copy, not row by row through the app; runs in minutes |
| Twice / parallel: two merges land a minute apart | Deploys queue on the `staging` concurrency group; the second deploys after the first, never two at once |
| Staging on the production VPS runs a heavy import | `MemoryMax` and the connection limit cap it; production p95 stays unchanged |
| Google shows staging pages in results | `noindex` header plus basic auth prevent it; to remove existing entries, keep `noindex` and request removal in Search Console |
| Staging cron at 02:00 Africa/Cairo | Same zone rules as production (`backend/data/time-zones.md`), so DST bugs show up on staging first |

## Example — Standard, Nginx and boot guard

```nginx
server {
    listen 443 ssl http2;
    server_name staging.example.com;
    ssl_certificate /etc/letsencrypt/live/staging.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/staging.example.com/privkey.pem;
    add_header X-Robots-Tag "noindex, nofollow" always;
    auth_basic "Staging";
    auth_basic_user_file /etc/nginx/staging.htpasswd;
    location = /health {
        auth_basic off;
        proxy_pass http://127.0.0.1:4000;
    }
    location / {
        proxy_pass http://127.0.0.1:4000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

```ts
const LIVE_MARKERS = [/^sk_live_/, /^rk_live_/]

export function GuardEnvironment(Config: AppConfig) {
  if (Config.AppEnv === "production") return
  const Leaks: string[] = []
  if (Config.DatabaseHost === Config.ProductionDatabaseHost && Config.DatabaseName === Config.ProductionDatabaseName) Leaks.push("DATABASE_URL")
  for (const [Name, Value] of Object.entries(Config.ProviderKeys)) {
    if (LIVE_MARKERS.some((R) => R.test(Value))) Leaks.push(Name)
  }
  if (Leaks.length > 0) {
    console.error(`Refusing to start ${Config.AppEnv} with production values in: ${Leaks.join(", ")}`)
    process.exit(1)
  }
}
```

`listen … ssl http2` works on Ubuntu 24.04's nginx 1.24; `http2 on;` needs 1.25.1+ (`devops/nginx-tls.md`). `ProductionDatabaseHost` and `ProductionDatabaseName` are non-secret constants in config; the name is compared too, because at Minimum both environments use `127.0.0.1`; add each provider's live markers (Paymob live integration ids) to the list. Other stacks: the same guard in any boot path; Docker users get one Compose project per environment with separate volumes.

## Verify

- [ ] `[M]` `curl -I https://staging.example.com/` returns `401` and `X-Robots-Tag: noindex, nofollow`.
- [ ] `[M]` Start staging with a `sk_live_` key: it exits non-zero naming the variable.
- [ ] `[M]` Trigger an SMS to a non-allowlisted number on staging: logged as suppressed, not delivered.
- [ ] `[S]` The artifact checksum deployed to production equals the one staging ran.
- [ ] `[S]` On the anonymised copy, `SELECT count(*) FROM "Customers" WHERE "Email" NOT LIKE '%@example.invalid'` returns `0`.
- [ ] `[A]` A PR preview is destroyed with its database within an hour of the PR closing.

## Pitfalls

- **Raw production dump on staging** → a data breach waiting for a weak password → anonymise on a private box first.
- **Live provider keys on staging** → real charges and messages to customers → sandboxes plus the boot guard.
- **Parent-domain cookies** → sessions shared across environments → host-only cookies.
- **Staging built differently from production** → "worked on staging" means nothing → same script, same artifact.

## Related

`devops/ci-cd.md` · `devops/deploy-zero-downtime.md` · `backend/data/seeding.md` · `security/personal-data.md` · `security/secrets.md` · `devops/process-manager-systemd.md`
