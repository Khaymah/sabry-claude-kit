# Agent cash-in and cash-out

- **Situation:** a wallet with a network of retail agents (kiosks, phone shops, "ايداع وسحب كاش من اي محل"): the customer hands cash to the agent and the agent's e-float moves to the customer's wallet, or the customer withdraws cash with a code, agent commissions, agents buying float by bank deposit, an agent typing the wrong number, "المحل سحب من محفظتي من غير ما اوافق", agents farming commission.
- **Skip when:** cash collected by our own couriers or loan officers (`domains/fintech/microfinance-loans.md` field receipts, `domains/commerce/shipping.md` COD); paying at a Fawry outlet for an order (`domains/payments-egypt/fawry-reference-pay.md`).
- **Decision:** an agent is a wallet holder whose e-float is a `Wallets` row; cash-in moves value from the agent's wallet to the customer's and cash-out the reverse, each in one transaction with both wallets locked in `Id` order and one balanced journal including fee and commission lines, and a cash-out happens only against a single-use, amount-bound code (or an OTP approval) issued to the customer's own device, never on the agent's word. Agent registration rules, cash limits per agent and per customer, and which licence covers the network are dated rows confirmed with the compliance officer against current CBE rules; names and codes the project uses win, while customer authorisation, atomic debits, identity limits and idempotency stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few trusted agents, cash-in only, manual float top-up |
| Standard | Cash-out codes, commissions, float purchase by bank deposit, agent limits, device binding |
| Advanced | Super-agents and sub-agents, float rebalancing, commission tiers, agent risk scoring and suspension |

## Rules

### Minimum — always, never cut

- Agents are `Agents (Id, TenantId, OwnerIdentityKey, WalletId, Status, Tier, FeeShareBps)`; their float is a `Wallets` row owned by the agent (`OwnerId = Agents.Id`, `domains/fintech/wallets.md`), `Balance >= 0` by `CHECK`. An agent never holds a negative float or a credit line unless the owner designs one.
- Cash-in: lock agent and customer wallets `ORDER BY "Id"`, debit the agent conditionally (`409 INSUFFICIENT_FUNDS` for the agent), credit the customer, consume the customer's `In` limits (`domains/fintech/p2p-transfer-limits.md`, scope `CashIn`), post one journal (Dr `AgentWallet`, Cr `CustomerWallet`; commission Dr `CommissionExpense` Cr `AgentWallet`).
- Cash-out: the customer creates a request in the app for an amount; the server returns a 6-digit code valid 15 minutes, stored only as an HMAC, bound to the customer wallet and amount. The agent submits customer phone, code and amount; the code is consumed by a conditional `UPDATE … WHERE "Status" = 'Open' AND "ExpiresAt" > now()`.
- Cash-out journal: Dr `CustomerWallet` amount + fee, Cr `AgentWallet` amount, Cr `FeeRevenue` fee; the agent's share of the fee is a second pair Dr `FeeRevenue` Cr `AgentWallet` (`domains/fintech/fee-pricing-engine.md` fee sharing). Commission is floored to the piaster; the remainder stays with the platform.
- Every agent request carries an idempotency key generated once per action on the agent device; a timeout is followed by a status inquiry with that key, never by a new request.
- Agent transactions are accepted only from the agent's registered devices and sessions (`backend/auth/rbac.md` role `Agent`); a customer id or wallet of another tenant is `404 CUSTOMER_NOT_FOUND`.
- An agent cannot cash in to or out from a wallet whose identity equals the agent owner's identity: `409 AGENT_SELF_TRANSACTION`.

### Standard — adds

