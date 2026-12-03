# Card machines at the counter

- **Situation:** the cashier takes cards on a POS card machine (ماكينة الفيزا) from a bank or a provider (Geidea, Paymob, NBE, Banque Misr, CIB), an integrated terminal that receives the amount from our POS versus a standalone one where the cashier types it, tap-on-phone (SoftPOS), "the machine approved but the POS froze", the cashier typed 1,500 instead of 150, the end-of-day batch on the machine doesn't match the shift, refunding a card sale at the counter.
- **Skip when:** online card payment (`domains/payments-egypt/gateway-checkout.md`); the sale, tenders and close themselves (`domains/retail/pos-sale-flow.md`, `domains/restaurants/pos-orders.md`), which this file extends for the `Card` tender only.
- **Decision:** a card tender is a POS `Payments` row (`Tender = 'Card'`) created `Pending` with a `TerminalRequestId` and the amount from the open order before the terminal is asked; an integrated terminal (local ECR link or the provider's cloud API) receives that amount and its answer (approval code, RRN, masked card) is applied by a conditional update, while a standalone terminal's tender is accepted only when the cashier enters the approval code, RRN and last 4 from the slip for at most the remaining due (approved plus pending tenders counted); card data stays in the terminal, and each terminal's end-of-day batch report is matched to our approved card tenders, with differences recorded as variances, never as edits. Terminal protocols, fields and settlement rules are the bank's or provider's: confirm in their integration guide; names and codes the project uses win, while no card data in our system, one charge per request and the tenant and branch scope are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One shop, standalone machine, slip details typed by the cashier |
| Standard | Integrated terminals per till, unknown-outcome recovery, daily batch matching, refunds and voids on the terminal |
| Advanced | Hundreds of terminals, SoftPOS on staff phones, automatic import of the provider's settlement files |

## Rules

### Minimum — always, never cut

- No card number, track data, PIN or CVV ever enters our POS, API or logs; we store at most brand, last 4, approval code, RRN, terminal id, batch number and the masked card the terminal prints. PCI scope stays with the terminal and acquirer.
- The `Card` payment row is inserted `Pending` with its amount (the order's remaining due, never more) and committed before the terminal is asked; the order is not closed on a card tender until it is `Approved`.
- One `TerminalRequestId` per cashier action, reused on every retry of that action; a timeout or crash is resolved by asking the terminal or provider for that id, never by sending a second sale.
- Standalone terminals: `ApprovalCode` 6 letters or digits, `Rrn` 12 letters or digits (confirm the format your acquirer prints), `Last4` 4 digits, amount equal to the tender amount; anything else → `400 VALIDATION_FAILED`. Unique `(TenantId, TerminalId, Rrn)`: one slip can be entered once.
- `TerminalId` must belong to the register's branch and tenant; another branch's terminal → `409 TERMINAL_NOT_IN_BRANCH`, another tenant's → `404 TERMINAL_NOT_FOUND`.

### Standard — adds

- `Terminals (TenantId, BranchId, RegisterId, Provider, Mode ('Integrated'|'Standalone'|'SoftPos'), ProviderTerminalId, Status)`; pairing a terminal to a register needs the branch-manager permission and is audited.
- Integrated flow: insert `Pending`, commit, send the sale with amount and `TerminalRequestId`; `Approved` → set code, RRN, last 4 with `WHERE "Status" = 'Pending'`; `Declined` → `Declined`, the cashier picks another tender; no answer in the terminal's timeout (default 120 s) → status inquiry by `TerminalRequestId` before the cashier may try again.
- Partial approval (prepaid or some debit cards): the tender is recorded for the approved amount only; the remainder stays due.
- Amount typed wrong on a standalone terminal (slip ≠ tender): the tender is refused; the supervisor voids the slip on the terminal the same day and the cashier records the correct sale.
- Void vs refund: before the terminal's batch is closed, a void on the terminal with the original RRN cancels it (our row `Voided`); after the batch, a refund on the terminal with the original RRN, recorded as a `Refunds` row (`domains/payments-egypt/gateway-refunds-voids.md` states). Refunds go to the same card; the terminal enforces it.
- Batch matching: each terminal's end-of-day batch (number, count, total, from the terminal print or the provider's report) is stored in `TerminalBatches` unique `(TenantId, TerminalId, BatchNo)` and compared with approved card tenders of that terminal since the previous batch; any difference opens a variance for the branch manager (`domains/retail/cashier-shift-z-report.md`), and settlement to the bank is matched later (`domains/fintech/reconciliation.md`).
- Offline POS (`domains/restaurants/offline-pos.md`): a locally linked terminal still works; the card payment row is created locally with a client-generated id and synced; the id is the idempotency key on the server.
- Terminal fees (MDR) are dated rates per terminal contract (`domains/payments-egypt/method-fees-surcharges.md`).

### Advanced — adds

- Provider settlement files imported daily per merchant id and matched by RRN; card tenders missing from settlement after the lag are alerted.
- SoftPOS devices are registered terminals bound to one staff user and branch; a lost phone is disabled centrally.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Terminal approved, the POS crashed before saving | Row is `Pending` with `TerminalRequestId`; on restart the till asks the terminal by that id and marks it `Approved`; no second charge |
| Cloud terminal API times out | Row stays `Pending`; inquiry decides; the cashier sees "checking the machine", not "try again" |
| Cashier typed 1,500.00 on a standalone machine for a 150.00 sale | Slip amount above the remaining due: `409 TENDER_EXCEEDS_DUE`; supervisor voids on the terminal before the batch closes |
| Same slip entered by two cashiers | Unique `(TenantId, TerminalId, Rrn)`: the second gets `409 SLIP_ALREADY_RECORDED` |
| Card declined | Row `Declined`; the order stays `Open`; another card is a new request id |
| Prepaid card approves 80.00 of 120.00 | Tender recorded at 80.00; 40.00 still due |
| Batch on the machine shows 42 sales / 18,450.00, ours 41 / 18,200.00 | Variance of one sale and 250.00 opened for the branch manager; no tender is edited |
| Refund after the batch closed | Refund on the terminal with the original RRN, `Refunds` row; never a void |
| Branch B register uses branch A's terminal id, or another tenant's terminal id | `409 TERMINAL_NOT_IN_BRANCH` / `404 TERMINAL_NOT_FOUND`; nothing recorded |
| Old card tenders stored with only an approval code | Kept as is, matched by amount and time with a "weak match" flag; new tenders require the RRN |
| Data at 100×: 300 branches, 2,000 card sales per branch a day | Batch matching is one grouped query per terminal on `Payments (TenantId, TerminalId, Status, ApprovedAt)`; settlement import in batches; no per-sale lookup |
| Twice / parallel: cashier presses "Card" twice | The order row lock finds the `Pending` card payment for the same amount and reuses its `TerminalRequestId`; the terminal receives one sale |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Slip = z.object({
  TerminalId: z.uuid(), ApprovalCode: z.string().regex(/^[A-Za-z0-9]{6}$/), Rrn: z.string().regex(/^[A-Za-z0-9]{12}$/),
  Last4: z.string().regex(/^\d{4}$/), AmountMinor: z.string().regex(/^\d{1,15}$/).transform(BigInt),
})

export async function RecordStandaloneSlip(Ctx: TPosContext, OrderId: string, Body: unknown) {
  const Input = Slip.safeParse(Body)
  if (!Input.success) throw new AppError("VALIDATION_FAILED", 400, Input.error.issues)
  return db.transaction(async (Tx) => {
    const [Terminal] = await Tx.select({ BranchId: Terminals.BranchId, Mode: Terminals.Mode }).from(Terminals)
      .where(and(eq(Terminals.Id, Input.data.TerminalId), eq(Terminals.TenantId, Ctx.TenantId), eq(Terminals.Status, "Active")))
    if (!Terminal) throw new AppError("TERMINAL_NOT_FOUND", 404)
    if (Terminal.BranchId !== Ctx.BranchId) throw new AppError("TERMINAL_NOT_IN_BRANCH", 409)
    if (Terminal.Mode !== "Standalone") throw new AppError("TERMINAL_NOT_STANDALONE", 409)
    const [Order] = await Tx.select().from(Orders)
      .where(and(eq(Orders.Id, OrderId), eq(Orders.TenantId, Ctx.TenantId), eq(Orders.BranchId, Ctx.BranchId))).for("update")
    if (!Order) throw new AppError("ORDER_NOT_FOUND", 404)
    if (Order.Status !== "Open") throw new AppError("ORDER_NOT_OPEN", 409)
    const [Paid] = await Tx.select({ Sum: sql<string>`COALESCE(SUM(${Payments.AmountMinor}), 0)::text` }).from(Payments)
      .where(and(eq(Payments.TenantId, Ctx.TenantId), eq(Payments.OrderId, OrderId), inArray(Payments.Status, ["Approved", "Pending"])))
    if (Input.data.AmountMinor <= 0n || Input.data.AmountMinor > Order.TotalMinor - BigInt(Paid.Sum)) throw new AppError("TENDER_EXCEEDS_DUE", 409)
    const [Row] = await Tx.insert(Payments).values({
      TenantId: Ctx.TenantId, OrderId, Tender: "Card", Status: "Approved", AmountMinor: Input.data.AmountMinor,
      TerminalId: Input.data.TerminalId, ApprovalCode: Input.data.ApprovalCode, Rrn: Input.data.Rrn, Last4: Input.data.Last4, RecordedBy: Ctx.UserId,
    }).onConflictDoNothing({ target: [Payments.TenantId, Payments.TerminalId, Payments.Rrn], where: sql`"Rrn" IS NOT NULL` }).returning({ Id: Payments.Id })
    if (!Row) throw new AppError("SLIP_ALREADY_RECORDED", 409)
    return Row
  })
}
```

The unique index on `(TenantId, TerminalId, Rrn)` covers only card rows (`WHERE "Rrn" IS NOT NULL`), and `onConflictDoNothing` names the same `where`. A slip on an integrated terminal is refused (`409 TERMINAL_NOT_STANDALONE`): its tender comes only from the terminal's answer. A `Pending` card tender counts against the remaining due until it resolves. Integrated terminals use the same row with `Status = 'Pending'` and `TerminalRequestId` first, then the adapter call after commit.

## Verify

- [ ] `[M]` `grep` of logs and tables finds no 13–19 digit card numbers.
- [ ] `[M]` Killing the POS between terminal approval and save, then restarting, leaves one approved tender and one terminal sale.
- [ ] `[M]` Entering the same RRN twice returns `409`; a slip amount above the remaining due returns `409`.
- [ ] `[S]` A seeded batch with one extra sale opens one variance and changes no tender.
- [ ] `[S]` Another branch's terminal returns `409 TERMINAL_NOT_IN_BRANCH`; another tenant's returns `404`.

## Pitfalls

- **Closing the sale when the cashier says "it went through"** → unpaid goods leave → approved terminal answer or a full slip entry.
- **Retrying a timed-out sale as a new request** → the customer is charged twice → inquire by the same `TerminalRequestId`.
- **Editing tenders to match the batch** → the real discrepancy disappears → variance rows.
- **Voiding after the batch closed** → the terminal rejects it and staff improvise → refund with the original RRN.

## Related

`domains/retail/pos-sale-flow.md` · `domains/restaurants/pos-orders.md` · `domains/retail/cashier-shift-z-report.md` · `domains/payments-egypt/gateway-refunds-voids.md` · `domains/fintech/reconciliation.md` · `domains/restaurants/offline-pos.md`
