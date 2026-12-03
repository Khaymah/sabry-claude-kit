# Backup security

- **Situation:** "what if a hacker gets the server, can they delete the backups too?", ransomware, a leaked bucket key, who holds the decryption key, a developer asks for "yesterday's backup" to debug, restoring one client's data, a client's security questionnaire about backup encryption and access, old unencrypted dumps lying around.
- **Skip when:** nothing is backed up yet: start with `devops/backups-restore.md` (schedule, WAL, retention, restore drill). Point-in-time recovery mechanics: `devops/postgres-pitr.md`. This file is about who can read, change or delete backups.
- **Decision:** backups are treated as production data with stricter access: the server holds only the age public key and a write-and-list credential, the bucket lives in another provider account with versioning and object lock so neither a compromised server nor one admin can erase or rewrite recent history, the private key is held by two named people offline, and a restore happens only into an isolated environment that cannot send messages and is destroyed afterwards. Lock periods and names are defaults when the project has none; client-side encryption, no delete or read from the server, and isolated restores stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any backup: encrypted before upload, write-only credential, private key off the server, bucket in a separate account, no copies on laptops |
| Standard | Paying clients: object lock, alerts on bucket access and policy changes, key custody by two people, isolated restore environment, manifest of backups |
| Advanced | Ransomware is a stated risk, money at volume, or an audit: compliance-mode lock, second copy at another provider under different people, quarterly access review |

## Rules

### Minimum — always, never cut

- Encrypt on the server before upload (`age -r` with the public key); the private key never sits on the production server (`devops/backups-restore.md`).
- The backup credential can put and list objects only: no read, no delete, no policy change. A root shell on the VPS then cannot read old backups or delete them.
- The bucket is in another provider account than the VPS; that account has its own strong password and 2FA, and its root login is not used day to day.
- The dump runs as a least-privilege backup role (`app_backup` in `security/least-privilege-db-roles.md`), never as the app role and never with the password on the command line.
- Backup files are never copied to laptops, email, chat or shared drives. A developer who needs production-like data gets a masked copy (`backend/data/data-masking-nonprod.md`).
- Restores for drills, debugging or recovery go to a scratch machine or database with outbound email, SMS, webhooks and payment calls disabled (`devops/staging-environment.md`), and are deleted the same day.
- Encrypted `SecretValue` columns stay encrypted in backups; the env files and master keys are not in the database backup and are kept in the owner's password manager (`devops/disaster-recovery-drill.md`).

### Standard — adds

- Versioning plus object lock with a default retention (30 days by default) on the bucket, so an object cannot be deleted or overwritten before then, even with the account's keys. Lifecycle rules expire objects after retention.
- A manifest (file name, size, SHA-256 of the encrypted file, UTC time) is sent with each backup to a second place (the heartbeat service or an email), so a planted "latest" file is noticed.
- The private key: two named holders, each with it in a password manager, plus one offline copy (printed or on an encrypted USB in a safe). The monthly drill decrypts with it, which proves it still works.
- Alerts from the storage account: login from a new IP or country, policy or lifecycle change, any delete attempt, object lock configuration change.
- A leaver who held the private key or the storage account: the key pair is replaced and the account's credentials rotated the same day (`security/secret-rotation-runbook.md`); old backups stay decryptable only with the old key, kept by the remaining holder until those backups expire.
- Restoring a single tenant's data: restore to scratch, export only that tenant's rows by `TenantId`, review, then apply to production through a script that sets `TenantId` from the target tenant, never a raw import.

### Advanced — adds

- Compliance-mode lock (nobody, including the account root, can shorten it) for the lock period; governance mode is used only where the owner accepts that an admin can override it.
- A second copy at another provider, written by a separate credential and administered by a different person, so no single person or key can destroy both.
- Quarterly review of who can access each storage account and key, recorded.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker has root on the VPS and finds the backup credential | Can upload junk and list names, cannot read, delete or overwrite; existing backups are locked; credential rotated after recovery |
| Ransomware encrypts the server and uploads a fake "latest" backup | Recovery picks the newest backup from before the compromise time whose SHA-256 matches the manifest copy kept elsewhere; the fake is ignored |
| Storage account key with admin rights leaked | Object lock stops deletion of locked objects; rotate the key, check the access log for reads, and treat any read as a personal-data incident (`security/breach-response-runbook.md`) |
| A developer asks for last night's backup to reproduce a bug | Refused; a masked copy is produced by the masking run, and the request is logged |
| A customer's deletion request; their data sits in locked backups | Live data deleted now; backups expire by retention and cannot be edited; a restore re-applies the deletion log before going live (`backend/data/data-retention.md`) |
| Tenant A asks to restore their projects from three days ago | Restored to scratch; only rows with A's `TenantId` exported; re-imported under A; another tenant's rows can never be part of that import |
| Restore drill database sends password-reset emails to real users | Cannot happen: the scratch environment has outbound providers disabled by config and a boot guard |
| Old unencrypted `.sql` dumps found in `/root` and a developer's Downloads | Deleted and the deletion recorded; if anyone outside the access list could have copied them, handled as an incident |
| 100×: 500 GB database, an hourly WAL stream | Encryption streams (`pg_dump | age | rclone rcat`) so no plaintext copy lands on disk; WAL archives use the tool's own encryption with its key held like the age key; the lock covers WAL objects too |
| Twice / parallel: two restore drills, or a drill during a real recovery | Each restore uses its own `mktemp -d` and database name; a `flock` per environment stops two restores into the same target |
| Object lock set to 30 days but a backup policy promises one year | The longer retention is kept by lifecycle; the lock period covers the window most likely to be attacked, and both numbers are in the runbook |