- Wrong code attempts are counted per agent and per customer request in their own committed transaction; 5 failures lock the request and alert, so an agent cannot guess codes. The response to a wrong, expired or used code is the same `409 CASHOUT_CODE_INVALID`.
- Agent limits (`AgentLimits (Tier, Direction, Period, MaxAmountMinor, MaxCount, EffectiveFrom)`) are consumed by the same conditional upserts as customer limits, keyed by agent.
- Float purchase: the agent deposits at the bank; staff or the bank statement match (`domains/accounting/bank-reconciliation.md`) confirm it; the journal Dr `BankSafeguard` Cr `AgentWallet` posts once per bank reference (unique). Float sale back to the bank is a payout (`domains/fintech/payouts.md`).
- Both parties get an SMS per transaction with amount, fee, reference and new balance; the customer's SMS for cash-in shows the agent name, so a fake cash-in is noticed.
- A mistaken cash-in (wrong number) is never reversed by the agent: the recipient approves a return in the app, or compliance decides; the reversal is a new journal referencing the first.
- Commission is earned only on transactions that stay settled: a reversal claws back its commission by a journal, and a cash-in followed by a cash-out of the same funds at the same agent within the configured hours earns no commission on the second leg.

### Advanced — adds

- Super-agents sell float to sub-agents by wallet transfer under the same rules; per-region float reports flag agents likely to run out tomorrow.
- Agent risk score (failed codes, reversal rate, cycling, cash-in to new accounts) suspends an agent automatically above the owner's threshold; suspension blocks new transactions, not withdrawal of the agent's own float.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Cash-in 1,000.00 with agent float 800.00 | `409 INSUFFICIENT_FUNDS` to the agent; customer not credited |
| Cash-out 500.00, fee 1% (5.00), agent share 40% of the fee | Customer debited 505.00; agent credited 500.00 + 2.00; platform keeps 3.00; journal Dr customer 505.00, Cr agent 500.00, Cr fee 5.00, Dr fee 2.00, Cr agent 2.00 sums to zero |
| Agent share of a 3-piaster fee at 40% | 1.2 → agent gets 1 piaster (floor), platform keeps 2 |
| Agent submits the right code with a different amount | `409 CASHOUT_CODE_INVALID`; counts as a failed attempt; the code stays open until expiry or lock |
| Agent's network drops after submitting a cash-out | Status inquiry with the same key returns the result; the agent pays cash only on a success receipt |
| Attacker takes over a customer's wallet and asks a colluding agent for cash | The code comes only from the customer's app; a new device or SIM change blocks cash-out codes for the cooling hours; amounts above a threshold need an OTP to the registered number too |
| Phishing: a caller asks the customer to read the code | Code screen warns "never share with anyone", code is bound to the amount and expires in 15 minutes; one code per open request |
| Customer splits 60,000.00 across five agents and two accounts in a day | Customer limits are per identity across agents and accounts; the pattern feeds `domains/fintech/transaction-monitoring.md` structuring scenarios |
| Agent cashes in to his own second account to farm commission | Same identity refused; cycling between related accounts earns no commission and raises the agent's risk score |
| Agent of tenant A submits a code for a customer of tenant B | `404 CUSTOMER_NOT_FOUND`; nothing consumed |
| Data at 100×: 30,000 agents, 400 transactions a second at month start | Each transaction locks two wallet rows and a few limit rows by key; agent float reports read cached balances; failed-attempt counters are one upsert each |
| Twice / parallel: the same code submitted by two agents at once | The conditional `UPDATE` on the code admits one; the other gets `409 CASHOUT_CODE_INVALID`; the customer is debited once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RedeemCashOut(TenantId: string, AgentId: string, CustomerWalletId: string, Code: string, Amount: bigint, Key: string, BusinessDate: string, Limits: TLimitCheck[]) {
  return db.transaction(async (Tx) => {
    const [Agent] = await Tx.select().from(Agents).where(and(eq(Agents.Id, AgentId), eq(Agents.TenantId, TenantId), eq(Agents.Status, "Active")))
    if (!Agent) throw new AppError("AGENT_NOT_ACTIVE", 403)
    const [Request] = await Tx.update(CashOutRequests).set({ Status: "Redeemed", AgentId, RedeemKey: Key })
      .where(and(eq(CashOutRequests.TenantId, TenantId), eq(CashOutRequests.WalletId, CustomerWalletId), eq(CashOutRequests.CodeHash, HmacCode(Code)),
        eq(CashOutRequests.AmountMinor, Amount), eq(CashOutRequests.Status, "Open"), gt(CashOutRequests.ExpiresAt, sql`now()`)))
      .returning()
    if (!Request) throw new AppError("CASHOUT_CODE_INVALID", 409)
    if (Request.IdentityKey === Agent.OwnerIdentityKey) throw new AppError("AGENT_SELF_TRANSACTION", 409)
    const Locked = await Tx.select().from(Wallets)
      .where(and(eq(Wallets.TenantId, TenantId), inArray(Wallets.Id, [CustomerWalletId, Agent.WalletId]))).orderBy(Wallets.Id).for("update")
    const Customer = Locked.find((W) => W.Id === CustomerWalletId)
    if (!Customer || Locked.length !== 2) throw new AppError("CUSTOMER_NOT_FOUND", 404)
    await ConsumeLimits(Tx, TenantId, Amount, Limits)
    const Share = (Request.FeeMinor * Agent.FeeShareBps) / 10_000n
    await DebitWallet(Tx, TenantId, Customer.OwnerId, Customer.Currency, Amount + Request.FeeMinor, "CashOut", Request.Id)
    await CreditWallet(Tx, TenantId, Agent.Id, Customer.Currency, Amount + Share, "CashOut", Request.Id)
    const CustomerAcc = await AccountOf(Tx, TenantId, "CustomerWallet", Customer.Currency, Customer.OwnerId)
    const AgentAcc = await AccountOf(Tx, TenantId, "AgentWallet", Customer.Currency, Agent.Id)
    const Fee = await AccountOf(Tx, TenantId, "FeeRevenue", Customer.Currency)
    await PostJournal(Tx, TenantId, { Kind: "CashOut", ReferenceType: "CashOutRequest", ReferenceId: Request.Id, BusinessDate }, [
      { AccountId: CustomerAcc, AmountMinor: Amount + Request.FeeMinor },
      { AccountId: AgentAcc, AmountMinor: -Amount },
      { AccountId: Fee, AmountMinor: -Request.FeeMinor },
      { AccountId: Fee, AmountMinor: Share },
      { AccountId: AgentAcc, AmountMinor: -Share },
    ].filter((L) => L.AmountMinor !== 0n))
    return { RequestId: Request.Id }
  })
}
```

The shared wallet helpers, defined once here and called by the other fintech playbooks (`bill-payments.md`, `microfinance-loans.md`, `crowdfunding.md`, `savings-groups-gameya.md`, `payouts.md`):

```ts
export async function AccountOf(Tx: TTx, TenantId: string, Kind: string, Currency: string, OwnerId: string | null = null) {
  const [Row] = await Tx.select({ Id: LedgerAccounts.Id }).from(LedgerAccounts).where(and(eq(LedgerAccounts.TenantId, TenantId), eq(LedgerAccounts.Kind, Kind),
    eq(LedgerAccounts.Currency, Currency), OwnerId === null ? isNull(LedgerAccounts.OwnerId) : eq(LedgerAccounts.OwnerId, OwnerId)))
  if (!Row) throw new AppError("LEDGER_ACCOUNT_NOT_FOUND", 404)
  return Row.Id
}

