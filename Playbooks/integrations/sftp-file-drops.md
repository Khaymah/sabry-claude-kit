# SFTP file drops (exchanging files with partners)

- **Situation:** "the bank puts the statement on SFTP every morning", an ERP or carrier that only exchanges CSV files, host-to-host payment files, "we processed the same file twice", a file read while it was still uploading, the partner asks for our server's IP to whitelist, the expected file never arrived and nobody noticed.
- **Skip when:** the partner has an API or webhooks (`backend/reliability/outbound-calls.md`), or files are uploaded by people through our UI (`backend/files/uploads.md`). What happens to the file's rows: `backend/files/idempotent-imports.md`; bank formats: `integrations/bank-statement-formats.md`.
- **Decision:** a poller per connection, holding a lease so only one runs, lists the partner's inbox folder, takes only files that are complete (rename convention, done marker, or size unchanged across two listings), streams each to local staging while hashing it, records it once under a unique `(ConnectionId, Sha256)`, hands it to the import as a job, and only then moves it to the partner's archive folder; outbound files are uploaded under a temporary name and renamed when complete. The host key is pinned and credentials are the connection's. Folder names and timings are defaults when the project has none; the agreement with the partner wins; host-key pinning and hash-once processing are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One partner, one daily file in: key auth, pinned host key, hash dedupe, archive after processing |
| Standard | Several tenants and partners: per-connection lease, completeness rule, outbound temp-and-rename, missing-file alerts, PGP |
| Advanced | We host SFTP for partners: chrooted per-tenant accounts on a separate host, malware scan, quotas, key rotation |

## Rules

### Minimum — always, never cut

- Connection details live in `Connections` (`integrations/per-tenant-connections-credentials.md`): host, port, user, folders and the expected host key fingerprint in `Config`; private key, passphrase and PGP keys in `SecretsEnc`.
- Pin the host key: the client verifies the server's key against the stored fingerprint and refuses on mismatch (`SFTP_HOST_KEY_MISMATCH`), never "accept new key" automatically; a legitimate change is entered by an admin after confirming with the partner.
- Key-based auth (Ed25519 where the partner supports it); passwords only when the partner offers nothing else.
- Remote names are untrusted: use only the base name, validate it against the agreed pattern (e.g. `^STMT_\d{8}_\d{3}\.xml$`), and never join a remote name into a local path without that check (`security/path-traversal-zip-slip.md`).
- `FileDrops (Id, TenantId, ConnectionId, Direction, RemoteName, Size, Sha256, Status, ImportId, ReceivedAt, ArchivedAt, Error)` unique `(ConnectionId, Direction, Sha256)`: the same bytes are processed once whatever their name.
- Order of steps: download and hash → insert `FileDrops` → enqueue the import → move the remote file to `archive/`. A crash after any step repeats safely because the hash is already recorded.
- The tenant comes from the connection, never from the file name or content.

### Standard — adds

- Completeness, in the order the partner supports: the partner uploads as `*.tmp` (or `*.part`) and renames; or a marker file (`<name>.done`) follows the data file; or the size and modification time are unchanged across two listings at least one poll interval apart. Never read a file that is still growing.
- Lease per connection: `UPDATE "FileDropPollers" SET "LeaseUntil" = now() + interval '10 minutes', "Holder" = $3 WHERE "ConnectionId" = $1 AND "TenantId" = $2 AND ("LeaseUntil" IS NULL OR "LeaseUntil" < now()) RETURNING`; renewal and release match `"Holder"`, renewal runs before each file and stops the poll if the lease was lost; the SFTP session runs outside any database transaction, so a transaction-scoped advisory lock would hold a transaction open across the network.
- Streaming: download to a staging file through a hash stream with a size cap per connection (default 500 MB) and a free-disk check; never buffer whole files in memory.
- PGP: decrypt and verify the partner's signature with keys from the connection; a file that fails verification is `Rejected` and alerted, never imported. Outbound files are encrypted to the partner's key and signed with ours.
- Outbound: upload as `<name>.tmp`, check the remote size equals the local size, rename to the final name; a name collision on the partner side is an error, never an overwrite.
- Expected-file schedule: `FileDropSchedules (ConnectionId, Pattern, ExpectedBy, Zone, Days)`; a file not received by its deadline (e.g. the statement by 08:00 Africa/Cairo on banking days) alerts once per day.
- Egress: partners whitelist our server's fixed public IP; the IP and any change are part of the connection's documentation (`devops/vps-setup.md`).
- Archive per agreement: rename into `archive/` (preferred), or delete only when the partner asks; if the archive step fails, the file is skipped on the next poll by its hash and the failure alerts.

### Advanced — adds

