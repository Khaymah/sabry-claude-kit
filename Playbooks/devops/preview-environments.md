# Per-PR preview environments

- **Situation:** "a link for every PR so the client can see the change", reviewers testing a branch, previews piling up and eating the staging server, a preview that sent real SMS, "the preview database broke after I edited the migration", previews of a branch from a fork.
- **Skip when:** one shared staging is enough (`devops/staging-environment.md`); a platform already gives previews per branch (keep the data, secrets and teardown rules below).
- **Decision:** previews run on the staging VPS, never on production: one `preview@<PR>` systemd instance per open same-repo PR on a port from a fixed pool of 10 slots, its own database cloned from a seeded template, served at `pr-<N>.preview.example.com` behind basic auth with a wildcard certificate; a preview is destroyed when its PR closes and by a nightly sweep after 7 days without a push. Slot count, TTL and host pattern are defaults when the project has none; "no production secret or data on a preview" is absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Do not build previews; use the one staging (`devops/staging-environment.md`) |
| Standard | Client reviews UI changes per PR, or several devs: slot pool, template database, basic auth, teardown on close plus TTL sweep |
| Advanced | E2E suite per PR against its preview, per-preview object-storage prefix, previews on a second staging box when slots run out |

## Rules

### Minimum — always, never cut

- Previews live on the staging box with staging/sandbox secrets only (`/etc/app-preview/app.env`) and the boot guard that refuses live keys (`devops/staging-environment.md`). PR code runs there, so the box holds nothing that reaches production.
- Only PRs whose head repo is this repo get a preview (`github.event.pull_request.head.repo.full_name == github.repository`). Fork code never runs on our servers.
- The server-side entry script validates its arguments (`^[1-9][0-9]{0,5}$` for the PR number, a 40-hex SHA) before anything else; the PR number is never used unvalidated in a path, a unit name or a database name.
- Basic auth on every preview host plus `X-Robots-Tag: noindex, nofollow`; cookies host-only, so one preview's session is not sent to another.
- Each preview gets its own database, cloned from a seeded template (`createdb -T preview_seed`); never a shared database, never production data (`backend/data/data-masking-nonprod.md`).
- Teardown is two-way: the PR `closed` event destroys the preview, and a nightly sweep destroys any preview without a push for 7 days, because close events get lost.

### Standard — adds

- A fixed pool of 10 slots maps to ports `4100–4109`; slot files under `/srv/preview/slots/` record which PR holds which slot, changed only under a global `flock`.
- Unit `preview@.service` runs as `app-preview` with `MemoryMax=300M`, `ProtectSystem=strict`, and both env files (`/etc/app-preview/app.env`, then `/etc/app-preview/pr-%i.env`, root mode `600`).
- The role `app_preview` owns preview databases with `CONNECTION LIMIT 40`, and each preview pool is `max: 3`, so ten previews cannot exhaust staging Postgres.
- The preview database is recreated from the template whenever the PR's migrations change (hash of `drizzle/*.sql`); otherwise kept, so testers' data survives a code-only push.
- The deploy job uses the `preview` GitHub Environment (staging SSH key, its own `known_hosts`), sets `environment.url` to the preview link, and its `concurrency` group is `preview-<PR>` with cancel-in-progress.
- Providers: outbound SMS, WhatsApp and email use the staging allowlist and catch-all; provider webhooks are not delivered to previews (test webhook flows on staging).

### Advanced — adds

- E2E runs against each preview after deploy (`quality/testability/e2e.md`); uploads go under `previews/pr-<N>/` in the staging bucket and are deleted with the preview.
- When slots are exhausted weekly, add a second preview box rather than raising the slot count on a box sized for 10.

## Edge cases

| Case | Expected behaviour |
|---|---|
| PR from a fork | The preview job is skipped by its `if:`; no build, no SSH, no secret |
| Attacker with push access calls the entry with `preview 1;rm -rf / <sha>` | Regex check fails, exit `2` before any command uses the value |
| Data at 100×: 40 open PRs | 10 slots; the 11th deploy exits `3` with "no free preview slot" in the job summary; the 7-day sweep and closed PRs free slots |
| Twice / parallel: two pushes to the same PR seconds apart | The GitHub `preview-<PR>` group cancels the older run; on the server a per-PR `flock` serialises any run that already reached SSH |
| Twice / parallel: two different PRs grab a slot at once | The global slots lock makes the choice one at a time; each gets a different port |
| PR edits a migration that was already applied to its preview | Migrations hash changed → the database is dropped and re-cloned from the template, then migrated |
| PR is closed and reopened | Closed destroyed it; reopen runs the deploy again and creates a fresh slot and database |
| Close event never arrives (Actions outage) | The sweep removes the preview 7 days after its last push; the slot is freed |
| Google or another OAuth provider refuses wildcard redirect URIs | Previews use email or OTP login against sandbox delivery, or a shared staging callback; never register production OAuth apps |
| Tester opens `pr-99.preview.example.com` for a PR with no preview | The default preview server returns `404`; no other preview is served by accident |

## Example — Standard, server entry (`/usr/local/bin/preview-up`, run as root via a fixed sudo rule)

