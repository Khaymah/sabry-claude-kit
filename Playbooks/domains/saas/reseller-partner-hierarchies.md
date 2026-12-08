# Resellers and partner hierarchies

- **Situation:** "an agency resells our system to 40 clinics", a distributor in the Gulf with its own resellers, partners creating client accounts, partner staff managing their clients' settings, wholesale billing to the partner, a client switching from one reseller to another, "a reseller saw another reseller's clients".
- **Skip when:** one company with branches or sister companies (`domains/saas/branches-sub-accounts.md`); a referral or affiliate programme that only pays commission (`domains/growth/referrals-affiliates.md`). Branding of partner clients: `domains/saas/white-label.md`.
- **Decision:** every partner and client is a tenant with `ParentTenantId` and a materialised `Path` of ancestor ids including itself (`/<PartnerId>/<ClientId>/`), capped at three levels below the platform; partner staff are members of the partner tenant and reach a client only by an explicit, audited switch that re-checks the client is in their subtree and has partner access enabled, then work under the client's own tenant context with a partner role ceiling; partner dashboards read aggregates over the subtree found by an indexed range on `Path`, never row data across clients, and a child never sees its parent or siblings. Names, depths and codes are defaults when the project has none; the owner's partner contracts win. Session-derived tenant, subtree check on every access and no sibling visibility stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few resellers, each creating clients and entering them for support |
| Standard | Partner catalogs and wholesale billing, partner access switch per client, moving clients between partners |
| Advanced | Distributors with sub-resellers, seat pools across a subtree, partner API keys acting on children |

## Rules

### Minimum — always, never cut

- `Tenants.ParentTenantId`, `Path` (ids including self, maintained by the server, `backend/data/hierarchies-trees.md`), index `("Path" COLLATE "C")`; depth over 3 → `400 TREE_TOO_DEEP`; moving a node under its own descendant → `409 TREE_CYCLE`.
- A client is created only by a partner member with `Partner.ManageClients`, under the session's partner tenant; a `ParentTenantId` in the body is ignored.
- Entering a client: `PartnerEnterChild` checks the caller's active partner membership, the child's `Path` inside the partner's, `Kind = 'live'` and `PartnerAccessEnabled`, writes an audit row on the child, and returns a switched session (`backend/auth/multi-org-membership-switching.md`); anything else → `404`.
- Inside the client, partner staff act as themselves (never as a client user) with a role ceiling: no owner transfer, no tenant deletion, no full data export, no billing changes when the client is billed directly.
- A client's queries run in its own tenant context with RLS (`backend/data/multi-tenancy.md`); no tenant endpoint ever takes a list of tenant ids from the request.
- Child tenants have no route that reveals the parent's other children: searches, mentions, slugs and "find workspace" answer only within the session tenant (`security/enumeration-attacks.md`).

### Standard — adds

