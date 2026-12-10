# Remote support access to a client install

- **Situation:** "can you log in and fix it", "give the vendor VPN access", a screen-share support session, the client's security team asking "does the vendor have access to our servers?", a hidden support user, TeamViewer left running, an emergency at 2 am.
- **Skip when:** we host the system (`devops/break-glass-access.md`, `devops/vps-setup.md`); the client does all support themselves and only sends a bundle (`onprem/diagnostics-support-bundle.md`).
- **Decision:** the vendor has no standing access of any kind. When support needs a login, the client's admin grants time-boxed access through the client's own door (their VPN, jump host or screen share), creates a named vendor account with an expiry and MFA, and every action is written to a tamper-evident audit log the client can read. No hidden user, no master password, no reverse tunnel in the product, ever.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any on-prem client: screen share or client-run commands only, named account on request, expiry, audit |
| Standard | Support contract with remote work: client VPN or jump host, named vendor account with expiry and MFA, support-mode banner, audit log export |
| Advanced | Regulated client: two-person approval to enable, session recording on the jump host, access reviewed quarterly, break-glass via `devops/break-glass-access.md` |

## Rules

### Minimum — always, never cut

- No backdoor: no hardcoded user, no vendor master password, no license-derived password, no debug endpoint that skips auth. A CI check greps for known patterns and a code review item guards it.
- No reverse tunnel, phone-home agent or remote-management tool is installed or enabled by the product. This holds in Hybrid mode too: the Hybrid opt-in (`Hybrid.Enabled`, `onprem/air-gapped-offline.md`) covers license and update exchange only, never standing support access; a support login still needs a client-created grant. Remote tools are the client's choice and run on their schedule.
- Default support is client-driven: we send commands, the client runs them and pastes output, or shares the screen and watches. Say this in the contract.
- A support account is created by a client admin as a normal named user (`vendor.jane`, role `support`), never shared between our staff, with `ExpiresAt` required at creation (default 8 hours, max 14 days). An expired account cannot sign in and its sessions end.
- The `support` role cannot read business data by default; it sees `/admin/system`, `/api/v1/system/status`, logs and settings with secrets masked. Reading customer records is a separate explicit toggle the client sets per grant.
- Every action by a support account is audit-logged with actor, time, source IP and target (`security/tamper-evident-audit.md`). The client can view and export the log; we cannot delete or edit it.
- OS-level access, when granted, is a named Unix user with a time-limited `sudo` rule or `chage -E` expiry; at end of the window it is locked, not just forgotten.

### Standard — adds

- MFA is required for support accounts (TOTP, `backend/auth/two-factor-totp.md`); the client's VPN or jump host adds its own.
- While any support account is active or signed in, the UI shows a banner "Support session: vendor.jane until 16:00" to all admins (`SystemSettings.SupportMode`). Turning it off ends sessions.
- The client admin can revoke at any time with one admin-UI button (`RevokedAt` on every open grant; it also ends the sessions).
- OS commands run on the host by support are logged by the host: `auditd` or `sudo` I/O logging, shipped to the client's syslog (`devops/log-shipping.md`).
- Each grant has a ticket id: `SupportGrants (Id, TicketId, GrantedBy, VendorUserId, ExpiresAt, DataAccess, RevokedAt)` (Advanced adds `ApprovedBy`). A sign-in without an active grant is refused with `403 SUPPORT_GRANT_REQUIRED`.
- After the session, we send a summary: what we ran, what changed, which settings were touched; the client compares it with the audit log.

### Advanced — adds

- Granting needs two different client admins: `GrantedBy` and a second `ApprovedBy` column (not null, not equal to `GrantedBy`), plus a reason. A grant with `ApprovedBy` null is pending and does not authorise sign-in.
- The jump host records sessions (`script` or a PAM recorder); recordings stay with the client.
- A quarterly review lists grants, durations and actions; unused roles are removed.

## Emergency procedure