```bash
set -euo pipefail
Pr="${1:-}"; Sha="${2:-}"
[[ "$Pr" =~ ^[1-9][0-9]{0,5}$ && "$Sha" =~ ^[0-9a-f]{40}$ ]] || { echo "bad arguments"; exit 2; }
Root=/srv/preview
Release="$Root/releases/$Sha"
[ -d "$Release" ] || { echo "release not uploaded"; exit 2; }
exec 8>"/var/lock/preview-$Pr.lock"; flock 8

exec 9>/var/lock/preview-slots.lock; flock 9
Slot=$(grep -lx -- "$Pr" "$Root"/slots/[0-9] 2>/dev/null | head -1 | xargs -r basename || true)
if [ -z "$Slot" ]; then
  for S in 0 1 2 3 4 5 6 7 8 9; do [ -s "$Root/slots/$S" ] || { Slot=$S; break; }; done
fi
[ -n "$Slot" ] || { echo "no free preview slot"; exit 3; }
echo "$Pr" > "$Root/slots/$Slot"
flock -u 9

Port=$((4100 + Slot)); Db="preview_pr_$Pr"; Dir="$Root/pr-$Pr"
install -d -m 755 "$Dir"
DbUrl="postgres://app_preview:$(cat /etc/app-preview/db.pass)@127.0.0.1:5432/$Db"
install -m 600 /dev/null "/etc/app-preview/pr-$Pr.env"
printf 'PORT=%s\nDATABASE_URL=%s\nAppEnv=preview\n' "$Port" "$DbUrl" > "/etc/app-preview/pr-$Pr.env"

Hash=$(cat "$Release"/drizzle/*.sql | sha256sum | cut -c1-64)
if [ "$(cat "$Dir/migrations.sha" 2>/dev/null || true)" != "$Hash" ]; then
  runuser -u postgres -- dropdb --if-exists --force "$Db"
  runuser -u postgres -- createdb -T preview_seed -O app_preview "$Db"
fi
(cd "$Release" && MIGRATION_DATABASE_URL="$DbUrl" runuser -u app-preview -- /usr/local/bin/bun run db:migrate)
echo "$Hash" > "$Dir/migrations.sha"

ln -sfn "$Release" "$Dir/current.tmp" && mv -Tf "$Dir/current.tmp" "$Dir/current"
systemctl restart "preview@$Pr"
for I in $(seq 1 30); do curl -fsS "http://127.0.0.1:$Port/health" >/dev/null && Ok=1 && break; sleep 1; done
[ "${Ok:-0}" = "1" ] || { systemctl stop "preview@$Pr"; exit 1; }

printf 'server {\n listen 443 ssl;\n server_name pr-%s.preview.example.com;\n include /etc/nginx/preview-common.conf;\n location / { proxy_pass http://127.0.0.1:%s; }\n}\n' "$Pr" "$Port" > "/etc/nginx/preview.d/pr-$Pr.conf"
nginx -t || { rm -f "/etc/nginx/preview.d/pr-$Pr.conf"; systemctl stop "preview@$Pr"; exit 1; }
nginx -s reload
touch "$Root/slots/$Slot"
```

`deploy` may run only `/usr/local/bin/preview-up` and `/usr/local/bin/preview-down` through sudo; each script validates its own arguments, because a sudoers line cannot. `deploy-entry` on the staging box accepts `preview <N> <sha>` and `preview-down <N>`. A broken Nginx file is removed before the script fails, so it never blocks the next reload (under `set -e`, `nginx -t && …` would not stop the script). A `default_server` for `*.preview.example.com` returns `404`. `preview-common.conf` holds the wildcard certificate for `*.preview.example.com` (DNS-01, `devops/cert-renewal.md`), `auth_basic`, the `noindex` header and the proxy headers of `devops/nginx-tls.md`. `preview-down` stops and disables the unit, removes the Nginx file and reloads, `dropdb --force`, deletes the env file and empties the slot; the nightly sweep calls it for every slot file older than 7 days (`find … -mtime +7`). `preview_seed` is rebuilt from `main` by the staging deploy and has no open connections (a template cannot be copied while in use). Other stacks: Vercel or Netlify previews for a separate frontend; point them at a preview API, never the production one.

## Verify

- [ ] `[M]` A fork PR shows the preview job as skipped; `grep -c` of production hostnames in `/etc/app-preview/*` is `0`.
- [ ] `[M]` `curl -I https://pr-<N>.preview.example.com` returns `401` and the `noindex` header.
- [ ] `[S]` Closing the PR removes the unit, the Nginx file, the database and frees the slot within 5 minutes.
- [ ] `[S]` Eleven open PRs: the 11th job reports "no free preview slot"; the staging site stays healthy.
- [ ] `[S]` Editing an applied migration and pushing recreates the preview database without errors.
- [ ] `[A]` E2E runs green against the preview before the PR can merge.

## Pitfalls

- **Previews on the production VPS** → PR code runs next to production secrets and data → staging box only.
- **Port = 4000 + PR number** → PR #70000 overflows the port range and old PRs collide → fixed slot pool.
- **One shared preview database** → two PRs' migrations fight → database per preview from a template.
- **Teardown only on the close event** → orphan previews fill RAM and disk → plus a TTL sweep.

## Related

`devops/staging-environment.md` · `devops/ci-cd.md` · `devops/ci-secrets.md` · `devops/cert-renewal.md` · `devops/migrations-in-deploy.md` · `backend/data/data-masking-nonprod.md` · `quality/testability/e2e.md`
