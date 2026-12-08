# Cloudflare in front of the VPS (DDoS, WAF)

- **Situation:** "the site went down from an attack", bots flooding login or search, "put Cloudflare in front", hide the server IP, WAF rules, a redirect loop after enabling Cloudflare, every user appears with a Cloudflare IP, a mobile app blocked by a challenge.
- **Skip when:** no public traffic worth attacking (an internal tool behind a VPN); the client already uses another CDN/WAF (apply the same origin rules to it). Nginx-level limits alone: `devops/nginx-tls.md` and `backend/reliability/rate-limit.md`.
- **Decision:** proxy the public hostnames through Cloudflare with SSL mode Full (strict) and a Cloudflare Origin CA certificate on Nginx, accept 80/443 at the origin only from Cloudflare's published IP ranges, restore the client IP in Nginx with `set_real_ip_from` those ranges and `real_ip_header CF-Connecting-IP`, cache only static assets by default, and put rate-limit rules on login, OTP and search at the edge while Nginx and the app keep their own limits.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any public site on Cloudflare: Full (strict), origin firewall to Cloudflare ranges, real IP restored, no HTML or API caching |
| Standard | Production: edge rate limits on auth and expensive routes, WAF managed rules, IP ranges refreshed by a timer, webhook and mobile API paths exempt from challenges |
| Advanced | Repeated attacks or SLA: Authenticated Origin Pulls (mTLS), new origin IP after onboarding, bot management, Turnstile on public forms |

## Rules

### Minimum — always, never cut

- SSL mode Full (strict). Flexible sends traffic to the origin over plain HTTP and loops with an app that redirects to HTTPS.
- Origin certificate: Cloudflare Origin CA (15 years) when every hostname on the box is proxied; Let's Encrypt with DNS-01 when some are not. The origin key never leaves the server.
- ufw allows 80/443 only from Cloudflare's IPv4 and IPv6 ranges; SSH keeps its own rule (`devops/vps-setup.md`). Without this, anyone who learns the origin IP bypasses every rule.
- Nginx: `set_real_ip_from` for each Cloudflare range and `real_ip_header CF-Connecting-IP`; logs, rate limits and the app see the visitor's IP. `CF-Connecting-IP` from any other source is ignored.
- Default cache level caches static files only. Never "Cache Everything" on HTML or `/api/*` without a bypass for requests with a session cookie or `Authorization`; otherwise one user's page is served to another.
- No other DNS record points at the origin IP unproxied (`mail`, `ftp`, `direct`, old `A` records): each one reveals the IP.
- Request body limit is 100 MB on the free and Pro plans; bigger uploads go straight to object storage with signed URLs (`backend/files/signed-urls-storage.md`).

### Standard — adds

- Edge rate-limit rules: login and OTP 10 requests/minute per IP, search and exports 60/minute per IP, answered with `429`; Nginx `limit_req` and the app's per-account limits stay behind them. Rule count and window length depend on the plan (the free plan allows few rules and short windows): check yours and scale the numbers to the window it allows.
- WAF managed rules on; challenges (managed challenge, Under Attack mode) only on browser paths. `/api/*` for mobile apps and `/webhooks/*` for providers (Paymob, Fawry) are excluded from challenges; they rely on rate limits and signature checks.
- A weekly systemd timer downloads `https://www.cloudflare.com/ips-v4` and `ips-v6`, refuses an empty or malformed list, and regenerates the Nginx include and ufw rules; `nginx -t` passes before reload.
- Origin response timeout is 100 s (error `524`); exports and reports longer than that run as jobs (`backend/reporting/large-exports.md`).
- Websockets work through the proxy; keep the app's ping under 100 s idle.

### Advanced — adds

- Authenticated Origin Pulls: Nginx requires Cloudflare's client certificate (`ssl_verify_client on`), so even a spoofed range cannot reach the origin.
- If the origin IP was public before onboarding (old DNS history), move to a new IP once Cloudflare and the firewall are in place.
- Turnstile on sign-up, contact and OTP request forms, verified on the server.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker finds the origin IP and floods it directly with `Host: example.com` | ufw drops packets from non-Cloudflare addresses; the attack never reaches Nginx; port 22 has key-only auth and fail2ban |
| Attacker sends a forged `CF-Connecting-IP: 1.2.3.4` through Cloudflare | Cloudflare overwrites the header; directly to the origin the connection is dropped by the firewall |
| User A's dashboard HTML cached at the edge and served to user B | Prevented: HTML and `/api/*` bypass cache; a cache rule that caches them requires `Cache-Control: private` handling verified by a test with two sessions |
| User of tenant B requests `/api/invoices/<tenant A id>` | Cloudflare does not change access: the app returns `404` through the tenant filter; edge caching never stores that response |
| Data at 100×: 50,000 requests/s L7 flood on `/search` | The edge rule limits each IP to 60/minute with `429`; a distributed flood triggers Under Attack mode on browser paths; the origin sees a fraction, still behind Nginx `limit_req` |
| Twice / parallel: the IP refresh timer runs while a deploy reloads Nginx | The refresh writes a temp file, moves it into place, runs `nginx -t` and reloads; both reloads are safe; ufw rules are added idempotently and only stale ranges are removed |
| Cloudflare publishes a new range and the list is not refreshed | Visitors routed through it fail at the origin; the weekly timer and a monthly diff check catch it |
| Paymob webhook blocked by a bot challenge | `/webhooks/*` is excluded from challenges and bot rules; authenticity comes from the HMAC check in the app |
| Mobile app gets `403` HTML from a managed challenge | `/api/*` excluded from challenges; abuse there is handled by rate limits and app auth |
| Export takes 3 minutes | Cloudflare returns `524` at 100 s; the endpoint starts a job and the client polls or gets a link |