- Client calls the support number; we ask for the ticket, not a password. The client admin opens a grant for 4 hours (admin UI: user `vendor.jane`, 4 hours, ticket `T-123`).
- If the admin is unreachable, the client's designated emergency contact (named in the contract) does it through their own break-glass path (`devops/break-glass-access.md`). We never have a path of our own.
- After the window: confirm revoke, review audit, rotate anything we saw in plaintext (`security/secret-rotation-runbook.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Support account expires mid-session | The next request returns `401`; the session cookie is invalidated server-side; the action in flight finishes or rolls back |
| Vendor staff leaves our company | Their client accounts are inert unless the client re-grants; we hold no credentials to any client |
| Client wants us to use their TeamViewer | Fine: their tool, their approval each time; the product does not touch it |
| Support needs a database query | We send the SQL, the client runs it; or a read-only DB role created with `VALID UNTIL` for the window (`security/least-privilege-db-roles.md`) |
| Data at 100x: 40 grants a year, audit log millions of rows | Audit log filtered by `ActorRole = "support"` is indexed; export streams as NDJSON, memory flat |
| Twice / parallel: two vendor staff sign in with one account | Refused: one session per support account; the second gets `409 SUPPORT_SESSION_ACTIVE`, each of us has a named account |
| Grant created with `ExpiresAt` in the past or > 14 days | `400 VALIDATION_FAILED` on `ExpiresAt` |
| Air-gapped site | Support is by bundle and client-run commands, or a screen share on site; no change to the rules |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const SupportGrants = pgTable("SupportGrants", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  TicketId: text("TicketId").notNull(),
  VendorUserId: uuid("VendorUserId").notNull().references(() => Users.Id),
  GrantedBy: uuid("GrantedBy").notNull().references(() => Users.Id),
  ApprovedBy: uuid("ApprovedBy").references(() => Users.Id),
  DataAccess: boolean("DataAccess").notNull().default(false),
  ExpiresAt: timestamp("ExpiresAt", { withTimezone: true }).notNull(),
  RevokedAt: timestamp("RevokedAt", { withTimezone: true }),
});

export const RequireSupportGrant = async (C: Context, Next: Next) => {
  const User = C.get("User");
  if (User.Role !== "support") return Next();
  const Grant = await Db.query.SupportGrants.findFirst({
    where: and(eq(SupportGrants.VendorUserId, User.Id), isNull(SupportGrants.RevokedAt), isNotNull(SupportGrants.ApprovedBy), gt(SupportGrants.ExpiresAt, new Date())),
  });
  if (!Grant) throw new AppError("SUPPORT_GRANT_REQUIRED", 403);
  C.set("SupportGrant", Grant);
  await Audit(C, { Action: "support.request", Path: C.req.path, GrantId: Grant.Id });
  return Next();
};
```

Other stacks: the same three parts apply: expiry enforced on the server, a named account, an audit row per request.

## Verify

- [ ] `[M]` Search the repo and a built release for hardcoded vendor users, tunnels and agents: none.
- [ ] `[M]` A support account past `ExpiresAt` cannot sign in; an open session is rejected on its next request.
- [ ] `[M]` The client admin can list and export all support actions without our help.
- [ ] `[S]` Banner shows while a grant is active; the revoke-all button clears it and ends sessions.
- [ ] `[S]` Support role without `DataAccess` gets `403` on a customer record endpoint.
- [ ] `[A]` A grant without a second approver stays pending.

## Pitfalls

- **"Temporary" shared `vendor` account kept on the server** → standing access, unattributable actions → named accounts with required expiry.
- **Expiry checked only at sign-in** → a long session outlives the grant → check the grant on every request.
- **Support role inherits `admin`** → vendor reads all customer data by default → least-privilege role, data access as a per-grant toggle.
- **Audit log writable by the support role** → tamper with the evidence → append-only, hash-chained, no delete route.
- **Convenience reverse-SSH "just for emergencies"** → the first security review fails and trust is gone → the client's door only.

## Related

`onprem/diagnostics-support-bundle.md` · `onprem/security-handover.md` · `onprem/pricing-contracts-sla.md` · `onprem/air-gapped-offline.md` · `devops/break-glass-access.md` · `security/tamper-evident-audit.md` · `backend/auth/impersonation.md`
