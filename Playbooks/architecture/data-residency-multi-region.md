# Data residency and multi-region

- **Situation:** "the client's data must stay in Egypt / Saudi Arabia / the EU", a bank or government tender asking where data is hosted, "can we use a US email or AI service for this client", "should we go multi-region", users in the Gulf complaining about latency.
- **Skip when:** no contract, tender or regulator states a location and all tenants accept the current region. Backups and failover alone: `devops/disaster-recovery-drill.md` and `devops/backups-restore.md`.
- **Decision:** one region by default. A residency requirement is met by a separate deployment (a cell) in the required jurisdiction with its own database, backups, file storage, logs and secrets, running the same release; each tenant lives in exactly one cell, found through a global directory that holds only routing data (`TenantId`, slug, cell), never personal data. Writes are never active-active across regions. Every sub-processor that receives tenant data is listed with its region, and a residency cell uses only those approved for it. What counts as a transfer (backups abroad, support access from abroad, a foreign SMS or LLM provider) is the owner's lawyer's call under Egypt's Law 151/2020, Saudi PDPL or GDPR, recorded as dated rows.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One region; a written inventory of where each kind of data goes |
| Standard | One residency client: a second cell, a routing directory, per-cell providers |
| Advanced | Several cells, tenant moves between cells, per-cell keys and on-call |

## Rules

### Minimum — always, never cut

- Keep a data-location inventory: database, backups, file storage, logs, error tracking, email, SMS, push, LLM, analytics, CDN, support tools, each with provider, region and the data it receives. Update it with every new provider.
- Never promise residency before every row of that inventory is in the jurisdiction or approved by the lawyer.
- Backups, replicas and DR copies count as storage: they stay in the same jurisdiction as the primary unless the lawyer approves otherwise.
- Logs and error reports carry no personal data (`quality/observability/logging.md`), which keeps their region from becoming a transfer.
- Latency is solved by a closer single region, a CDN for static files and fewer round trips, never by multi-region writes.

### Standard — adds

- A cell is the same artifact deployed with its own `SystemSettings` (providers, keys, mode), its own database and storage bucket and its own hostname (`<slug>.eg.app.example`).
- The directory `TenantDirectory (TenantId, Slug, CellId)` lives outside the cells; "find my workspace" takes a slug, never an email, and returns only the cell host.
- Ids never resolve across cells: each cell's database knows only its tenants.
- Providers are chosen per cell through settings and adapters (`architecture/ports-adapters.md`): a cell may use a local SMS provider and have AI features off.
- Cross-cell reporting receives only aggregates without personal data, and only where the contract allows.
- Moving a tenant between cells: export by `TenantId`, writes paused, import, verify counts and money sums, flip the directory with a conditional update, keep the source read-only until the client confirms, then purge it (`domains/saas/tenant-data-export.md`).

### Advanced — adds

