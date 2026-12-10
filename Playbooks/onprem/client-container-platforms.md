# Container platforms (Docker, Kubernetes, OpenShift)

- **Situation:** "the client's IT only runs Kubernetes", "OpenShift is mandatory", "give us a Helm chart", a private registry in an air-gapped data centre, a security team demanding non-root and read-only filesystems, "where do the migrations run in a cluster?".
- **Skip when:** the client accepts our systemd install (the default, `onprem/release-bundle-installer.md`); a single VPS where Docker was only asked for (`devops/docker-when-client-asks.md`).
- **Decision:** the same release produces an OCI image and a Helm chart as extra artifacts: the image is built from the release's compiled binaries (no rebuild from source), runs non-root with a read-only root filesystem, and carries no secret; the chart runs the app against an external PostgreSQL, runs migrations as a pre-upgrade Job, and takes secrets, including the license file, as Kubernetes Secrets. For air-gapped registries we also ship the image as a tarball. The container is a packaging of the release, never a second code path: versions, manifest and signature stay the same. Image rules not repeated here are in `devops/docker-when-client-asks.md`; the client's platform team owns the cluster.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Client wants plain Docker: image from the release, non-root, data volume, external Postgres |
| Standard | Kubernetes or OpenShift: Helm chart, migration Job, Secrets, probes, resource limits, image tarball for their registry |
| Advanced | Regulated platform: signed image and chart, SBOM, NetworkPolicy, arbitrary-UID OpenShift SCC `restricted-v2`, multi-replica HA |

## Rules

### Minimum — always, never cut

