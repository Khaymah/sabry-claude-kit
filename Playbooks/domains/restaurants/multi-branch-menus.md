# Multi-branch menus

- **Situation:** one brand with many branches (فروع) or franchises: a master menu from head office, items only some branches sell (the mall branch has no grill), breakfast until noon, a Ramadan iftar menu, branch prices within limits head office sets, publishing a new menu to 80 branches' POS, QR menus and aggregator stores, "الفرع لسه شغال بالمنيو القديم".
- **Skip when:** one branch; the menu structure, modifiers and how a line is priced (`domains/restaurants/menu-modifiers.md`); retail shelf prices per branch (`domains/retail/branch-pricing.md`).
- **Decision:** head office owns one master menu; each branch has an assortment (which master items it lists), dayparts in its local time and dated price overrides that must fall inside head-office bands; a publish produces a per-branch resolved menu snapshot with a version and a content hash, built by a job and pulled by terminals, QR pages and aggregator publishing by version, while 86 stays a live per-branch flag outside publishing. Who edits what, band rules and codes are the owner's or the project's when stated; server-side validation of every line against the branch's current version, branch scope and append-only dated prices are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few branches with the same items; price overrides per branch |
| Standard | Assortment per branch, dayparts, head-office price bands, versioned publish to terminals and QR |
| Advanced | Franchises editing within bands, scheduled menu launches, per-branch aggregator publishing, 100+ branches |

## Rules

### Minimum — always, never cut

- The master menu (`Items`, `ModifierGroups`, combos) is tenant-wide; a branch never copies items. Branch differences are rows: `BranchMenuItems (TenantId, BranchId, ItemId, Listed, DaypartId)` unique `(TenantId, BranchId, ItemId)` and the dated `BranchItemPrices` of `domains/restaurants/menu-modifiers.md`.
- A line for an item not listed in the branch, outside its daypart or not in the branch's current published version is rejected on the server: `409 ITEM_NOT_ON_BRANCH_MENU` or `409 MENU_CHANGED`; the terminal's view is never trusted.
- Branch users edit only their own branch's rows (`backend/auth/scoped-access.md`); another branch's id is `404`. Head-office edits need the menu admin permission and are audited.
- Prices are integer piasters; an override that is already effective is never edited, only superseded by a new dated row (`domains/retail/branch-pricing.md`).

### Standard — adds

- Price bands: `Items.PriceFloorMinor` and `PriceCeilMinor` set by head office; a branch override outside the band → `409 PRICE_OUT_OF_BAND`, checked in the same `INSERT … SELECT … WHERE` that writes the row.
- Dayparts per branch in its local zone (`MenuDayparts (BranchId, Name, Weekdays, FromLocalMin, ToLocalMin)`); Ramadan dayparts are dated rows per date (suhoor, iftar) entered by the owner, never computed.
- Publish: head office edits a draft; "publish" bumps `MenuVersion` with a guarded increment and enqueues one build job per affected branch; each job writes `BranchMenuSnapshots (TenantId, BranchId, Version, Hash, Payload, EffectiveFrom)` with everything resolved (names in Arabic and English, prices per channel, modifiers, combos, dayparts).
- Unchanged branches are skipped by comparing `Hash`; a publish never rewrites a branch whose resolved menu did not change.
- Terminals, QR pages and the aggregator publisher fetch the snapshot by `(BranchId, Version)` with an ETag; the server accepts lines priced against the current version only.
- 86 (`BranchAvailability`) is live and not versioned: toggling it is immediate and pushes to aggregators from the outbox (`integrations/delivery-aggregators-talabat.md`).
- Delisting an item in a branch affects new lines only; open orders keep their lines and snapshots.

### Advanced — adds