## Example — Standard, S3-compatible bucket and Bash

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": ["s3:PutObject"], "Resource": "arn:aws:s3:::app-backups/*" },
    { "Effect": "Allow", "Action": ["s3:ListBucket"], "Resource": "arn:aws:s3:::app-backups" }
  ]
}
```

```bash
aws s3api put-bucket-versioning --bucket app-backups --versioning-configuration Status=Enabled
aws s3api put-object-lock-configuration --bucket app-backups \
  --object-lock-configuration '{"ObjectLockEnabled":"Enabled","Rule":{"DefaultRetention":{"Mode":"COMPLIANCE","Days":30}}}'
```

```bash
set -euo pipefail
umask 077
Stamp=$(date -u +%Y%m%dT%H%M%SZ)
Name="app-$Stamp.dump.age"
Fifo="/run/backup/$Name.fifo"
mkfifo "$Fifo"
sha256sum < "$Fifo" | cut -d' ' -f1 > "/run/backup/$Name.sha256" &
HashPid=$!
pg_dump -Fc --no-owner -U app_backup app | age -r "$(cat /etc/app/backup.pub)" | tee "$Fifo" \
  | rclone rcat --s3-no-check-bucket --s3-no-head "backup:app-backups/daily/$Name"
wait "$HashPid"
Sum=$(cat "/run/backup/$Name.sha256")
curl -fsS -m 10 --retry 3 --data-urlencode "name=$Name" --data-urlencode "sha256=$Sum" "$(cat /etc/app/heartbeat.url)" >/dev/null
rm -f "/run/backup/$Name.sha256" "$Fifo"
```

The policy is the whole of what the backup user may do; there is no `GetObject` and no `DeleteObject`. Object lock needs versioning; on AWS it can be enabled on an existing bucket, other S3-compatible providers (Backblaze B2, Wasabi and others) support it differently, so confirm for the provider in use. This streaming variant suits large databases; the size floor and `pg_restore --list` check from `devops/backups-restore.md` then move to the monthly restore drill, which also compares the downloaded file's SHA-256 with the manifest. `/run/backup` is a `700` directory owned by the backup user; the FIFO lets `sha256sum` hash the same encrypted stream that is uploaded (a `tee >(…)` inside a pipeline leaves no `$!` to wait for), and the hash is of the encrypted bytes, so it can be checked without the private key. With a put-only credential rclone must skip its bucket check and post-upload `HEAD` (`--s3-no-check-bucket`, `--s3-no-head`); object-lock buckets also require an integrity checksum on uploads, so prove one real upload with your rclone version and provider before relying on it.

Other stacks: pgBackRest and wal-g encrypt repositories with their own key (`repo1-cipher-type`, `WALG_LIBSODIUM_KEY`); hold that key like the age private key, never only on the server.

## Verify

- [ ] `[M]` With the server's backup credential, `rclone cat` and `rclone delete` on an existing backup both fail.
- [ ] `[M]` No private key file exists on the production server (`find / -name "*.key"` reviewed, `age` identities absent).
- [ ] `[S]` Deleting a backup object with the storage admin key fails while it is within the lock period.
- [ ] `[S]` The drill decrypts with a key fetched from a holder's password manager and the SHA-256 matches the manifest.
- [ ] `[S]` A policy change on the bucket produces an alert within minutes.
- [ ] `[A]` The second copy exists at another provider and the review record for this quarter is filed.

## Pitfalls

- **Backup credential with full S3 rights "to prune old files"** → whoever owns the server deletes every backup → lifecycle rules prune, the server only writes.
- **Private key next to the public key on the server** → encryption protects nothing against the attacker who has the server → keys held by people, off the server.
- **Restoring "latest" blindly after an attack** → the attacker's planted file comes back → choose by time and manifest.
- **Production dump shared for debugging** → personal data on a laptop forever → masked copy.

## Related

`devops/backups-restore.md` · `devops/postgres-pitr.md` · `devops/disaster-recovery-drill.md` · `backend/data/data-masking-nonprod.md` · `security/least-privilege-db-roles.md` · `security/secret-rotation-runbook.md` · `backend/data/data-retention.md`
