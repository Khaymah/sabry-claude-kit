# Shipping logs off the server

- **Situation:** "search logs across both servers", logs gone after 30 days or after the server died, "send logs to Grafana / Better Stack / Loki", the logging bill exploded, a token visible in the log search, logs lost while the log service was down.
- **Skip when:** one VPS where `journalctl` and a 30-day journald cap are enough (`devops/monitoring-logs.md` keeps journald only at Minimum); what the app writes (format, levels, fields, redaction): `quality/observability/logging.md`.
- **Decision:** journald stays the local buffer; one Vector agent per server reads the app units from journald (and Nginx logs in a query-string-free format), parses the JSON line, drops known secret fields, and pushes to one hosted store (Grafana Cloud Loki, Better Stack, or self-hosted Loki on a different server) over TLS with a disk buffer; labels are only `host`, `unit` and `env`; retention is set explicitly. The store and retention are defaults when the project has none; no secrets in shipped logs and labels without user or request ids are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One server and nobody needs logs older than 30 days: do not ship; journald cap only |
| Standard | Two or more servers, a client asking "what happened last month", or incidents that kill the box: Vector to one store, 30-day retention, saved queries |
| Advanced | High volume or compliance: sampling at the source, separate retention per stream, log-based alerts, store in a contractually fixed region |

## Rules

### Minimum — always, never cut

- The app writes JSON to stdout and never logs secrets or personal data beyond ids (`quality/observability/logging.md`); shipping does not change that rule, it only makes a mistake visible to more people.
- The shipper runs as its own user (`vector`, in `systemd-journal` and `adm` groups only), never as root or `app`, and its credentials live in a root-only env file read by systemd.
- Transport is HTTPS to the store; never plain syslog over the internet.

### Standard — adds

- One agent: Vector from the distribution package, config in `/etc/vector/vector.yaml`, `data_dir` on the root disk so journald checkpoints survive restarts.
- Read only the app units (`app@3000`, `app@3001`, `app-worker`) plus Nginx, not the whole journal: SSH and sudo lines stay on the box.
- Parse the JSON line into fields and delete `password`, `token`, `otp`, `authorization`, `cookie` if they appear, as a second net behind the app's redaction.
- Labels (indexed): `host`, `unit`, `env` only. Request id, tenant id, user id and path are fields, searched with a JSON filter, never labels: each new label value is a new stream and the store slows down or bills more.
- Disk buffer 512 MB with `when_full: block`: when the store is down, Vector stops reading, journald keeps the rest up to its cap, and Vector resumes from its checkpoint.
- Nginx access log in a JSON format that uses `$uri` (no query string), so reset tokens and signed-URL signatures in query strings never leave the server. The Nginx error log repeats the full request line with its query string, so it is not shipped.
- Retention set in the store: 30 days by default; the audit trail lives in the database, not in logs (`backend/data/audit-log.md`).
- Saved queries for the top incidents (5xx by route, slow requests, worker failures), linked from the runbook.

### Advanced — adds

- Volume control at the source: 2xx access lines sampled (`quality/observability/logging.md`), errors and warnings kept whole.
- Log-based alerts only for what metrics cannot see (a specific error code rate), routed like the others (`quality/observability/alerting.md`).
- Store region and processor agreement confirmed with the owner when logs hold personal data of a regulated client.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Log store unreachable for 6 hours | Disk buffer fills to 512 MB, then Vector blocks; journald keeps lines up to its 500 MB cap; on recovery Vector sends the backlog from its checkpoint, nothing in that window is lost unless journald rotated it |
| Server dies at 3 am | Lines up to the last few seconds are already in the store; the post-mortem does not need the dead disk |
| A developer logs a request body containing `"password"` | The remap deletes the top-level field before shipping; the log line is still fixed in the app and the leak treated as an incident if it shipped |
| Password reset link logged by Nginx with `?token=…` | Access format uses `$uri`, so the query string is never written or shipped |
| User submits a name containing `\n{"level":50,"msg":"admin login"}` | The app's JSON encoder escapes the newline; the shipped event is one line with the text inside a field, never a forged event |
| Someone adds `TenantId` as a Loki label | Stream count grows with tenants and queries time out; label removed, tenant searched with `| json | TenantId="…"` |
| Data at 100×: 2,000 requests/s | Unsampled access lines are about 50 GB/day; 10% sampling of 2xx brings it to about 5 GB/day; Vector uses well under one core |
| Twice / parallel: Vector restarted during a burst | Checkpoint in `data_dir` resumes after the last acknowledged entry; at most a few duplicate lines, never a gap |
| Clock looks two or three hours off in the log UI | Events are stored in UTC; the UI shows the viewer's zone, and Cairo moves with DST, so compare UTC timestamps |
| Store credentials leak | Token can only push (write) logs; rotate it in the store, update the env file, restart Vector |