- The image is built in the release job from `bin/`, `assets/` and `migrations/` already in the verified tarball (`FROM gcr.io/distroless/cc-debian12:nonroot` or `debian:12-slim` with `USER 10001`); no `bun install`, no source in the image.
- Image tag is the release version plus the digest in the chart (`1.8.2@sha256:...`); `latest` is never published.
- Non-root, `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false`, `capabilities.drop: [ALL]`, `seccompProfile: RuntimeDefault`; writable paths only `/tmp` and the data mount, both explicit volumes.
- PostgreSQL is external (the client's managed or own instance), reached from `config.toml` plus `secrets/db.app.pass` (the migration Job uses `secrets/db.migrator.pass`) from the Secret; no database inside the chart.
- No secret, license or customer data in an image layer; the same version is the same image for every client; a client-specific build uses build metadata (`4.2.1+acme.1`) and its own image tag (`onprem/single-codebase-deploy-modes.md`).
- State lives in the database and `/var/lib/<product>` volume (uploads, exports); a pod can be killed at any moment without data loss.

### Standard — adds

- Chart layout: `Deployment` (api), `Deployment` (worker), `Service`, `Ingress` (or an OpenShift `Route` switch), `ServiceAccount`, `ConfigMap` for bootstrap values only, `Secret` references, `PersistentVolumeClaim`, `Job` for migrations.
- Migrations run as a Helm `pre-install,pre-upgrade` hook Job using the same image and `<product>ctl migrate`; the app pods start only after it succeeds, and the Job takes the advisory lock so parallel runs are safe (`onprem/upgrade-migrations-rollback.md`).
- Secrets: `<product>-secrets`, mounted as the `/etc/<product>/secrets/` directory (`session.key`, `encryption.key`, `db.app.pass`, `db.migrator.pass`, `instance.key`, `0600`), and `<product>-license` holding the signed license file; the license lives in the `Licenses` table, so an init step runs `<product>ctl license install` from that Secret and the file is not mounted for the app. The chart never creates real values, `existingSecret` is mandatory in production values.
- Config stays in `SystemSettings`; the ConfigMap holds `config.toml` only, found through the one env var `PRODUCT_CONFIG` (`architecture/configuration-strategy.md`).
- Probes: `startupProbe` on `/healthz` (migrations may delay start), `readinessProbe` on `/readyz` (database reachable), `livenessProbe` on `/healthz` with a lenient period; `terminationGracePeriodSeconds: 30` with graceful shutdown (`quality/reliability/graceful-shutdown.md`).
- Requests and limits are set (defaults: api `250m` CPU and `512Mi`, limit `1Gi`); `PodDisruptionBudget` when replicas are above 1.
- Uploads on a `ReadWriteMany` volume or object storage when replicas are above 1; otherwise one replica with `strategy: Recreate`.
- Air-gapped: release ships `<product>-<version>-image.tar` (from `docker save`, with `.sha256` and signature) and a chart `.tgz`; the client loads and retags into their registry (`docker load`, `skopeo copy`), and `values.yaml` takes `image.repository` so no `docker.io` pull occurs (`onprem/air-gapped-offline.md`).
- OpenShift: no hard-coded `runAsUser` (the platform assigns a UID from the project range), files group-writable for GID 0, a `Route` template, and the chart tested on the `restricted-v2` SCC.

### Advanced — adds

- Image and chart signed with cosign and verified by the client's admission policy; SBOM attached to the release.
- `NetworkPolicy` allowing only ingress controller to api, and api to Postgres; no other egress unless `Network.Mode` is `Online`.
- Several replicas: sessions in the database, background jobs claimed with `FOR UPDATE SKIP LOCKED`, only one replica runs scheduled jobs through a lease row.

## Edge cases

| Case | Expected behaviour |
|---|---|
| OpenShift starts the pod with UID 1000730000 | Works: no file needs a fixed owner, writable dirs are GID 0 group-writable |
| Migration Job fails | `helm upgrade` fails, old pods keep running the old version; the Job logs the failing migration; the database transaction rolled back |
| Two `helm upgrade` at once | Helm's release lock and the migration advisory lock: one waits or fails, never two migrators |
| Rootfs write attempted by a library | Fails fast at startup under test CI with `readOnlyRootFilesystem`; fixed by pointing the path at `/tmp` |
| License Secret missing | App starts in the unlicensed state defined by `onprem/license-enforcement.md`, readiness stays true so the cluster does not loop |
| Data at 100×: 50 replicas of the chart across the client's sites | Same image digest everywhere for one version; version drift visible per site (`onprem/fleet-version-tracking.md`); no per-site rebuild (a client-specific build is its own tag) |
| Twice / parallel: two replicas run the nightly job | Lease row `ScheduledJobLeases` unique on job name; the second skips |
| Registry unreachable during a node drain | Image already in the client's registry by digest; pull policy `IfNotPresent` |

## Example — Standard, Helm values and Job

```yaml
image:
  repository: registry.client.local/acme/acme
  tag: "1.8.2"
  digest: "sha256:<digest>"
podSecurityContext:
  runAsNonRoot: true
  seccompProfile: { type: RuntimeDefault }
securityContext:
  readOnlyRootFilesystem: true
  allowPrivilegeEscalation: false
  capabilities: { drop: [ALL] }
secrets:
  existingSecret: acme-secrets
license:
  existingSecret: acme-license
  initCommand: ["/app/acmectl", "license", "install"]
migrations:
  hook: pre-install,pre-upgrade
  command: ["/app/acmectl", "migrate"]
resources:
  requests: { cpu: 250m, memory: 512Mi }
  limits: { memory: 1Gi }
```

Other stacks: Docker Compose for a single host is `devops/docker-when-client-asks.md`; Podman uses the same image.

## Verify

- [ ] `[M]` `docker run --read-only --user 10001 --cap-drop ALL` the image against a test Postgres: it starts and serves `/healthz`.
- [ ] `[M]` `docker history` and a `grep` over layers find no license, key or `.env`.
- [ ] `[S]` `helm template` then `kubectl apply --dry-run=server`; `helm upgrade` with a failing migration leaves the old pods running.
- [ ] `[S]` on OpenShift `restricted-v2` the pods start without a custom SCC; `docker load` of the tarball into a local registry then `helm install` pulls only from it.
- [ ] `[A]` `cosign verify` on the image passes; the NetworkPolicy blocks an unlisted egress.

## Pitfalls

- **Building the image from source separately** → the container and the tarball differ, and the signature means nothing → the Dockerfile only copies verified release files.
- **Migrations inside app startup with replicas > 1** → parallel migrators corrupt or deadlock → a single hook Job with an advisory lock.
- **`runAsUser: 1000` in the chart** → OpenShift rejects the pod under `restricted-v2` → leave the UID to the platform and use group permissions.
- **License baked into the image or ConfigMap** → leaks to other clients and the registry → a Secret mounted per client.
- **Postgres in the chart for "convenience"** → clients lose data on a chart delete → external only.

## Related

`devops/docker-when-client-asks.md` · `onprem/release-bundle-installer.md` · `onprem/air-gapped-offline.md` · `onprem/upgrade-migrations-rollback.md` · `onprem/license-file-activation.md` · `onprem/supported-environments.md` · `devops/migrations-in-deploy.md`
