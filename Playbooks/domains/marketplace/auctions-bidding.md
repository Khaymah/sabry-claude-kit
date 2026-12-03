# Auctions and bidding

- **Situation:** sellers list items as timed auctions ("مزاد"), buyers bid, minimum increment, reserve price, "buy it now", last-second sniping, two bids at the same moment, the seller bidding on his own item with a second account (shill bidding), the winner never pays, "my bid was higher but he won".
- **Skip when:** fixed-price listings only (`domains/marketplace/multi-vendor-orders.md`); sealed quotes that a buyer awards by hand (`domains/marketplace/rfq-b2b.md`); a live auctioneer app where staff enter the hammer price.
- **Decision:** every bid is accepted or rejected by one conditional `UPDATE` of the auction row (`Status = 'Live'`, `now()` inside the window, amount ≥ the stored `MinNextBidMinor`, bidder not one of the seller's users) that also moves the price, leader and soft-close end in the same statement, with the `Bids` row inserted in the same transaction; the end of an auction is the stored `EndsAt` checked by that statement, never a job flipping a status, and the winner's order is created once from the stored final price. Increments, soft-close seconds, payment deadline and codes are defaults when the project has none; the atomic statement, server time and the self-bid rule are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Timed auctions, manual bids, fixed increment table, winner pays through checkout |
| Standard | Soft close, reserve price, buy-it-now, realtime price, non-paying winners, shill-bid checks |
| Advanced | Proxy (maximum) bids, bidder deposits for high-value lots, second-chance offers, hot-auction queue |

## Rules

### Minimum — always, never cut

- `Auctions(Id, TenantId, VendorId, ListingId, Status, Currency, StartPriceMinor, ReserveMinor, CurrentPriceMinor, MinNextBidMinor, BuyNowMinor, LeaderBidderId, BidCount, StartsAt, EndsAt, SoftCloseSec, Version)`; money in `bigint` minor units (`backend/data/money.md`); `MinNextBidMinor` starts at `StartPriceMinor`.
- A bid is one statement: `UPDATE "Auctions" SET "CurrentPriceMinor" = $amount, "MinNextBidMinor" = $amount + increment, "LeaderBidderId" = $user, "BidCount" = "BidCount" + 1 … WHERE "TenantId" = $t AND "Id" = $id AND "Status" = 'Live' AND now() >= "StartsAt" AND now() < "EndsAt" AND "MinNextBidMinor" <= $amount AND NOT EXISTS (seller's user) RETURNING`. No row back → rejected. Never read the price, compare in JS, then write.
- The increment comes from a dated `BidIncrements(FromMinor, StepMinor)` table and is computed from the bid amount before the statement, so the statement itself stays the only check.
- Time is the database's `now()`; the client's clock and countdown are display only.
- The bidder is the session user; the bid amount is parsed at the edge with `ToMinor` (positive, at most the configured cap, default 10^11 minor units) → otherwise `400 VALIDATION_FAILED`.
- A seller's own users (`VendorUsers` of the auction's vendor) can never bid: excluded inside the statement; a bidder linked to the seller (`IsLinkedParty`: shared verified phone, card fingerprint, device or payout bank account, as in `security/promo-coupon-abuse.md`) → `403 BIDDER_NOT_ELIGIBLE`.
- Every query carries `TenantId`; another tenant's auction id → `404 AUCTION_NOT_FOUND`. Bid history shows masked aliases ("ب***7"), never other bidders' ids, names or phones.

### Standard — adds