- Scheduled launches: a publish with `EffectiveFrom` (new menu from Thursday 00:00 Cairo); terminals download ahead and switch at that instant from the server's version, not their clock.
- Franchise branches may hide master items and set prices inside bands but never edit recipes, names or modifiers.
- Search across the menu (staff and QR) uses `NameKeyV2` on Arabic names (`domains/egypt/arabic-text-search.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Mall branch adds "mixed grill", not listed there | `409 ITEM_NOT_ON_BRANCH_MENU`; the line is not created |
| Breakfast daypart until 12:00 Cairo, line added 12:00:00 | Rejected; the boundary is half-open `[From, To)` and pinned by a test |
| Franchise sets shawarma at 95.00, band 100.00–130.00 | `409 PRICE_OUT_OF_BAND`; no price row |
| Head office narrows a band below an existing branch override | The publish lists the offending overrides; the branch keeps its effective row until head office resolves it, never silently clamped |
| Terminal still on version 41, server published 42 | `409 MENU_CHANGED` with the new version; terminal refreshes |
| Publish to 80 branches where only 3 changed | 80 build jobs compare hashes; 3 new snapshots, 77 untouched |
| Item deleted from the master while a table has it on an open order | Hidden from all snapshots; the open line keeps its snapshot and is billed |
| Branch manager edits another branch's price via the API | `404`; branch scope in the `WHERE` |
| Data at 100×: 300 branches × 2,000 items × 3 channels | Snapshot build per branch in a job (one query per table with `inArray`), gzip payload ~200 KB downloaded once per version; nothing resolves prices per request |
| Twice / parallel: two admins publish at once | Guarded `MenuVersion` increment: the second gets `409 EDIT_CONFLICT` and re-publishes on the new version |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SetBranchPrice(Ctx: TPosCtx, BranchId: string, ItemId: string, Channel: string, PriceMinor: bigint, EffectiveFrom: Date) {
  if (!Ctx.BranchIds.includes(BranchId)) throw new AppError("BRANCH_NOT_FOUND", 404)
  if (PriceMinor <= 0n || PriceMinor > 100_000_000n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "PriceMinor", Code: "out_of_range" }])
  const Rows = await db.execute<{ Id: string }>(sql`
    INSERT INTO "BranchItemPrices" ("TenantId", "BranchId", "ItemId", "Channel", "PriceMinor", "ValidFrom", "CreatedBy")
    SELECT ${Ctx.TenantId}, ${BranchId}, I."Id", ${Channel}, ${PriceMinor}, ${EffectiveFrom.toISOString()}::timestamptz, ${Ctx.UserId}
    FROM "Items" I
    WHERE I."TenantId" = ${Ctx.TenantId} AND I."Id" = ${ItemId}
      AND ${PriceMinor} BETWEEN I."PriceFloorMinor" AND I."PriceCeilMinor"
    FOR SHARE OF I
    RETURNING "Id"`)
  if (Rows.length === 1) return Rows[0]
  const [Item] = await db.select({ Id: Items.Id }).from(Items).where(and(eq(Items.TenantId, Ctx.TenantId), eq(Items.Id, ItemId)))
  throw Item ? new AppError("PRICE_OUT_OF_BAND", 409) : new AppError("ITEM_NOT_FOUND", 404)
}

export async function BuildBranchSnapshot(TenantId: string, BranchId: string, Version: number) {
  const Payload = await ResolveBranchMenu(TenantId, BranchId, Version)
  const Hash = new Bun.CryptoHasher("sha256").update(JSON.stringify(Payload)).digest("hex")
  return db.transaction(async (Tx) => {
    const [Last] = await Tx.select({ Hash: BranchMenuSnapshots.Hash }).from(BranchMenuSnapshots)
      .where(and(eq(BranchMenuSnapshots.TenantId, TenantId), eq(BranchMenuSnapshots.BranchId, BranchId)))
      .orderBy(desc(BranchMenuSnapshots.Version)).limit(1).for("update")
    if (Last?.Hash === Hash) return null
    await Tx.insert(BranchMenuSnapshots).values({ TenantId, BranchId, Version, Hash, Payload }).onConflictDoNothing()
    await Enqueue(Tx, TenantId, "Menu.BranchPublished", { BranchId, Version })
    return Hash
  })
}
```

`FOR SHARE OF I` and the head-office band edit (`FOR UPDATE` on the item) serialise, so a price can never be written against a band that is being narrowed. `ResolveBranchMenu` reads assortment, dayparts, modifiers and the prices effective at the snapshot's `EffectiveFrom` with one query per table filtered by tenant and branch, and serialises bigints as strings. `Hash` is taken over the resolved payload without the version number, so an unchanged branch hashes the same. The unique `(TenantId, BranchId, Version)` makes a retried build harmless; a branch with no change keeps serving its previous version, which the server treats as current for that branch.

## Verify

- [ ] `[M]` A line for an item not listed in the branch is rejected on the server.
- [ ] `[M]` A branch manager cannot read or write another branch's menu rows (404).
- [ ] `[S]` An override outside the band is refused in the same statement that would write it.
- [ ] `[S]` Publishing with 3 changed branches writes exactly 3 snapshots.
- [ ] `[A]` A scheduled menu switches at the server's instant on every terminal.

## Pitfalls

- **Copying the menu per branch** → 80 menus drift apart and every fix is 80 edits → master plus branch rows.
- **Resolving prices per request from all override tables** → slow POS at peak → per-branch snapshots by version.
- **Versioning 86 with the menu** → sold-out items keep selling until the next publish → live availability flag.

## Related

`domains/restaurants/menu-modifiers.md` · `domains/restaurants/qr-table-ordering.md` · `domains/restaurants/cloud-kitchen-brands.md` · `domains/retail/branch-pricing.md` · `integrations/delivery-aggregators-talabat.md` · `backend/auth/scoped-access.md`
