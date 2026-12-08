# Docker when the client asks for it

- **Situation:** "the client's IT wants everything in Docker", a tender that requires containers, "give us a Dockerfile and compose file", a server where ports opened by Docker ignore ufw, the disk full of images and container logs, `docker compose down -v` deleted the database, the image contains `.env`.
- **Skip when:** nobody asked: the default is Bun under systemd with no Docker (`devops/process-manager-systemd.md`); the client runs Kubernetes or a container platform (hand over the image and these image rules; their platform owns the rest).
- **Decision:** CI builds one image per commit from a pinned base, running as the non-root `bun` user with no secrets in any layer, and pushes it to a private registry tagged with the git SHA; on the VPS the containers are started by the same systemd template units and blue/green script as without Docker (`app@3000`/`app@3001`, image pinned by digest), published on `127.0.0.1` only, read-only with all capabilities dropped; Postgres and Nginx stay on the host unless the client insists, Docker's logs are capped in `daemon.json`, and `deploy` is never in the `docker` group.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Client mandates containers: non-root image, `.dockerignore`, ports on `127.0.0.1`, log caps, image by SHA, data outside containers |
| Standard | Production: CI-built image in a private registry, digest pinning, systemd-supervised blue/green containers, read-only rootfs, image prune, engine upgrades in a window |
| Advanced | Client's own platform or regulated: signed images, vulnerability scan gate, SBOM, rootless Docker or Podman |

## Rules

### Minimum — always, never cut

- Every published port is `127.0.0.1:<host>:<container>`. Docker writes its own iptables rules, so `-p 3000:3000` is reachable from the internet even with `ufw deny` (`devops/vps-setup.md`).
- Being in the `docker` group equals root. `deploy` gets passwordless sudo for one root-owned script (`/usr/local/bin/deploy-docker`) that validates its SHA argument, nothing else.
- `.dockerignore` lists `.env*`, `.git`, `node_modules`, test data; secrets reach the container only at run time (`--env-file /etc/app/app.env`), never `ENV`, `ARG` or a `COPY` of a secret (`security/secrets.md`).
- The runtime stage runs as `USER bun` from a pinned base (`oven/bun:1.2.0-slim`, the same version as `devops/bun-production.md`), contains only `dist/`, `package.json` and production `node_modules`.
- Persistent data lives on the host: Postgres on the host (`devops/postgres-ops.md`), uploads bind-mounted from `/srv/app/shared`. Nothing that matters lives only in a container's writable layer or an anonymous volume.
- `/etc/docker/daemon.json` caps logs (`json-file`, `max-size 10m`, `max-file 5`); without it a chatty container fills the disk.
- Tags are git SHAs; `latest` is never deployed.

### Standard — adds

- CI builds and pushes `ghcr.io/<org>/<app>:<sha>`; the server pulls with a read-only registry token. The deploy script resolves the tag to its digest after `docker pull` and runs that digest, so a re-pushed tag cannot change a running release.
- systemd remains the supervisor: `app@.service` runs `docker run --rm` in the foreground with `--read-only`, `--tmpfs /tmp`, `--cap-drop ALL`, `--security-opt no-new-privileges`, `--memory`, `--pids-limit`; restart limits and `OnFailure` alerts work as without Docker.
- Docker engine packages are held (`apt-mark hold docker-ce docker-ce-cli containerd.io`) and upgraded in the announced window: the app units `Require` `docker.service`, so an engine restart restarts them too (seconds of `502`). `live-restore` does not help here, because systemd supervises the foreground `docker run` client.
- Migrations run as a one-off container of the new image before the switch, under the deploy lock (`devops/migrations-in-deploy.md`).
- Weekly prune of images older than 30 days that no slot uses; the last 5 release images stay for rollback.
- The env file for Docker has no quotes around values: `--env-file` passes quotes literally, unlike systemd.

### Advanced — adds

