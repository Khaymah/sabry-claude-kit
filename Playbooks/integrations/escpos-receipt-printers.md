# ESC/POS printers and the print agent

- **Situation:** "the cloud POS must print on the thermal printer in the branch", network printers on port 9100, USB printers on the cashier PC, Sunmi or other Android POS with a built-in printer, silent printing without the browser dialog, the cash drawer that opens from the printer, "the server can't reach 192.168.1.50", "printed twice in the kitchen", "printer says OK but nothing came out".
- **Skip when:** printing happens through the browser's print dialog and staff accept it (an 80 mm `@media print` page is enough), or the POS is a native app that already owns printing. Receipt content, numbering and Arabic raster rendering: `domains/restaurants/receipts.md`; what is sent to which kitchen station: `domains/restaurants/kitchen-tickets.md`.
- **Decision:** the cloud never connects into the branch network: a small print agent in the branch (a service on the POS PC or the Android POS app) authenticates with a branch-scoped device key, pulls `PrintJobs` for its printers over an outbound connection, writes ESC/POS bytes to the printer (TCP 9100, USB or serial), and reports `Sent` or `Failed`; a job is written to the agent's local journal before printing, so a crash never reprints silently. Command bytes follow the printer model's programming manual. Names are defaults when the project has none; branch scoping, no inbound exposure of printers and the journal-before-print rule are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One branch, one printer: agent pulls jobs, raw TCP 9100, job ids acknowledged |
| Standard | Several printers and stations: printer registry, status checks, journal, drawer kick, offline alerts |
| Advanced | Many branches: agent auto-update, fleet health, failover printer per station, Android POS SDK printers |

## Rules

### Minimum — always, never cut

