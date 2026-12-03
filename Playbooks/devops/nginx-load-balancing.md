# Nginx load balancer across app servers

- **Situation:** put Nginx in front of two or more app servers, "one server went down and half the users got errors", a POST was executed twice, all traffic goes to one box, drain a server before a reboot, client IPs wrong on app servers, websockets or SSE behind the balancer.
- **Skip when:** one VPS (blue/green on one box is `devops/deploy-zero-downtime.md`); a provider load balancer or Cloudflare load balancing does the job (keep the retry and IP rules). Whether to add servers at all: `devops/scaling-out-multi-server.md`.
- **Decision:** one Nginx box terminates TLS and balances with `least_conn` to each app server's local Nginx on its private IP (`10.8.0.1x:8080`), with passive health checks (`max_fails=3 fail_timeout=10s`), short connect timeouts, retries to the next server only for errors before a response and never for non-idempotent requests, upstream keepalive, and rate limits applied here where the real client IP is seen; app servers trust forwarded headers only from the balancer's private IP. Addresses and numbers are defaults when the project has none; no automatic retry of a sent POST and header trust limited to the balancer are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Two app servers behind one Nginx: `least_conn`, passive checks, safe retries, IP trust, TLS on the balancer only |
| Standard | Production: drain procedure, upstream keepalive, SSE/websocket locations, outside check per app server, maintenance page |
| Advanced | SLA: balancer redundancy (floating IP or provider LB), slow-start through weights, per-server metrics |

## Rules

### Minimum — always, never cut

- `least_conn`, not round-robin and not `ip_hash`: long SSE connections and carrier-grade NAT (thousands of Egyptian mobile users on one IP) make the others uneven.
- Each `server` line has `max_fails=3 fail_timeout=10s`; open-source Nginx has passive checks only, so a server is skipped after real failures, not probed.
- `proxy_connect_timeout 2s`; `proxy_next_upstream error timeout http_502 http_503`, `proxy_next_upstream_tries 2`. Nginx does not pass a non-idempotent request (POST, PATCH) to another server once it was sent; never add `non_idempotent`. Clients retry writes with an idempotency key (`backend/reliability/idempotency.md`).
- The balancer overwrites `X-Forwarded-For` and `X-Real-IP` with `$remote_addr` (`devops/nginx-tls.md`) and sets `X-Forwarded-Proto`; each app server's Nginx uses `set_real_ip_from 10.8.0.10` and `real_ip_header X-Forwarded-For`, so its `$remote_addr` is the client and nobody else can set it.
- App servers accept 8080 only from the balancer's private IP (ufw); TLS certificates live only on the balancer (`devops/cert-renewal.md`).
- Rate-limit zones live on the balancer, where one zone sees all traffic; per-server zones would multiply the limit by the server count.

### Standard — adds

- `keepalive 32` in the upstream with `proxy_http_version 1.1` and the `Connection` map from `devops/nginx-tls.md`, so the balancer reuses connections instead of opening one per request.
- Drain before maintenance: mark the server `down`, `nginx -t && nginx -s reload`, wait until its access log is idle (SSE clients reconnect elsewhere), then reboot; remove `down` and reload when its `/ready` passes.
- `worker_shutdown_timeout 30s` so a reload does not keep old workers alive for hours on open SSE connections; clients resume with `Last-Event-ID` (`backend/api/realtime-sse.md`).
- SSE location: `proxy_buffering off`, `proxy_read_timeout 3600s`; websockets as in `devops/nginx-tls.md`.
- The outside uptime check probes each app server's `/ready` through a per-server path on the balancer (`/__health/app1`, basic-auth or allowlisted), not only the public site, so a dead server is noticed while the other carries the load.
- `error_page 502 503 504 /maintenance.html` served by the balancer with status `503` and `Retry-After`, never a bare Nginx error.

### Advanced — adds

