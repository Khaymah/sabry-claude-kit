# Certificate issue and renewal

- **Situation:** "the certificate expired and the site shows a warning", renewal failing silently, wildcard certificate `*.example.com`, `too many certificates already issued`, renewal broke after moving behind Cloudflare, certificate renewed but Nginx still serves the old one, many client domains on one server.
- **Skip when:** the first Nginx and certbot setup (`devops/nginx-tls.md` owns it); every hostname is proxied by Cloudflare with an Origin CA certificate (`devops/cloudflare-ddos-waf.md`), where only that certificate's expiry is tracked.
- **Decision:** certificates come from Let's Encrypt through one certbot install whose timer renews them; HTTP-01 for hostnames that reach the server directly, DNS-01 with a zone-scoped API token for wildcards and for origins that only accept Cloudflare; a deploy hook reloads Nginx; an outside check alerts at 14 days before expiry, because nobody emails you any more. Challenge type and thresholds are defaults when the project has none; an outside expiry check is absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One domain on one VPS: certbot timer, deploy hook, `--dry-run` passes, expiry check from outside |
| Standard | Paying client: CAA record, DNS-01 for wildcards with a scoped token, renewal failure alert, staging CA for experiments |
| Advanced | Many customer domains (white-label) or several TLS terminators: on-demand issuance behind an allowlist, certificates issued only where TLS terminates |

## Rules

### Minimum — always, never cut

- One certbot only (snap or apt, never both) and its timer active; `certbot renew --dry-run` passes after every change to Nginx, DNS, firewall or Cloudflare.
- `/etc/letsencrypt/renewal-hooks/deploy/reload-nginx` runs `nginx -t && systemctl reload nginx`; without it Nginx keeps serving the old certificate from memory until its next restart.
- Expiry is checked from outside against what the server actually serves (`openssl s_client … | openssl x509 -checkend`), alerting at 14 days (`devops/monitoring-logs.md`). Let's Encrypt no longer sends expiry emails, and certificate lifetimes are shrinking, so a calendar reminder is not a control.
- Every experiment (new domain, new challenge, new plugin) runs against the staging CA (`--test-cert` or `--dry-run`) first; production rate limits are per registered domain per week.
- Private keys stay in `/etc/letsencrypt` (root only); never copy them into the repo, a release directory or a CI secret.

### Standard — adds

- A CAA record names the CAs you use (`0 issue "letsencrypt.org"`), so no other CA can issue for the domain; when adding a CA (Cloudflare edge certificates), add it to CAA first.
- Wildcards and origins locked to Cloudflare's ranges use DNS-01 (`certbot-dns-cloudflare`) with an API token limited to `Zone:DNS:Edit` on that one zone, stored in `/etc/letsencrypt/cloudflare.ini` mode `600`.
- `AAAA` records exist only when the server really answers on IPv6; Let's Encrypt prefers IPv6 when an `AAAA` exists, and an answer from the wrong box there fails the challenge.
- The renewal service failing alerts once through `OnFailure` (`devops/process-manager-systemd.md`), in addition to the 14-day check.
- One certificate per site (`example.com` + `www`), not one certificate listing every client's domain: one bad name then blocks the renewal of all.

### Advanced — adds

- Customer domains are issued on demand (Caddy `on_demand_tls` with an `ask` endpoint, or a queued certbot job) only after the app confirms the domain belongs to a verified tenant (`domains/saas/white-label.md`).
- With a load balancer, certificates live only on the TLS terminator (`devops/nginx-load-balancing.md`); app servers behind it need none.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Origin ufw allows 80 only from Cloudflare, hostname is DNS-only (grey cloud) | HTTP-01 cannot reach the server and renewal fails; that hostname uses DNS-01, and `--dry-run` proves it before the old certificate gets close to expiry |
| Old `AAAA` record points at the previous server, which still answers on port 80 | Validation goes over IPv6 to the wrong box and fails; delete the record or serve the challenge there |
| Renewal succeeded, browsers still see the old expiry | The deploy hook was missing; adding it and reloading fixes it, the outside check shows the new date |
| `too many certificates already issued` while testing | Production limit hit for the week; switch to `--test-cert`, and wait out the window for production |
| Attacker points their own domain at our IP with on-demand TLS enabled | The `ask` endpoint returns `200` only for verified tenant domains; others get no certificate, so they cannot burn our rate limit or impersonate a tenant |
| Cloudflare API token in `cloudflare.ini` leaks | It can edit DNS of one zone only, not the account; rotate it in the dashboard and replace the file |
| Data at 100×: 500 tenant custom domains | One certificate per domain issued on demand or by a queue at most a few per minute; renewals spread across the 30-day window, never one certificate with 500 names |
| Twice / parallel: snap and apt certbot timers both run | Two renewers race on the same lineage; remove one package and its timer, keep one |
| A client's domain expires at the registrar | DNS stops resolving, renewal fails; the 14-day alert names the domain, and domain expiry is tracked in `devops/dns-management.md` |
| CAA lists only another CA after the client's IT edited DNS | Issuance fails with a CAA error in the certbot log; the alert fires and the CAA record is corrected |