- Per-cell encryption keys held in that jurisdiction (`security/encryption-at-rest-key-rotation.md`).
- Rollouts go cell by cell; a failed migration in one cell stops the rollout to the rest.
- Support staff access to a residency cell is limited and logged per the contract (`domains/saas/admin-console.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Government client: "data must not leave Egypt" | Lawyer confirms what counts; a cell in Egypt; inventory shows every processor for that cell; the contract lists the approved ones |
| Residency cell sends OTP SMS through a foreign provider | The phone number leaves the country: blocked unless approved; the cell's `Sms.ActiveProvider` points to an approved local provider |
| AI summary feature in a residency cell | Off by default for the cell; on only with an approved provider and region, with redaction (`ai/pii-redaction.md`) |
| Login page asks for an email to find the workspace | Not allowed: the directory would hold personal data; the user enters the workspace slug or uses the cell host |
| Attacker: user of cell EG requests an order id that exists only in cell SA | The EG database has no such row: `404`; no cross-cell lookup exists |
| Tenant moving from the EU cell to the EG cell while users work | Writes answer `503 TENANT_MIGRATING` with `Retry-After` during the window; reads continue; the directory flips after verification |
| DR copy configured to another country for a residency tenant | Rejected in review; the DR copy uses a second site in the same jurisdiction or the lawyer's written approval |
| Old rows: tenants that existed before cells | They stay in the default cell; moving any of them needs their consent and the move procedure |
| Data at 100×: 20 cells | One artifact per release, deployed cell by cell; migrations per cell with a halt on failure; directory lookups cached 60 s at the edge |
| Twice / parallel: the move job runs twice for one tenant | Advisory lock per `TenantId`; the directory update `WHERE "CellId" = $Source` lets only one flip happen |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const TenantDirectory = pgTable("TenantDirectory", {
  TenantId: uuid("TenantId").primaryKey(),
  Slug: text("Slug").notNull(),
  CellId: text("CellId").notNull(),
  UpdatedAt: timestamp("UpdatedAt", { withTimezone: true }).notNull().defaultNow(),
}, (T) => [uniqueIndex("TenantDirectorySlug").on(T.Slug)])

const CELL_HOSTS = new Map([["eu", "eu.app.example"], ["eg", "eg.app.example"]])
const SlugSchema = z.object({ Slug: z.string().trim().toLowerCase().regex(/^[a-z0-9-]{3,40}$/) })

Directory.post("/find-workspace", RateLimit("FindWorkspace", (C) => C.get("ClientIp")), zValidator("json", SlugSchema), async (C) => {
  const { Slug } = C.req.valid("json")
  const [Row] = await DirectoryDb.select({ CellId: TenantDirectory.CellId }).from(TenantDirectory).where(eq(TenantDirectory.Slug, Slug))
  const Host = Row ? CELL_HOSTS.get(Row.CellId) : undefined
  if (!Host) throw new AppError("WORKSPACE_NOT_FOUND", 404)
  return C.json({ Success: true, Data: { Url: `https://${Slug}.${Host}/` } })
})

export async function FlipTenantCell(TenantId: string, From: string, To: string) {
  const [Row] = await DirectoryDb.update(TenantDirectory)
    .set({ CellId: To, UpdatedAt: sql`now()` })
    .where(and(eq(TenantDirectory.TenantId, TenantId), eq(TenantDirectory.CellId, From)))
    .returning({ TenantId: TenantDirectory.TenantId })
  return Boolean(Row)
}
```

The directory answers only with a host, so it never stores who the users are. `RateLimit` is the per-IP limiter of `backend/reliability/rate-limit.md` (limits in the `RateLimit.FindWorkspace` setting), so slugs cannot be enumerated quickly. Nginx in each cell serves only that cell's hostnames.

Other stacks: the same cell plus directory shape on any cloud; managed "global databases" with multi-region writes are a separate ADR, not a residency tool.

## Verify

- [ ] `[M]` The data-location inventory lists a region for every provider in `SystemSettings`.
- [ ] `[M]` Backup and replica targets are in the same jurisdiction as the primary (config review).
- [ ] `[S]` `TenantDirectory` has no column holding names, emails or phones.
- [ ] `[S]` An id from cell A requested on cell B returns 404.
- [ ] `[A]` A rehearsed tenant move ends with matching counts and money sums and one directory flip.

## Pitfalls

- **Residency promised for the database only** → backups, emails, error reports and AI calls still leave the country → full inventory first.
- **Global user lookup by email** → personal data in a global table → slug or host routing.
- **Active-active writes across regions for latency** → conflicts, lost updates, double sales → one writer region per tenant.
- **A legal reading hard-coded as fact** → wrong when the regulation changes → dated rows confirmed by the lawyer.

## Related

`security/personal-data.md` · `architecture/tenant-isolation-tiers.md` · `domains/saas/tenant-data-export.md` · `devops/backups-restore.md` · `devops/disaster-recovery-drill.md` · `backend/data/multi-tenancy.md`