- Soft close: the same statement sets `"EndsAt" = GREATEST("EndsAt", now() + "SoftCloseSec" seconds)` (default 120), so a bid in the last two minutes extends the auction and sniping bots gain nothing.
- Closing job every minute: `UPDATE … SET "Status" = CASE WHEN leader AND price ≥ COALESCE(reserve, 0) THEN 'Won' ELSE 'Unsold' END WHERE "Status" = 'Live' AND "EndsAt" <= now()`, 500 rows a run with `SKIP LOCKED`; job lag never lets a late bid in, because bids check `EndsAt` themselves.
- `Won` enqueues `Auction.CreateWinnerOrder` with `DedupeKey = AuctionOrder:<Id>`: one order at `CurrentPriceMinor`, commission stored per line (`domains/marketplace/commissions.md`), payment deadline 48 h; no money moves at bid time.
- Reserve is never sent to clients; the listing shows only "reserve met / not met".
- Buy-it-now is the same kind of statement: `UPDATE … SET "Status" = 'Won', "CurrentPriceMinor" = "BuyNowMinor", "LeaderBidderId" = $user WHERE "Status" = 'Live' AND "BidCount" = 0 AND now() < "EndsAt"`; whichever of a buy-now and a first bid commits first wins.
- Each accepted bid writes an `Events` row (`backend/api/realtime-sse.md`, `{ Type: "AuctionUpdated", EntityId, Version }`) and enqueues an outbid notification after commit.
- Bids are binding: no self-service retraction; staff may void a bid (typo, proven shill) with a reason, and the price and leader are rebuilt from the remaining valid bids under the auction row lock.
- Non-paying winner: order cancelled at the deadline, a strike on the bidder (3 strikes in 180 days → bidding blocked), listing relisted or offered to the next bidder (Advanced).
- Shill signals (a bidder who bids mostly on one seller's auctions and rarely wins, small raises right after a real bid) go to a review queue; never auto-void a live auction on a score alone.
- Rate limit bids per bidder (default 30 per minute) and per auction per bidder (`backend/reliability/rate-limit.md`).

### Advanced — adds

- Proxy bids: the bidder stores a maximum; the auction row is locked (`FOR UPDATE`), the new maximum is compared with the leader's stored maximum, and price = the lower maximum + one increment (capped at the higher maximum); the earlier bidder wins ties.
- High-value lots require a deposit or card authorisation before the first bid (`domains/fintech/wallets.md` holds), released when outbid at close.
- Second-chance offer: the next highest valid bidder may buy at his own highest bid within 24 h; never at the winner's price.
- An auction with a sustained rush (over the p95 budget) takes bids through a per-auction queue processed in order.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two bidders send 1,500.00 at the same millisecond, `MinNextBidMinor` = 1,500.00 | The first commit wins and raises `MinNextBidMinor` to 1,550.00 (step 50.00); the second matches no row → `409 BID_TOO_LOW` with `{ MinNextBidMinor }` |
| Bid at `EndsAt` − 5 s, soft close 120 s | Accepted; `EndsAt` becomes now + 120 s; the closing job sees the new `EndsAt` and leaves the auction `Live` |
| Bid 300 ms after `EndsAt`, closing job not run yet | `409 AUCTION_CLOSED`: the statement checks `now() < "EndsAt"`, the status is irrelevant |
| The seller's staff account bids, or a second account sharing the seller's phone or card | Staff account: excluded in the statement → `403 BIDDER_NOT_ELIGIBLE`; linked account: rejected before the statement with the same code |
| Amount "1500.505", "-10", "1e9" or above the cap | `400 VALIDATION_FAILED` from `ToMinor` and the bound; no row touched |
| Highest bid 9,000.00, reserve 10,000.00 | Closes `Unsold`; no order; the seller may relist; the reserve value was never in any response |
| Buy-it-now and a first bid at the same moment | One guarded update wins; the other gets `409 AUCTION_CLOSED` or `409 BID_TOO_LOW` |
| Winner does not pay in 48 h | Order cancelled by the deadline job; strike recorded once (unique `(TenantId, AuctionId, BidderId)`); auction `Unpaid` |
| Bidder requests `/auctions/:id` of another tenant | `404 AUCTION_NOT_FOUND`; bid history never exposes ids of other bidders |
| Data at 100×: 300 bids/s on one auction in its last minute, 50k live auctions | Each bid holds the row lock for one short transaction (bid insert, update, event and outbox rows: a few ms), so about 300 bids/s on one lot is the ceiling before the Advanced queue; bid history keyset on `(TenantId, AuctionId, AmountMinor DESC, Id)`; listing pages read the denormalised `CurrentPriceMinor`; closing job on partial index `(EndsAt) WHERE "Status" = 'Live'` |
| Twice / parallel: double tap sends the same `ClientBidId` twice | Unique `(TenantId, BidderId, ClientBidId)`: the second insert waits, then returns the first bid; the price moves once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function IncrementFor(PriceMinor: bigint, Steps: { FromMinor: bigint; StepMinor: bigint }[]) {
  let Step = Steps[0].StepMinor
  for (const S of Steps) if (PriceMinor >= S.FromMinor) Step = S.StepMinor
  return Step
}

export async function PlaceBid(Ctx: TCtx, AuctionId: string, AmountMinor: bigint, ClientBidId: string, Steps: TStep[]) {
  const { TenantId, UserId } = Ctx
  if (AmountMinor <= 0n || AmountMinor > MaxBidMinor) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Amount", Code: "out_of_range" }])
  const [A] = await db.select({ VendorId: Auctions.VendorId }).from(Auctions).where(and(eq(Auctions.TenantId, TenantId), eq(Auctions.Id, AuctionId)))
  if (!A) throw new AppError("AUCTION_NOT_FOUND", 404)
  if (await IsLinkedParty(TenantId, UserId, A.VendorId)) throw new AppError("BIDDER_NOT_ELIGIBLE", 403)
  const NextMin = AmountMinor + IncrementFor(AmountMinor, Steps)
  return db.transaction(async (Tx) => {
    const [Bid] = await Tx.insert(Bids).values({ TenantId, AuctionId, BidderId: UserId, AmountMinor, ClientBidId })
      .onConflictDoNothing({ target: [Bids.TenantId, Bids.BidderId, Bids.ClientBidId] }).returning()
    if (!Bid) {
      const [Prev] = await Tx.select().from(Bids).where(and(eq(Bids.TenantId, TenantId), eq(Bids.BidderId, UserId), eq(Bids.ClientBidId, ClientBidId)))
      if (Prev.AuctionId !== AuctionId || Prev.AmountMinor !== AmountMinor) throw new AppError("IDEMPOTENCY_KEY_REUSED", 409)
      return Prev
    }
    const [Won] = await Tx.update(Auctions).set({
      CurrentPriceMinor: AmountMinor, MinNextBidMinor: NextMin, LeaderBidderId: UserId,
      BidCount: sql`${Auctions.BidCount} + 1`, Version: sql`${Auctions.Version} + 1`,
      EndsAt: sql`GREATEST(${Auctions.EndsAt}, now() + make_interval(secs => ${Auctions.SoftCloseSec}))`,
    }).where(and(
      eq(Auctions.TenantId, TenantId), eq(Auctions.Id, AuctionId), eq(Auctions.Status, "Live"),
      sql`now() >= ${Auctions.StartsAt} AND now() < ${Auctions.EndsAt}`, lte(Auctions.MinNextBidMinor, AmountMinor),
      sql`NOT EXISTS (SELECT 1 FROM "VendorUsers" VU WHERE VU."TenantId" = ${TenantId} AND VU."VendorId" = ${Auctions.VendorId} AND VU."UserId" = ${UserId})`,
    )).returning({ Version: Auctions.Version })
    if (!Won) throw await BidRejection(Tx, TenantId, AuctionId)
    await PublishChange(Tx, { TenantId, Type: "AuctionUpdated", EntityId: AuctionId, Version: Won.Version, Audience: `Auction:${AuctionId}` })
    await Enqueue(Tx, TenantId, "Auction.NotifyOutbid", { AuctionId, BidId: Bid.Id })
    return Bid
  })
}
```

`BidRejection` only reads the row to choose the code (`AUCTION_CLOSED` when not `Live` or past `EndsAt`, else `BID_TOO_LOW` with the current `MinNextBidMinor`, else `BIDDER_NOT_ELIGIBLE`); throwing rolls back the `Bids` insert. The insert goes first on purpose: a parallel duplicate waits on the unique index and then returns the stored bid instead of a misleading `BID_TOO_LOW`.

Other stacks: the same single conditional `UPDATE … RETURNING`; on a database without it, lock the auction row, check, write, in one short transaction.

## Verify

- [ ] `[M]` 50 parallel bids of the same amount on one auction: exactly one accepted, 49 `409 BID_TOO_LOW`, `BidCount` = 1.
- [ ] `[M]` A bid one second after `EndsAt` is rejected with the closing job stopped.
- [ ] `[M]` A user of the selling vendor gets `403 BIDDER_NOT_ELIGIBLE`; no response contains the reserve or another bidder's id.
- [ ] `[S]` A bid inside the soft-close window extends `EndsAt`; the closing job leaves it open.
- [ ] `[S]` Running the closing job twice creates one winner order.
- [ ] `[A]` Two proxy maxima of 2,000.00 and 1,800.00 and a 50.00 increment end at 1,850.00 with the first bidder leading.

## Pitfalls

- **`SELECT` the current price, compare in JS, then `UPDATE`** → two equal bids both accepted, two "winners" → one conditional statement.
- **A scheduled job that sets `Ended` and bids that check only the status** → bids accepted during job lag → `now() < "EndsAt"` in the bid statement.
- **Seller check only in the UI** → shill bids from the seller's own staff → excluded in the statement, linked accounts checked on the server.

## Related

`backend/data/concurrency.md` · `security/race-condition-exploits.md` · `security/promo-coupon-abuse.md` · `backend/api/realtime-sse.md` · `domains/marketplace/commissions.md` · `domains/marketplace/multi-vendor-orders.md` · `domains/fintech/wallets.md` · `backend/reliability/rate-limit.md`