## Example — Standard, Ubuntu 24.04

```bash
set -euo pipefail
apt-get install -y certbot python3-certbot-nginx python3-certbot-dns-cloudflare
install -m 600 /dev/null /etc/letsencrypt/cloudflare.ini
printf 'dns_cloudflare_api_token = %s\n' "$(cat /root/cf-dns-token)" > /etc/letsencrypt/cloudflare.ini
shred -u /root/cf-dns-token

certbot certonly --dns-cloudflare --dns-cloudflare-credentials /etc/letsencrypt/cloudflare.ini \
  --dns-cloudflare-propagation-seconds 30 -d 'preview.example.com' -d '*.preview.example.com' \
  --non-interactive --agree-tos -m ops@example.com

install -d /etc/letsencrypt/renewal-hooks/deploy
cat > /etc/letsencrypt/renewal-hooks/deploy/reload-nginx <<'HOOK'
#!/bin/sh
nginx -t && systemctl reload nginx
HOOK
chmod 755 /etc/letsencrypt/renewal-hooks/deploy/reload-nginx
certbot renew --dry-run
systemctl list-timers certbot.timer
```

```bash
set -euo pipefail
for Host in example.com www.example.com app.example.com; do
  if ! echo | timeout 10 openssl s_client -connect "$Host:443" -servername "$Host" 2>/dev/null \
      | openssl x509 -noout -checkend 1209600 >/dev/null; then
    /usr/local/bin/notify "Certificate for $Host expires within 14 days or cannot be read"
  fi
done
```

The second script runs from a box other than the one it checks (or a hosted uptime service with SSL checks), daily, through a timer (`devops/cron-systemd-timers.md`); `notify` is the sender from `devops/monitoring-logs.md`. `-checkend 1209600` is 14 days in seconds and fails also when the handshake fails. The API token is written through a file and `printf`, never placed on a command line. Other stacks: Caddy issues and renews by itself; keep the outside expiry check. `acme.sh` is fine when the client already uses it, with the same hook and check.

## Verify

- [ ] `[M]` `certbot renew --dry-run` succeeds; `systemctl list-timers` shows exactly one certbot timer.
- [ ] `[M]` `ls /etc/letsencrypt/renewal-hooks/deploy/` contains the reload hook and it is executable.
- [ ] `[M]` The outside check alerts when pointed at a host serving a certificate valid for under 14 days (test with a staging cert).
- [ ] `[S]` `dig CAA example.com +short` shows the issuing CA; `stat -c %a /etc/letsencrypt/cloudflare.ini` shows `600`.
- [ ] `[S]` The Cloudflare token's permission page lists one zone and DNS edit only.
- [ ] `[A]` Requesting a certificate for an unverified domain through on-demand TLS is refused by the `ask` endpoint.

## Pitfalls

- **No deploy hook** → renewed file on disk, old certificate served, expiry outage → reload hook.
- **Relying on Let's Encrypt emails** → they stopped; nobody is warned → outside expiry check.
- **Global Cloudflare API key in `cloudflare.ini`** → full account takeover if the server leaks → zone-scoped token.
- **Testing against the production CA** → weekly rate limit hit on launch day → `--test-cert` first.

## Related

`devops/nginx-tls.md` · `devops/cloudflare-ddos-waf.md` · `devops/dns-management.md` · `devops/monitoring-logs.md` · `devops/preview-environments.md` · `domains/saas/white-label.md`
