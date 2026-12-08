# File sharing and permissions

- **Situation:** a documents area where users share files or folders with colleagues, customers or by link: viewer or editor, "anyone with the link", link expiry and password, revoke access, moving a file out of a shared folder; "he still opens the file after I removed him", "the shared link exposed the whole folder".
- **Skip when:** the upload itself (`backend/files/uploads.md`) and serving bytes with short-lived URLs (`backend/files/signed-urls-storage.md`), or files that are visible to everyone with a role in the tenant (that is `backend/auth/rbac.md`).
- **Decision:** access is the owner plus explicit `FileShares` rows (`ResourceId` = file or folder, grantee = user, group or link, `Role` viewer/editor), checked in one query on every list, open and download; folder grants inherit down by matching the item's stored ancestor ids at read time, never by copying grants to children; link shares are random 32-byte tokens stored as SHA-256 hashes with optional expiry and password, and bytes are served only through the signed-URL route after the check. Roles, lifetimes and codes are defaults when the project has none; the owner's rules and existing code win. Tenant filter, the check before every signature, no grant above the granter's role and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Share single files with named users in the same tenant |
| Standard | Folders with inheritance, groups, links with expiry and password, revoke, audit |
| Advanced | External guests, tenant sharing policies, download limits, watermarking, legal hold |

## Rules

### Minimum — always, never cut

- Every access path (list, metadata, preview, download, share-list) uses one `AccessibleFiles(Ctx)` condition; no route loads a file by id alone.
- Not owner and no matching share → `404`, the same as a missing id.
- Only the owner or an editor can share, and never with a role above their own; changing shares on a file you can only view → `404` if you cannot see it, `403 SHARE_NOT_ALLOWED` if you can.
- Grantees are resolved inside the tenant; an email or user id from another tenant is treated as an external invite (`backend/auth/invitations.md`) or refused by policy, never matched to that tenant's user.

### Standard — adds

- Files and folders store `AncestorIds uuid[]` maintained on move (`backend/data/hierarchies-trees.md`, depth cap 20); access = share on the item or on any ancestor, so moving an item out of a shared folder removes inherited access at once.
- Unique `(TenantId, ResourceId, GranteeType, GranteeId)` on shares; sharing again updates the role.
- Link token: 32 random bytes, base64url in the URL, `sha256` in the table with a unique index on `TokenHash`; lookups by hash; invalid → `404`, expired → `410 LINK_EXPIRED`, revoked → `404`.
- Link password hashed with Argon2id; 5 wrong tries per link and IP in 15 minutes → `429`.
- A link share on a folder grants only that subtree, never siblings or parents; listing through a link shows the subtree only.
- Revoke deletes the share row; already-issued signed URLs die at their 5-minute expiry; open sessions re-check on the next request.
- Every share, revoke, link creation and link download writes an audit row (`backend/data/audit-log.md`).
- A deactivated owner's files are transferred to a named admin before deactivation; shares stay valid.

### Advanced — adds