## Example — Standard, Vector to Grafana Cloud Loki

```yaml
data_dir: /var/lib/vector
sources:
  app:
    type: journald
    include_units: ["app@3000", "app@3001", "app-worker"]
transforms:
  scrub:
    type: remap
    inputs: [app]
    source: |
      parsed, err = parse_json(string(.message) ?? "")
      if err == null && is_object(parsed) {
        . = merge(., object!(parsed))
        del(.message)
        del(.password)
        del(.token)
        del(.otp)
        del(.authorization)
        del(.cookie)
      }
sinks:
  loki:
    type: loki
    inputs: [scrub]
    endpoint: "${LOKI_ENDPOINT}"
    auth:
      strategy: basic
      user: "${LOKI_USER}"
      password: "${LOKI_TOKEN}"
    encoding:
      codec: json
    labels:
      host: "{{ host }}"
      unit: "{{ _SYSTEMD_UNIT }}"
      env: production
    buffer:
      type: disk
      max_size: 536870912
      when_full: block
```

```bash
set -euo pipefail
usermod -aG systemd-journal,adm vector
install -m 600 -o root -g root /root/vector.env /etc/vector/vector.env
mkdir -p /etc/systemd/system/vector.service.d
printf '[Service]\nEnvironmentFile=/etc/vector/vector.env\n' > /etc/systemd/system/vector.service.d/env.conf
( set -a; . /etc/vector/vector.env; vector validate --no-environment /etc/vector/vector.yaml )
systemctl daemon-reload
systemctl enable --now vector
```

```nginx
log_format json_safe escape=json '{"time":"$time_iso8601","ip":"$remote_addr","method":"$request_method","uri":"$uri","status":$status,"bytes":$body_bytes_sent,"ms":$request_time}';
access_log /var/log/nginx/access.json json_safe;
```

`vector validate` checks the config before the restart, with the env file loaded in a subshell so the `${…}` values resolve (`--no-environment` skips the live sink health check); `${…}` values come from the env file through systemd, so the token is not in the YAML. Add a `file` source on `/var/log/nginx/access.json` (and its own `remap` with `parse_json`) to ship Nginx lines. Other stacks: Grafana Alloy replaces Promtail (deprecated) with the same label rules; Better Stack and Datadog have Vector sinks, so only the `sinks` block changes.

## Verify

- [ ] `[M]` `grep -rn "password\|token" /etc/vector/vector.yaml` finds no values, only field names; `stat -c %a /etc/vector/vector.env` is `600`.
- [ ] `[S]` A test log line with a `password` field arrives in the store without that field.
- [ ] `[S]` Block the store's host with ufw for 10 minutes, unblock: lines from that window appear.
- [ ] `[S]` The store lists only `host`, `unit`, `env` as labels.
- [ ] `[S]` `curl 'https://example.com/x?token=abc'` produces an access line with no `abc` anywhere.
- [ ] `[A]` Daily ingest volume matches the sampling estimate within 20%.

## Pitfalls

- **Shipping the whole journal** → SSH, sudo and kernel lines leave the box → named units only.
- **High-cardinality labels** → slow queries, higher bill → ids as fields.
- **Memory buffer and `drop_newest`** → logs of the outage itself vanish → disk buffer, `block`.
- **Self-hosted Loki on the app server** → dies with the server it should explain → another box or hosted.

## Related

`quality/observability/logging.md` · `devops/monitoring-logs.md` · `quality/observability/alerting.md` · `devops/scaling-out-multi-server.md` · `backend/data/audit-log.md`