- Image scanned (Trivy or the registry's scanner) in CI; a critical CVE with a fix blocks the deploy.
- Images signed (cosign) and verified before run; SBOM attached to the release.
- Rootless Docker or Podman when the client's policy forbids a root daemon.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Someone runs a container with `-p 5432:5432` "for a quick look" | Exposed to the internet despite ufw; forbidden by rule, and the weekly `ss -ltn` check alerts on any listener outside `127.0.0.1`, 80, 443 and 22 |
| `docker compose down -v` on a Postgres-in-Docker setup | Named volume deleted; that is why Postgres lives on the host, or, if the client insists, its volume is `external: true` and backed up like any database (`devops/backups-restore.md`) |
| A value in `app.env` written as `SMTP_FROM="Shop <no-reply@x.com>"` | systemd strips the quotes, Docker keeps them; the Docker env file is written without quotes and checked at boot by the env schema |
| Attacker gets code execution in the app container | Non-root `bun` user, read-only root, no capabilities, no Docker socket mounted, only `/srv/app/shared` bind-mounted; the database role it holds has no superuser or DDL rights |
| `deploy` key leaked | It can run only `deploy-docker <40-hex sha>`, which pulls and runs our own registry's image; no `docker run` of arbitrary images |
| Docker engine restarted (upgrade or crash) | `app@` units are stopped and started with it (`Requires=docker.service`), a few seconds of `502`; engine packages are held so this happens only in the window, and `Restart=on-failure` covers a crash |
| Data at 100×: 200 deploys a month, each image 300 MB | Weekly prune keeps the last 5 used images; layer reuse (dependencies in an earlier layer than `dist/`) keeps pulls to the changed layers only |
| Twice / parallel: two deploys of different SHAs at once | `deploy-docker` takes `flock /var/lock/app-deploy.lock`; the second exits, the first finishes its switch |
| Container logs at 100 MB/minute in a bug loop | `max-size 10m` × `max-file 5` caps each container at 50 MB; the app still logs JSON to stdout, collected by `docker logs` or the log shipper |
| Base image tag `1.2-slim` silently moves to a new patch | Pinned to `1.2.0-slim` (and by digest at Standard), so rebuilds are reproducible |

## Example — Standard, Dockerfile, unit and daemon config

```dockerfile
FROM oven/bun:1.2.0 AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build && rm -rf node_modules && bun install --frozen-lockfile --production

FROM oven/bun:1.2.0-slim
WORKDIR /app
COPY --from=build --chown=bun:bun /app/dist ./dist
COPY --from=build --chown=bun:bun /app/node_modules ./node_modules
COPY --from=build --chown=bun:bun /app/package.json ./package.json
COPY --from=build --chown=bun:bun /app/drizzle ./drizzle
USER bun
EXPOSE 3000
CMD ["bun", "run", "dist/server.js"]
```

```ini
[Unit]
Description=App container on port %i
After=docker.service network-online.target
Requires=docker.service
StartLimitIntervalSec=60
StartLimitBurst=5
OnFailure=notify-failure@%n.service

[Service]
EnvironmentFile=/srv/app/slots/%i.image
ExecStartPre=-/usr/bin/docker rm -f app-%i
ExecStart=/usr/bin/docker run --rm --name app-%i --env-file /etc/app/app.env -e PORT=3000 -p 127.0.0.1:%i:3000 --add-host host.docker.internal:host-gateway --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges --memory 512m --pids-limit 256 -v /srv/app/shared:/srv/app/shared ${Image}
ExecStop=/usr/bin/docker stop -t 30 app-%i
Restart=on-failure
TimeoutStopSec=40

[Install]
WantedBy=multi-user.target
```

```json
{ "log-driver": "json-file", "log-opts": { "max-size": "10m", "max-file": "5" } }
```

`deploy-docker <sha>` (root-owned, `flock`ed, SHA checked against `^[0-9a-f]{40}$`) runs `docker pull ghcr.io/acme/app:<sha>`, reads the digest with `docker image inspect --format '{{index .RepoDigests 0}}'`, writes `Image=<digest>` to `/srv/app/slots/<idle>.image`, runs the migration container, then follows the same restart, health check, Nginx switch and rollback steps as `devops/deploy-zero-downtime.md`. The app reaches host Postgres at `host.docker.internal`, so Postgres also listens on the Docker bridge address (`172.17.0.1`) and starts after Docker (a `postgresql@17-main.service.d` drop-in with `After=docker.service`; otherwise the bridge address does not exist yet and Postgres skips it with a warning), `pg_hba.conf` allows only `172.17.0.0/16` with `scram-sha-256`, and ufw gets `ufw allow from 172.17.0.0/16 to any port 5432 proto tcp` (container-to-host traffic passes the host's INPUT rules); 5432 stays closed to the internet because nothing publishes it. Other stacks: a client who operates Compose themselves gets a `compose.yaml` with the same flags (`read_only`, `cap_drop`, `ports: ["127.0.0.1:3000:3000"]`, `mem_limit`) and `restart: unless-stopped`.

## Verify

- [ ] `[M]` From outside, `nmap -p 1-65535 <host>` shows only 22, 80, 443.
- [ ] `[M]` `docker history --no-trunc <image> | grep -iE 'secret|password|token|\.env'` and `docker run --rm <image> ls -a /app` show no `.env`.
- [ ] `[M]` `docker run --rm <image> id -u` prints a non-zero uid; `id deploy` shows no `docker` group.
- [ ] `[S]` `systemctl restart docker` (staging): the app units restart with it and answer again within 30 s; `apt-mark showhold` lists the engine packages.
- [ ] `[S]` Re-pushing a tag does not change the digest in `/srv/app/slots/*.image`.
- [ ] `[A]` A known-vulnerable base image fails the CI scan.

## Pitfalls

- **`ports: "3000:3000"`** → public port, ufw bypassed → `127.0.0.1:` prefix.
- **`deploy` in the `docker` group** → a leaked CI key is root → one sudo-allowed script.
- **Database in a container with an anonymous volume** → data lost on recreate → host Postgres or an external named volume with backups.
- **`latest` tag in production** → unknown version running, no rollback target → SHA tag pinned by digest.

## Related

`devops/process-manager-systemd.md` · `devops/deploy-zero-downtime.md` · `devops/vps-setup.md` · `devops/bun-production.md` · `security/secrets.md` · `security/dependency-supply-chain.md`
