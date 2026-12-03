# Pre-launch security checklist

- **Situation:** "is it safe to launch?", the night before go-live, the client's IT or a pentester will scan the site, `/.env` or `/.git` reachable, the database port open to the internet, the seeded admin still exists, the client wants to launch despite a finding, a security questionnaire before signing.
- **Skip when:** each feature's own security design (`security/threat-modelling.md` and the playbooks it links); the operational go-live steps (`devops/go-live-cutover.md`), which call this checklist as one of their go/no-go items.
- **Decision:** before the first real user, run one checklist across eight areas (transport and headers, exposed files and ports, authentication, authorization and tenant isolation, secrets, admin surface, data and backups, monitoring), where every item is proven by a command or a test and not by belief; a failure in authentication, tenant isolation, secrets, exposed database or admin tools, or default credentials blocks launch and is never waived, while other findings may launch only with a dated fix plan signed by the decision maker. The item list is the default when the project has none; the client's security requirements add to it, never remove from it.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any public launch: external scan script, admin and default credentials, tenant test, secrets scan, backups |
| Standard | Paying client or personal data: headers and cookies, rate limits on auth, dependency audit, staging hidden, findings record |
| Advanced | Money at volume, regulated data or an enterprise client: external pentest, threat models per feature, re-run before each major release |

## Rules

### Minimum — always, never cut

- Exposed files return `404` (or `403`): `/.env`, `/.git/config`, `/backup.sql`, source maps of the admin app, any `*.bak`.
- Only ports 22, 80 and 443 answer from the internet; Postgres, Redis, job dashboards and DB consoles are bound to localhost or a private network (`security/admin-panel-hardening.md`).
- HTTP redirects to HTTPS; TLS certificate valid with auto-renewal tested (`devops/nginx-tls.md`, `devops/cert-renewal.md`).
- No default or seeded accounts in production; the first admin was created from the shell with MFA; demo data removed by script.
- Authorization: a test proves another tenant's or branch's record returns `404` on every resource type (`quality/testability/tenant-isolation-tests.md`); every role's forbidden actions return `403`/`404` from the API, not only hidden buttons (`quality/testability/auth-matrix-tests.md`).
- Secrets: `gitleaks` on the full git history finds nothing; production secrets differ from staging; no secret in the frontend bundle (`security/secrets.md`).
- Errors return the standard error body without stack traces, SQL or internal paths (`backend/api/error-format.md`).
- A restore from backup has been done once on a scratch server (`devops/backups-restore.md`).
- SSH: key-only, root login off, fail2ban or equivalent (`devops/vps-setup.md`, `devops/fail2ban-intrusion.md`).

### Standard — adds

- Headers: HSTS, `X-Content-Type-Options: nosniff`, a CSP, `Referrer-Policy`; cookies `Secure`, `HttpOnly`, `SameSite`; CORS never `*` with credentials (`security/headers-cors-csrf.md`, `security/cookie-security.md`).
- Rate limits and lockout on login, OTP, password reset and signup (`security/brute-force-lockout.md`, `security/sms-pumping-otp-fraud.md`).
- `bun audit --production --audit-level=high` (flags as in Bun 1.4; check your version) or the project's tool shows no high or critical advisory in production dependencies.
- Uploads: size limit, type checked by content, stored outside the web root or in object storage, never executed (`security/file-upload-attacks.md`).
- Staging and preview hosts behind basic auth with `noindex`; no DNS record points at a deleted host (`security/dns-subdomain-takeover.md`).
- Logs and alerts carry no passwords, tokens, card numbers or national IDs (`security/log-scrubbing-pii.md`).
- Findings are recorded with severity, owner and date; the record is part of the go/no-go.

### Advanced — adds