- Printers are never exposed to the internet: no port-forward of 9100 to the cloud, no server-side `connect()` to a branch IP. Anyone reaching an open 9100 can print or feed garbage; a server that connects to user-supplied addresses is an SSRF hole (`security/ssrf.md`).
- The agent authenticates with a per-agent key in a header, stored hashed (`backend/auth/api-keys.md`), scoped to one tenant and branch; it can read and acknowledge only that branch's jobs, any other id is `404`.
- `PrintJobs (Id, TenantId, BranchId, PrinterId, Kind, DocumentRef, IsReprint, Payload, Status, Attempts, ClaimedBy, ClaimedAt, SentAt, LastError, CreatedAt)` with partial unique `(TenantId, DocumentRef, Kind, PrinterId) WHERE NOT "IsReprint"` (one original per document and printer; a kitchen order still prints on each station's printer); jobs are created after the business transaction commits (or through the Outbox), never printed from the HTTP handler.
- Claiming is a conditional update (`WHERE "Status" = 'Queued'`, or a stale `Claimed` by the same agent, whose journal decides), so two agents in one branch never take the same job and a job one agent may have printed never goes to another; a claim stale for 5 minutes becomes `NeedsDecision` on the POS.
- A successful socket write means `Sent`, not printed: a printer on 9100 accepts bytes with the cover open or no paper.
- Payload carries what the printer needs (rendered bitmap or text lines), never the customer's phone, card data or anything the paper does not show.

### Standard — adds

- `Printers (Id, TenantId, BranchId, Name, Station, Transport, Address, PaperWidthDots, Model, Status, LastSeenAt)`; printers get DHCP reservations or static IPs, because a changed IP silently breaks printing. `Address` is validated as a private LAN address or a local device path and used only by the agent.
- Agent journal: before writing a job it stores `Printing` locally; after the write it stores `Sent` and acknowledges. On restart, a job left `Printing` is not reprinted automatically: the POS shows "may not have printed" with a reprint button, which prints a marked copy (`domains/restaurants/receipts.md`). Kitchen duplicates cost food; receipt duplicates confuse cash counts.
- Bytes: initialise with `ESC @`; raster images with `GS v 0` sent in bands (e.g. 256 rows per command) because cheaper printers have small buffers; cut with `GS V`; open the drawer with `ESC p` pulse on the pin the drawer uses. Width is 576 dots on 80 mm and 384 on 58 mm at 203 dpi; clones (Xprinter, Rongta, HPRT) differ on cut and status commands, so each model in the fleet is tested once and its quirks stored in `Model`.
- Status where supported: real-time status (`DLE EOT`) before and after a job to detect paper-out and cover-open; unsupported models report `Unknown`, never `Ok`.
- Failure: retries with backoff for 30 s, then the POS shows "printer offline" and offers another printer of the same station; jobs older than the tenant's limit (default 15 minutes for kitchen tickets) are not printed late without a person confirming.
- Drawer kick only on a cash tender or an explicit "open drawer" with permission, audited (`domains/restaurants/cash-drawer-shifts.md`).
- Connection: the agent holds one long-poll or SSE stream to our API (`backend/api/realtime-sse.md`) and falls back to polling every 5 s; jobs are fetched by id, so a missed notification is harmless.

### Advanced — adds

- Android POS terminals with built-in printers print through the vendor's SDK inside our app; the same job model and journal apply.
- Agent version reporting, signed auto-updates, and a fleet view: agents offline, printers `PaperOut`, jobs failing per branch.
- Failover printer per station configured by the branch manager.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Printer out of paper; socket write succeeds | Status check shows paper-out → job `Failed` with `PAPER_OUT` and retried after paper change; models without status show `Sent` and rely on staff |
| Agent crashes after sending bytes, before acknowledging | Journal says `Printing`; on restart the POS asks before reprinting; another agent never re-claims it (stale claims return only to the same agent, then `NeedsDecision`); no silent duplicate |
| Two agents in one branch poll at the same moment | Conditional claim: one gets the job, the other gets nothing |
| Agent key of branch A asks for a job id of branch B | `404 PRINT_JOB_NOT_FOUND` |
| Printer's IP changed after a router reboot | Connection refused → `Failed` with `PRINTER_UNREACHABLE`, POS alert after 30 s; the fix is the DHCP reservation, not a server change |
| Kitchen ticket stuck while the agent was offline for 40 minutes | Older than the 15-minute limit → held as `Stale` for a person to print or discard |
| Long receipt (3,000 rows of raster) on a printer with a small buffer | Sent in bands of 256 rows; no garbage or truncated output |
| Attacker submits a printer address `169.254.169.254` or a public IP | `400 VALIDATION_FAILED`: only private LAN ranges or local device paths; the server never connects anyway |
| Data at 100×: Friday rush, 300 jobs a minute in one branch, 500 branches | Claims by index `(TenantId, BranchId, Status, CreatedAt)`; agents fetch at most 20 jobs per call; rendering happens before the job is queued or in the agent, never per request in the API |
| Twice / parallel: the POS sends "print" twice for the same receipt | The second insert hits the partial unique `(TenantId, DocumentRef, Kind, PrinterId) WHERE NOT "IsReprint"` with `ON CONFLICT DO NOTHING`: one job; a second copy needs an explicit reprint (`IsReprint = true`, marked copy) |

## Example — Standard, Bun + Hono + Drizzle

```ts
AgentRoutes.post("/agent/print-jobs/claim", async (C) => {
  const Agent = C.get("Agent")
  const Claimed = await db.update(PrintJobs)
    .set({ Status: "Claimed", ClaimedBy: Agent.Id, ClaimedAt: new Date(), Attempts: sql`${PrintJobs.Attempts} + 1` })
    .where(and(eq(PrintJobs.TenantId, Agent.TenantId), eq(PrintJobs.BranchId, Agent.BranchId),
      inArray(PrintJobs.Id, db.select({ Id: PrintJobs.Id }).from(PrintJobs)
        .where(and(eq(PrintJobs.TenantId, Agent.TenantId), eq(PrintJobs.BranchId, Agent.BranchId),
          sql`("Status" = 'Queued' OR ("Status" = 'Claimed' AND "ClaimedBy" = ${Agent.Id} AND "ClaimedAt" < now() - interval '2 minutes'))`))
        .orderBy(PrintJobs.CreatedAt).limit(20).for("update", { skipLocked: true }))))
    .returning({ Id: PrintJobs.Id, PrinterId: PrintJobs.PrinterId, Payload: PrintJobs.Payload })
  return C.json({ Jobs: Claimed })
})

export function RasterBands(Bitmap: Uint8Array, WidthBytes: number, Rows: number, BandRows = 256) {
  const Out: Uint8Array[] = [Uint8Array.of(0x1b, 0x40)]
  for (let Y = 0; Y < Rows; Y += BandRows) {
    const H = Math.min(BandRows, Rows - Y)
    Out.push(Uint8Array.of(0x1d, 0x76, 0x30, 0x00, WidthBytes & 0xff, WidthBytes >> 8, H & 0xff, H >> 8))
    Out.push(Bitmap.subarray(Y * WidthBytes, (Y + H) * WidthBytes))
  }
  Out.push(Uint8Array.of(0x1d, 0x56, 0x42, 0x00))
  return Buffer.concat(Out)
}

export const DrawerKick = Uint8Array.of(0x1b, 0x70, 0x00, 0x19, 0xfa)
```

`Agent` is set by the device-key middleware. `RasterBands` takes a 1-bit bitmap (576 dots = 72 bytes per row on 80 mm). The agent writes the buffer with `Bun.connect({ hostname, port: 9100, socket: { … } })` for network printers or to the device file for USB, with a 5-second timeout. Cut and drawer bytes shown are the common Epson forms; confirm them in the model's manual.

Other stacks: `node-thermal-printer` or `escpos` packages build the same bytes; browsers can use WebUSB or Web Serial only where the OS has not claimed the device, so an agent stays the reliable path.

## Verify

- [ ] `[M]` An agent key of branch A cannot claim or acknowledge a job of branch B (404).
- [ ] `[M]` No server code opens a socket to a printer address.
- [ ] `[S]` Killing the agent between write and acknowledge leads to a "may not have printed" prompt, not a duplicate.
- [ ] `[S]` Paper-out on a status-capable model marks the job `Failed` within 5 seconds.
- [ ] `[A]` Fleet view lists agents silent for more than 5 minutes during opening hours.

## Pitfalls

- **Port-forwarding 9100 so the cloud can print** → anyone on the internet can print to the branch → outbound agent.
- **Treating a socket write as printed** → lost tickets with a green tick → status check or `Sent` only.
- **Sending a 150 KB raster in one command** → garbage on cheap printers → bands.
- **Automatic reprint after a crash** → double kitchen tickets → journal and a person decides.

## Related

`domains/restaurants/receipts.md` · `domains/restaurants/kitchen-tickets.md` · `domains/restaurants/cash-drawer-shifts.md` · `domains/restaurants/offline-pos.md` · `backend/auth/api-keys.md` · `security/ssrf.md`