- Partner session tokens carry the child's `HierarchyVersion`; moving the child or disabling partner access bumps it, so open partner sessions in that child end on the next request.
- `BillingMode` per client: `partner` (we invoice the partner wholesale for the subtree's usage at its catalog price) or `direct`; partners assign only plans in their `PartnerCatalog` and cannot exceed their contracted pool.
- Partner dashboards use per-tenant rollups for the subtree ids, fetched in pages of 200 by `Path` range; drilling into one client is the audited switch, not a cross-tenant query.
- Templates a partner prepares (products, forms, roles) are copied into a client at creation with a `TemplateVersion`; later updates are offered to the client, never live-linked shared rows.
- Moving a client to another partner: the client owner consents, the receiving partner accepts, then one transaction rewrites the subtree `Path` under a lock, bumps `HierarchyVersion`, switches `BillingMode` per the new contract and audits.
- Partner termination: clients become `direct` under the platform root with notice; nothing is deleted; partner access ends at once.
- The client admin sees partner actions in their audit log as "Partner <name> (<person>)" (`domains/saas/customer-facing-audit-log.md`) and may turn partner access off unless the contract fixes it.

### Advanced — adds

- Seat pools: the partner holds a pool; each child's allocation is a conditional increment at both levels in one transaction (`domains/saas/seats-licensing.md`).
- Partner API keys act on a child only through a per-child grant (`domains/saas/customer-api-webhooks.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Partner A's manager requests to enter a client of partner B | Subtree check fails: `404`, the same as a missing tenant |
| Client admin searches workspaces or mentions by name | Only their own tenant's users and records; parent and siblings invisible |
| Client turns partner access off | Partner's next switch → `404`; open partner sessions end via `HierarchyVersion`; partner still sees name, plan and status for billing |
| Partner manager tries to transfer the client's ownership | `403`; outside the partner role ceiling |
| Client moved from partner B to partner C | Subtree paths rewritten in one statement; B's sessions in the client end; C gains access; invoices before the move stay with B |
| Distributor creates a fourth level | `400 TREE_TOO_DEEP` |
| Partner terminated with 40 clients | Clients become `direct`, notified, keep all data and users |
| Body carries `ParentTenantId` of another partner when creating a client | Ignored; the client is created under the session's partner |
| Old clients created before hierarchies existed | Migration sets `Path = /<Id>/` under the platform root; partners attached later by the move flow with consent |
| Data at 100×: a distributor with 5,000 clients | Subtree listing is an index range on `Path COLLATE "C"` with keyset pages of 200; dashboard tiles from rollups, not live queries per client |
| Twice / parallel: "Create client" double-clicked | Slug unique index and the form's idempotency key: one tenant |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Partner = alias(Tenants, "Partner")
const Child = alias(Tenants, "Child")
const PARTNER_ROLES = ["partner_admin", "partner_manager"]

export async function PartnerEnterChild(PartnerTenantId: string, UserId: string, ChildId: string, Reason: string) {
  return db.transaction(async (Tx) => {
    const [Row] = await Tx.select({ Id: Child.Id, Version: Child.HierarchyVersion }).from(Child)
      .innerJoin(Partner, eq(Partner.Id, PartnerTenantId))
      .innerJoin(Memberships, and(eq(Memberships.TenantId, Partner.Id), eq(Memberships.UserId, UserId),
        eq(Memberships.Status, "active"), inArray(Memberships.Role, PARTNER_ROLES)))
      .where(and(eq(Child.Id, ChildId), ne(Child.Id, Partner.Id), like(Child.Path, sql`${Partner.Path} || '%'`),
        eq(Child.Kind, "live"), eq(Child.PartnerAccessEnabled, true), inArray(Child.Status, ["active", "suspended"])))
    if (!Row) throw new AppError("NOT_FOUND", 404)
    await WriteAudit(Tx, { TenantId: Row.Id, ActorId: UserId, Action: "Partner.Entered", EntityType: "Tenant", EntityId: Row.Id, Changes: { PartnerTenantId: [null, PartnerTenantId] }, Reason })
    return { TenantId: Row.Id, ActingForPartner: PartnerTenantId, HierarchyVersion: Row.Version }
  })
}

export async function PartnerSubtreeIds(PartnerTenantId: string, After: string | null) {
  const [P] = await db.select({ Path: Tenants.Path }).from(Tenants).where(eq(Tenants.Id, PartnerTenantId))
  if (!P) throw new AppError("NOT_FOUND", 404)
  const Upper = P.Path.slice(0, -1) + "0"
  return db.select({ Id: Tenants.Id, Name: Tenants.Name, Status: Tenants.Status }).from(Tenants)
    .where(and(sql`${Tenants.Path} COLLATE "C" > ${After && After > P.Path && After < Upper ? After : P.Path}`,
      sql`${Tenants.Path} COLLATE "C" < ${Upper}`, eq(Tenants.Kind, "live")))
    .orderBy(sql`${Tenants.Path} COLLATE "C"`).limit(200)
}
```

`PartnerTenantId` and `UserId` come from the session. In `PartnerEnterChild` the child is found by primary key, so the `LIKE` runs on one row; listing a subtree uses the range on `Path COLLATE "C"` (`/A/` up to `/A0`), with the last `Path` of a page as the keyset cursor (a cursor outside the subtree falls back to its start), which keeps the index usable with bound parameters where `LIKE $1 || '%'` falls back to a sequential scan. The returned context is turned into a session whose `Tid` is the child and whose role is the partner ceiling role.

## Verify

- [ ] `[M]` For every partner route, a client id outside the caller's subtree returns `404`.
- [ ] `[M]` A child tenant's users cannot list, search or mention anything of a sibling or the parent.
- [ ] `[S]` Disabling partner access ends an open partner session in that client on its next request.
- [ ] `[S]` Moving a client rewrites its subtree paths and leaves earlier invoices with the old partner.
- [ ] `[A]` Seat allocations to children never exceed the partner's pool under parallel requests.

## Pitfalls

- **Partner dashboards querying all children's rows with RLS off** → one bug leaks every client to every partner → rollups by subtree ids, switch for detail.
- **`LIKE prefix%` with a bound parameter on a default-collation index** → sequential scans at scale → `COLLATE "C"` range.
- **Partner staff impersonating client users** → audit shows the client did it → act as themselves with a role ceiling.
- **Shared template rows across clients** → one client's edit changes everyone's catalog → copy with a version.

## Related

`backend/data/hierarchies-trees.md` · `backend/data/multi-tenancy.md` · `backend/auth/multi-org-membership-switching.md` · `domains/saas/white-label.md` · `domains/saas/seats-licensing.md` · `domains/saas/support-access-consent.md`