- External pentest before launch; S1/S2 findings fixed and retested before go.
- Checklist re-run before every major release and after any infrastructure change.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `curl https://site/.git/config` returns `200` the night before launch | No-go: deny dotfiles in Nginx, redeploy, rotate every secret that was ever committed, re-run the scan |
| Postgres port 5432 answers from the internet | No-go: firewall and `listen_addresses` fixed, the database password rotated, logs checked for outside connections |
| `admin@example.com / Admin@123` from the seed still logs in | No-go: account deleted by script, real admin created from the shell with MFA, sessions revoked |
| Tenant B's session requests tenant A's invoice by id | Must return `404`; any data or a `403` is a no-go until fixed and covered by a test |
| Client insists on launching with missing CSP and no rate limit on signup | Allowed only with a signed, dated fix plan; tenant isolation, secrets, exposed database and default credentials are never on such a plan |
| Attacker runs credential stuffing at 100 login attempts per second from many IPs | Per-account and per-IP limits answer `429`, lockout after the threshold, an alert on the login failure spike; the database is not hit per attempt beyond the limiter |
| Old staging subdomain still points to a deleted cloud host | DNS record removed before launch; a takeover of that name would serve content on the client's domain |
| Data at 100×: scan of a site with 2,000 public routes | The external script checks the fixed list of sensitive paths and ports in under a minute; route-level authorization is proven by the automated auth matrix tests, not by crawling |
| Twice / parallel: two coupon or refund requests sent at the same instant during the pentest | One succeeds, the other gets `409`; the race test is part of the checklist for every money endpoint (`security/race-condition-exploits.md`) |
| Stack trace with a SQL query shown on a `500` page | No-go for the affected route: generic error body, details only in server logs without values |

## Example — Standard, external scan script

```bash
set -euo pipefail
Host="$1"
[[ "$Host" =~ ^[a-z0-9.-]{3,253}$ ]] || { echo "bad host"; exit 1; }
Fail=0
Code() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$1" || true; }

for P in /.env /.git/config /.git/HEAD /backup.sql /db.sql /.DS_Store /server.js.map; do
  C=$(Code "https://$Host$P")
  if [[ "$C" == 404 || "$C" == 403 || "$C" == 401 ]]; then echo "ok   $P $C"; else echo "FAIL $P $C"; Fail=1; fi
done

C=$(Code "http://$Host/")
if [[ "$C" == 301 || "$C" == 308 ]]; then echo "ok   http redirects"; else echo "FAIL http $C"; Fail=1; fi

Headers=$(curl -sI --max-time 10 "https://$Host/" || true)
for H in strict-transport-security x-content-type-options content-security-policy referrer-policy; do
  if grep -qi "^$H:" <<<"$Headers"; then echo "ok   header $H"; else echo "FAIL header $H"; Fail=1; fi
done

for Port in 3000 3306 5432 6379 8080 9200 27017; do
  if timeout 3 bash -c "</dev/tcp/$Host/$Port" 2>/dev/null; then echo "FAIL port $Port open"; Fail=1; else echo "ok   port $Port closed"; fi
done
exit "$Fail"
```

Run it from outside the server's network against production and staging (staging answers `401` everywhere behind basic auth, which counts as not served). Internal items (gitleaks on history, tenant and auth matrix tests, `bun audit`, restore record) run in CI and are pasted into the findings record.

## Verify

- [ ] `[M]` The scan script exits 0 against production on launch day; its output is saved with the go/no-go record.
- [ ] `[M]` The tenant isolation and auth matrix tests ran green on the release SHA being launched.
- [ ] `[M]` `gitleaks git` (`gitleaks detect` on older versions) on the full history and a search of the built frontend for key prefixes find nothing.
- [ ] `[S]` 20 failed logins for one account in a minute produce `429` and a lockout.
- [ ] `[A]` The pentest report's S1/S2 findings each show a retest result.

## Pitfalls

- **Checklist answered from memory** → "yes, the port is closed" when it is not → every item proven by a command or test.
- **Hidden buttons as authorization** → direct API calls bypass them → server-side tests per role.
- **Waiving blockers for the launch date** → the leak happens in week one → blockers are never waived.
- **Scanning only production** → staging with real data leaks instead → scan both.

## Related

`security/threat-modelling.md` · `security/admin-panel-hardening.md` · `devops/go-live-cutover.md` · `quality/testability/tenant-isolation-tests.md` · `security/headers-cors-csrf.md` · `security/secrets.md`