## Example — Standard, refresh script and Nginx include

```bash
#!/usr/bin/env bash
set -euo pipefail
Tmp=$(mktemp -d)
curl -fsS -m 20 https://www.cloudflare.com/ips-v4 -o "$Tmp/v4"
curl -fsS -m 20 https://www.cloudflare.com/ips-v6 -o "$Tmp/v6"
cat "$Tmp/v4" <(echo) "$Tmp/v6" <(echo) | sed '/^$/d' > "$Tmp/all"
[ "$(wc -l < "$Tmp/all")" -ge 10 ] || { echo "range list too short"; exit 1; }
grep -vqE '^[0-9a-f:.]+/[0-9]+$' "$Tmp/all" && { echo "malformed range"; exit 1; }
{ while read -r Range; do echo "set_real_ip_from $Range;"; done < "$Tmp/all"
  echo "real_ip_header CF-Connecting-IP;"; } > /etc/nginx/conf.d/cloudflare-realip.conf.tmp
mv -f /etc/nginx/conf.d/cloudflare-realip.conf.tmp /etc/nginx/conf.d/cloudflare-realip.conf
nginx -t && systemctl reload nginx
while read -r Range; do ufw allow proto tcp from "$Range" to any port 80,443 comment cloudflare; done < "$Tmp/all"
ufw status numbered | awk -F'[][]' '/# cloudflare/ {n=split($3, F, " "); for (i = 1; i < n; i++) if (F[i] == "IN") print $2, F[i+1]}' | sort -rn | while read -r N Src; do grep -qxF "$Src" "$Tmp/all" || ufw --force delete "$N"; done
if ufw status | grep -qE '^80(/tcp)? +ALLOW +Anywhere'; then ufw delete allow 80/tcp; fi
if ufw status | grep -qE '^443(/tcp)? +ALLOW +Anywhere'; then ufw delete allow 443/tcp; fi
rm -rf "$Tmp"
```

Run it from a weekly timer (`devops/cron-systemd-timers.md`) with an `OnFailure` alert. The `.tmp` file is written into `conf.d` without the `.conf` suffix, so Nginx never loads a half-written list. Cloudflare's files may end without a newline, so a blank line is inserted between them; otherwise the last v4 range and the first v6 range merge into one malformed line. New ranges are added first (`ufw allow` skips existing rules) and only ranges missing from the new list are deleted, highest number first, so the origin is never left without rules. Other providers: Hetzner and DigitalOcean cloud firewalls can hold the same ranges in front of ufw.

## Verify

- [ ] `[M]` `curl -sk --resolve example.com:443:<origin ip> https://example.com/health` from a non-Cloudflare machine times out.
- [ ] `[M]` Nginx access log shows real visitor IPs, not `172.64.x.x` or `104.x.x.x`.
- [ ] `[M]` Logged in as two users, each sees their own dashboard; response headers show `cf-cache-status: BYPASS` or `DYNAMIC` on HTML and `/api`.
- [ ] `[S]` 15 login attempts in a minute from one IP get `429` from the edge.
- [ ] `[S]` A provider test webhook reaches the app with no challenge.
- [ ] `[A]` A request to the origin without the Cloudflare client certificate gets `400` from Nginx.

## Pitfalls

- **Flexible SSL** → redirect loops and plain HTTP to the origin → Full (strict).
- **Origin open to the world** → Cloudflare is bypassed → firewall to Cloudflare ranges.
- **Cache Everything on HTML** → users see each other's pages → static-only caching.
- **Challenges on API and webhooks** → mobile app and payments break → exclude those paths.

## Related

`devops/nginx-tls.md` · `devops/vps-setup.md` · `backend/reliability/rate-limit.md` · `backend/files/signed-urls-storage.md` · `devops/cron-systemd-timers.md`