- Two balancers sharing a floating IP (keepalived) or a provider load balancer in front of them.
- Slow start: a server returning from maintenance enters with `weight=1` for 10 minutes while the others carry `weight=5`, then the weight is raised.
- Per-upstream response time logged (`$upstream_addr $upstream_response_time`) and graphed per server.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `GET /orders` to `app1`, connection refused (process restarting) | Retried on `app2` within the same request; the user sees nothing |
| `POST /orders` sent to `app1`, which times out before answering | Not retried (non-idempotent, already sent); the gateway timeout is answered as `503` with `Retry-After` by the `error_page` rule; the client retries with the same `Idempotency-Key` and gets the original result |
| `app2` powered off | After 3 failures within 10 s it is skipped for 10 s at a time; traffic goes to `app1`; the per-server check alerts |
| Attacker sends `X-Forwarded-For: 10.8.0.10` to the public site | The balancer overwrites the header with the real peer; app servers never see the forged value |
| Attacker finds `app1`'s public IP and hits 8080 | ufw allows 8080 only from `10.8.0.10`; the port is closed from outside |
| Rate limit of 20 r/s per IP with two app servers | Enforced once on the balancer, so it is 20 r/s total, not 40 |
| Data at 100×: 5,000 requests/s | Upstream keepalive and `ssl_session_cache shared:SSL:10m` keep CPU low; `worker_connections 4096` and `LimitNOFILE=65536` on the balancer; above 70% sustained CPU move to a bigger balancer or a provider LB |
| Twice / parallel: balancer reload while 2,000 SSE streams are open | New workers take new requests; old workers close streams after 30 s; clients reconnect and resume from their last event id |
| Both app servers down | The balancer serves `maintenance.html` with `503` and `Retry-After: 60`; the uptime alert fires |
| Server returns from a reboot with a cold cache | Slow start through weights (Advanced); at Standard it simply rejoins and `least_conn` limits how much it gets while slow |

## Example — Standard, balancer and app-server Nginx

```nginx
upstream AppServers {
    least_conn;
    server 10.8.0.11:8080 max_fails=3 fail_timeout=10s;
    server 10.8.0.12:8080 max_fails=3 fail_timeout=10s;
    keepalive 32;
}

server {
    listen 443 ssl http2;
    server_name example.com;
    ssl_certificate /etc/letsencrypt/live/example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/example.com/privkey.pem;
    ssl_session_cache shared:SSL:10m;

    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $ConnectionUpgrade;
    proxy_connect_timeout 2s;
    proxy_read_timeout 60s;
    proxy_next_upstream error timeout http_502 http_503;
    proxy_next_upstream_tries 2;
    proxy_next_upstream_timeout 10s;

    error_page 502 503 504 =503 /maintenance.html;
    location = /maintenance.html { root /var/www/maintenance; add_header Retry-After 60 always; internal; }

    location /api/ {
        limit_req zone=Api burst=40 nodelay;
        proxy_pass http://AppServers;
    }

    location /api/v1/events {
        proxy_buffering off;
        proxy_read_timeout 3600s;
        proxy_pass http://AppServers;
    }

    location / { proxy_pass http://AppServers; }
}
```

```nginx
server {
    listen 10.8.0.11:8080;
    set_real_ip_from 10.8.0.10;
    real_ip_header X-Forwarded-For;
    location / {
        proxy_pass http://App;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $http_x_forwarded_proto;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $ConnectionUpgrade;
        proxy_buffering off;
        proxy_read_timeout 3600s;
    }
}
```

The `limit_req_zone`, `map $http_upgrade $ConnectionUpgrade` and the auth and upload locations come from `devops/nginx-tls.md` and live on the balancer. The second block is on each app server (its own private IP); `App` is the local blue/green upstream that includes `/etc/nginx/app-live/live.inc`, so deploys on each server stay local and need no balancer change. `error_page` turns the internal redirect into a `GET`, so a failed `POST` still gets the static page. `worker_shutdown_timeout 30s;` goes in the main context of the balancer's `nginx.conf`. Other stacks: HAProxy gives active health checks for free and is fine when the client prefers it; keep the same retry and header rules.

## Verify

- [ ] `[M]` `systemctl stop nginx` on `app1`: a `curl` loop on `/health` through the balancer shows no failures.
- [ ] `[M]` A `POST` to an endpoint that sleeps past the timeout on `app1` reaches only `app1` (check both access logs); it is not repeated on `app2`.
- [ ] `[M]` `curl -H 'X-Forwarded-For: 1.2.3.4'` shows the real IP in the app's log; `nc -zv <app1 public IP> 8080` fails.
- [ ] `[S]` Draining `app1` with `down` and reload ends its traffic within 30 s without errors for clients.
- [ ] `[S]` Stopping both app servers returns `503` with `Retry-After`.
- [ ] `[A]` Killing the active balancer moves the floating IP within 10 s.

## Pitfalls

- **`proxy_next_upstream … non_idempotent`** → duplicated orders and payments → never; idempotency keys instead.
- **Rate limits on each app server** → limit multiplied by server count → on the balancer.
- **`ip_hash` for "stickiness"** → one NAT'ed carrier IP pins thousands of users to one box → stateless app, `least_conn`.
- **Trusting `X-Forwarded-For` from any address on app servers** → forged client IPs → `set_real_ip_from` the balancer only.

## Related

`devops/scaling-out-multi-server.md` · `devops/nginx-tls.md` · `devops/deploy-zero-downtime.md` · `backend/reliability/idempotency.md` · `backend/api/realtime-sse.md` · `devops/cert-renewal.md`