- Tenant policy `ExternalSharing = Off | LinksOnly | Guests` checked at share time and re-checked at access time, so turning it off kills existing external links.
- Per-link download limits with an atomic decrement; sensitive folders watermark previews with the viewer's name.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User requests `/files/<id>` of another tenant, or of a file not shared with them | `404`; no name, size or owner leaks |
| Viewer tries to share the file as editor | `403 SHARE_NOT_ALLOWED`; no row written |
| The grant on folder "Clients" is revoked; the user had no direct share on the 300 files inside | The user gets `404` on all 300 at the next request; inheritance is computed, not copied |
| File moved from shared folder "Clients" to private folder "Drafts" | Users who had access only through "Clients" get `404` immediately |
| Link token guessed or tampered | `404` after a hash lookup that matches nothing; per-IP rate limit on link routes |
| Link expired yesterday | `410 LINK_EXPIRED`; the owner can extend it, which keeps the same token |
| Wrong link password 6 times from one IP | `429` for 15 minutes for that link and IP; the owner is not locked out |
| Owner removes a user while that user is downloading | The current signed URL finishes or expires within 5 minutes; any new request is `404` |
| Folder 30 levels deep | Move or create past depth 20 → `400 MAX_DEPTH` |
| List of 100 files in a folder for a user with 40 grants | One query: files joined to shares on `ResourceId = Id OR ResourceId = ANY("AncestorIds")`, probed through index `(TenantId, ResourceId)` on `FileShares` inside one statement; no per-file round trip |
| Data at 100×: a folder of 50k files shared with a 2,000-member group | One share row; group membership resolved once per request; listing keyset-paged |
| Twice / parallel: the owner shares the same file to the same user from two tabs | Unique key upserts one row; the last role wins; one notification by dedupe key |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function AccessibleFiles(Ctx: TCtx, MinRole: "viewer" | "editor" = "viewer") {
  const Roles = MinRole === "editor" ? ["editor"] : ["viewer", "editor"]
  return and(ForTenant(Files), NotDeleted(Files), or(
    eq(Files.OwnerId, Ctx.UserId),
    exists(Db.select({ One: sql`1` }).from(FileShares).where(and(
      eq(FileShares.TenantId, Files.TenantId),
      sql`(${FileShares.ResourceId} = ${Files.Id} OR ${FileShares.ResourceId} = ANY(${Files.AncestorIds}))`,
      inArray(FileShares.Role, Roles),
      or(
        and(eq(FileShares.GranteeType, "user"), eq(FileShares.GranteeId, Ctx.UserId)),
        and(eq(FileShares.GranteeType, "group"), inArray(FileShares.GranteeId, Ctx.GroupIds)),
      ),
    ))),
  ))
}

export async function OpenSharedLink(Token: string, Password: string | undefined, Ip: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(Token)) throw new AppError("LINK_NOT_FOUND", 404)
  const Hash = new Bun.CryptoHasher("sha256").update(Token).digest("hex")
  const [Link] = await Db.select({ Id: FileShares.Id, ResourceId: FileShares.ResourceId, TenantId: FileShares.TenantId, ExpiresAt: FileShares.ExpiresAt, HasPassword: FileShares.HasPassword })
    .from(FileShares).where(and(eq(FileShares.TokenHash, Hash), eq(FileShares.GranteeType, "link")))
  if (!Link) throw new AppError("LINK_NOT_FOUND", 404)
  if (Link.ExpiresAt && Link.ExpiresAt <= new Date()) throw new AppError("LINK_EXPIRED", 410)
  if (Link.HasPassword) await CheckLinkPassword(Link.Id, Password, Ip)
  return Link
}
```

`ANY(${Files.AncestorIds})` compares two columns, so no JS array is interpolated; group ids go through `inArray` (recent Drizzle versions turn an empty list into `false`; check yours, or skip the group branch when `Ctx.GroupIds` is empty). `CheckLinkPassword` claims an attempt in the per-link-and-IP limiter before verifying Argon2id (`Bun.password.verify`), so the 6th wrong try in 15 minutes is `429` without a hash check. The link's `TenantId` then scopes every later query on that subtree, and the tenant's `ExternalSharing` policy is re-read at this point (Advanced). Downloads call the signed-URL route with the resolved file id only.

Other stacks: Google Drive-style ACL services or OpenFGA/SpiceDB replace the `exists` with a check call; keep the same "check, then sign" order.

## Verify

- [ ] `[M]` Every file route returns `404` for a user with no share; a test covers another tenant's file id.
- [ ] `[M]` A viewer cannot create a share (`403 SHARE_NOT_ALLOWED`).
- [ ] `[S]` Moving a file out of a shared folder removes access in the next request.
- [ ] `[S]` The database holds no plain link tokens; an expired link returns `410`.
- [ ] `[A]` Switching tenant policy to `Off` makes existing external links return `404`.

## Pitfalls

- **Copying folder grants onto every child** → revocations miss files and moves leak → ancestor match at read time.
- **Link token stored in plain text** → a database leak opens every shared file → store the hash.
- **Signing a storage URL before the share check** → anyone with an id downloads → check first, then sign.
- **Per-file permission check in a loop for a list** → N+1 queries → one `exists` condition.

## Related

`backend/files/signed-urls-storage.md` · `backend/files/uploads.md` · `backend/data/hierarchies-trees.md` · `backend/auth/rbac.md` · `security/idor-object-access.md` · `backend/auth/invitations.md` · `backend/data/audit-log.md` · `security/personal-data.md`