async function MoveWallet(Tx: TTx, TenantId: string, OwnerId: string, Currency: string, Delta: bigint, ReferenceType: string, ReferenceId: string) {
  if (Delta === 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Amount", Code: "out_of_range" }])
  const Mine = and(eq(Wallets.TenantId, TenantId), eq(Wallets.OwnerId, OwnerId), eq(Wallets.Currency, Currency))
  const [Row] = await Tx.update(Wallets).set({ Balance: sql`${Wallets.Balance} + ${Delta}` })
    .where(and(Mine, Delta < 0n ? and(eq(Wallets.Status, "Active"), sql`${Wallets.Balance} - ${Wallets.Held} >= ${-Delta}`) : ne(Wallets.Status, "Closed")))
    .returning({ Id: Wallets.Id, Balance: Wallets.Balance })
  if (!Row) {
    const [Exists] = await Tx.select({ Id: Wallets.Id }).from(Wallets).where(Mine)
    throw Exists ? new AppError(Delta < 0n ? "INSUFFICIENT_FUNDS" : "WALLET_CLOSED", 409) : new AppError("WALLET_NOT_FOUND", 404)
  }
  await Tx.insert(LedgerEntries).values({ TenantId, WalletId: Row.Id, Amount: Delta, BalanceAfter: Row.Balance,
    IdempotencyKey: `${ReferenceType}:${ReferenceId}:${Delta < 0n ? "out" : "in"}`, ReferenceType, ReferenceId })
  return Row
}

export const DebitWallet = (Tx: TTx, TenantId: string, OwnerId: string, Currency: string, Amount: bigint, ReferenceType: string, ReferenceId: string) =>
  MoveWallet(Tx, TenantId, OwnerId, Currency, Amount > 0n ? -Amount : 0n, ReferenceType, ReferenceId)
export const CreditWallet = (Tx: TTx, TenantId: string, OwnerId: string, Currency: string, Amount: bigint, ReferenceType: string, ReferenceId: string) =>
  MoveWallet(Tx, TenantId, OwnerId, Currency, Amount > 0n ? Amount : 0n, ReferenceType, ReferenceId)
```

Wallets are found by owner (`domains/fintech/wallets.md`: one per `(TenantId, OwnerId, Currency)`), so a caller can never debit a wallet id it does not own; an agent's float wallet is owned by its `Agents.Id`. The entry key `<ReferenceType>:<ReferenceId>:out|in` is unique per wallet, so a replayed reference cannot move money twice. `PostJournal` is `domains/fintech/wallet-double-entry.md`, `ConsumeLimits` and `TLimitCheck` are `domains/fintech/p2p-transfer-limits.md` (the caller passes the customer's `CashOut` checks and the agent's own); the fee was fixed when the customer created the request (`domains/fintech/fee-pricing-engine.md` quote). A failed code attempt is counted by the route in its own transaction after this one throws; a replay with the same `Key` is answered by the idempotency middleware before this runs (`backend/reliability/idempotency.md`). Ran on PostgreSQL 16: two parallel redemptions of one code debit once; the journal of the 500.00 row sums to zero.

Other stacks: a single-use code consumed by a conditional update, then two wallets locked in id order and one journal.

## Verify

- [ ] `[M]` A cash-out without a valid code from the customer's app is impossible through any agent endpoint.
- [ ] `[M]` The same code redeemed twice in parallel debits the customer once.
- [ ] `[M]` Every cash-in and cash-out journal sums to zero, with fee and commission as separate lines.
- [ ] `[S]` Five wrong codes lock the request; the sixth correct one is refused.
- [ ] `[S]` A cash-in to the agent owner's own identity is refused with `409 AGENT_SELF_TRANSACTION`.
- [ ] `[A]` A cash-in then cash-out cycle at one agent earns commission on one leg only.

## Pitfalls

- **Agent-initiated cash-out with a PIN the customer tells the agent** → agents withdraw at will → code or OTP from the customer's own device.
- **Codes stored in plain text or reusable** → staff or logs leak live withdrawal codes → HMAC, single use, amount-bound.
- **Commission rounded half-up on tiny fees** → platform pays more than it earns → floor the share.
- **Retrying a timed-out request as new** → the customer is debited twice → inquire by the same key.

## Related

`domains/fintech/wallets.md` · `domains/fintech/wallet-double-entry.md` · `domains/fintech/p2p-transfer-limits.md` · `domains/fintech/fee-pricing-engine.md` · `domains/fintech/transaction-monitoring.md` · `domains/fintech/payouts.md` · `security/account-takeover-signals.md` · `backend/reliability/idempotency.md`