- When we host SFTP for partners: a separate host or container, OpenSSH `internal-sftp` with `ChrootDirectory` per tenant, no shell, key-only auth, per-account disk quotas, uploads scanned before import (`backend/files/virus-scanning.md`).
- Key rotation with overlap: the new public key added on the partner side before the old one is removed (`security/secret-rotation-runbook.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Partner's host key changed (server rebuilt, or a man in the middle) | Connection refused with `SFTP_HOST_KEY_MISMATCH`, alert; resumes only after an admin enters the confirmed new fingerprint |
| File still uploading: 40 MB at the first listing, 70 MB at the second | Not taken; taken when two listings agree (or the marker appears) |
| The same statement re-uploaded with a new name | Same `Sha256` → recorded as duplicate, archived, not imported again |
| Same name, different content (partner corrected the file) | New hash → processed as a new file; the import's natural keys decide which rows change; finance is notified of a replacement |
| Remote name `../../etc/cron.d/job` or `stmt.xml;rm -rf` | Fails the name pattern → `Rejected` with an alert; nothing written outside staging |
| Zero-byte file or a 3 GB file against a 500 MB cap | `Rejected` with the reason; partner contact notified |
| Archive rename fails after a successful import | Next poll sees the file, matches its hash, skips the import and retries the archive |
| Cross-tenant: tenant A's connection folder contains a file mentioning tenant B's account | Imported for A only, where the account check of the import rejects it (`integrations/bank-statement-formats.md`) |
| Data at 100×: 400 connections, polls every 5 minutes, 3,000 files a day | Polls spread across the interval by connection, 10 SFTP sessions at once at most, one listing per poll, dedupe lookups by the unique hash index |
| Twice / parallel: two workers start the poller for the same connection | The lease update lets one through; even without it, the unique `(ConnectionId, Direction, Sha256)` stops a second import |

## Example — Standard, TypeScript (ssh2-sftp-client)

```ts
export async function PollInbox(TenantId: string, ConnectionId: string) {
  const Holder = crypto.randomUUID()
  const Mine = and(eq(FileDropPollers.ConnectionId, ConnectionId), eq(FileDropPollers.TenantId, TenantId), eq(FileDropPollers.Holder, Holder))
  const [Lease] = await db.update(FileDropPollers).set({ LeaseUntil: sql`now() + interval '10 minutes'`, Holder })
    .where(and(eq(FileDropPollers.ConnectionId, ConnectionId), eq(FileDropPollers.TenantId, TenantId), sql`("LeaseUntil" IS NULL OR "LeaseUntil" < now())`))
    .returning()
  if (!Lease) return
  const Conn = await LoadConnection(TenantId, ConnectionId)
  const Sftp = new SftpClient()
  try {
    await Sftp.connect({
      host: Conn.Config.Host, port: Conn.Config.Port, username: Conn.Config.User, privateKey: Conn.Secrets.PrivateKey, readyTimeout: 15_000,
      hostVerifier: (Key: Buffer) => createHash("sha256").update(Key).digest("base64").replace(/=+$/, "") === Conn.Config.HostKeySha256,
    })
    const Pattern = new RegExp(Conn.Config.NamePattern)
    const Listing = (await Sftp.list(Conn.Config.InboxDir)).filter((F) => F.type === "-" && Pattern.test(F.name))
    for (const F of Listing.slice(0, 50)) {
      if (!(await IsComplete(Conn, F))) continue
      const Renewed = await db.update(FileDropPollers).set({ LeaseUntil: sql`now() + interval '10 minutes'` }).where(and(Mine, sql`"LeaseUntil" > now()`)).returning({ Holder: FileDropPollers.Holder })
      if (Renewed.length === 0) return
      const Staged = await DownloadHashed(Sftp, `${Conn.Config.InboxDir}/${F.name}`, Conn.Config.MaxBytes)
      await db.transaction(async (Tx) => {
        const [Drop] = await Tx.insert(FileDrops).values({ Id: uuidv7(), TenantId, ConnectionId, Direction: "In", RemoteName: F.name, Size: Staged.Size, Sha256: Staged.Sha256, Status: "Received" })
          .onConflictDoNothing().returning({ Id: FileDrops.Id })
        if (Drop) await Enqueue(Tx, TenantId, "FileDrops.Import", { FileDropId: Drop.Id, StagedPath: Staged.Path })
      })
      await Sftp.rename(`${Conn.Config.InboxDir}/${F.name}`, `${Conn.Config.ArchiveDir}/${F.name}`)
    }
  } finally {
    await Sftp.end().catch(() => undefined)
    await db.update(FileDropPollers).set({ LeaseUntil: sql`now()` }).where(Mine)
  }
}
```

`IsComplete` applies the connection's completeness rule (marker present, or size and time equal to the previous listing stored on the poller row). `DownloadHashed` streams to a staging path named by a new uuid, never the remote name, hashing as it writes and aborting past `MaxBytes`. The fingerprint compare uses the form OpenSSH prints (`ssh-keygen -lf`): base64 SHA-256 without the `SHA256:` prefix and without `=` padding, which Node's `digest("base64")` adds, hence the `replace`. `NamePattern` is an anchored pattern validated when the connection is saved (`security/regex-dos.md`). `ssh2-sftp-client` is built on `ssh2`; confirm it runs under the project's runtime, or run the poller as a Node process.

Other stacks: Python `paramiko`, .NET `SSH.NET`, Java `JSch`/`sshj` offer host-key verification callbacks; never set their "auto add policy" in production.

## Verify

- [ ] `[M]` A server presenting a different host key is refused and alerts.
- [ ] `[M]` The same file uploaded twice under different names is imported once.
- [ ] `[S]` A file growing between two polls is not taken until it stops growing.
- [ ] `[S]` A missing daily statement raises one alert after its deadline.
- [ ] `[A]` A partner account cannot list another tenant's directory on our SFTP host.

## Pitfalls

- **Auto-accepting host keys** → silent man-in-the-middle on bank files → pinned fingerprint.
- **Processing by file name only** → renamed duplicates import twice, corrected files never do → content hash.
- **Reading files as soon as they appear** → truncated imports → completeness rule.
- **Archiving before recording** → a crash loses the file from the inbox and from our records → record, then archive.

## Related

`backend/files/idempotent-imports.md` · `integrations/bank-statement-formats.md` · `integrations/corporate-bank-payment-files.md` · `integrations/per-tenant-connections-credentials.md` · `security/path-traversal-zip-slip.md` · `devops/cron-systemd-timers.md`
