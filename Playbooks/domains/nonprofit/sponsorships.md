# Sponsorships (orphans, students, families)

- **Situation:** a donor sponsors a specific orphan, student or family every month (كفالة يتيم / كفالة طالب / كفالة أسرة), picks from children waiting for a sponsor, gets progress reports and photos, two donors share one child's monthly need, a sponsor stops paying, a child turns 18, "the sponsor asked for the child's address", "two sponsors chose the same child".
- **Skip when:** general monthly giving with no named beneficiary (`domains/nonprofit/recurring-donations.md`), or the organisation pools sponsorship money and never links a donor to a person.
- **Decision:** a sponsorship links a sponsor's recurring pledge to one beneficiary's monthly need held on a `SponsorshipSlots` row, and coverage is taken by one guarded `UPDATE … WHERE "CoveredMinor" + $amount <= "NeedMinor"`, so a child is never over-sponsored; sponsor money goes to the programme's restricted fund, the child's stipend is paid from that fund by the case decision whether or not this month's sponsor charge succeeded, and the sponsor sees only a consented, minimal profile, never contact details. Grace months, age limits and codes are defaults when the project has none; the organisation's child-protection policy and the owner's rules win; the coverage guard, the tenant filter and the data minimum are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One sponsor per child, staff match sponsors by hand |
| Standard | Donors choose online, shared sponsorships, lapses, progress reports, end of sponsorship |
| Advanced | Several programmes and countries, sponsor letters and gifts through the organisation, waiting-list priority rules |

## Rules

### Minimum — always, never cut

- `SponsorshipSlots(Id, TenantId, PersonId, ProgrammeId, NeedMinor, CoveredMinor CHECK (0 <= "CoveredMinor" AND "CoveredMinor" <= "NeedMinor"), Status: Open | Full | Closed, Version)`, one live slot per person (partial unique `(TenantId, PersonId) WHERE "Status" <> 'Closed'`).
- `Sponsorships(Id, TenantId, SlotId, SponsorId, PledgeId, AmountMinor, StartsOn, EndsOn null, Status: Active | Lapsed | Ended, EndReason)`; partial unique `(TenantId, SlotId, SponsorId) WHERE "Status" = 'Active'`.
- Taking a share: guarded relative update on the slot (amount ≥ the programme minimum, integer piasters); no row → `409 SPONSORSHIP_FULL`. Ending or lapsing gives the share back in the same transaction with `"CoveredMinor" - $amount` and `"Status" = 'Open'`.
- The pledge's fund is the programme's restricted fund (`domains/nonprofit/zakat-campaigns.md`); sponsor money is never paid straight to the guardian from the card charge.
- Sponsor-visible profile: first name, age in years, governorate, school stage, and a photo only when the guardian's consent covers it. Never surname, national ID, address, school name, phone or health details; the sponsor API selects a fixed column list (`security/mass-assignment.md` for the reverse direction).
- Sponsors read only their own sponsorships (`WHERE "SponsorId" = $me`); a child, slot or report id outside them → `404`. Browsing waiting children goes through a listing that returns profile tokens, not person ids.

### Standard — adds

- The waiting list orders open slots by programme priority then `WaitingSince`; online choice shows at most 20 at a time, randomised within equal priority, so the first children are not always the same.
- Stipends: a monthly job pays each approved beneficiary from the programme fund per the case decision (`domains/nonprofit/beneficiary-cases.md`); a sponsor's failed charge never stops the child's stipend in that month.
- Lapse: after N consecutive unpaid periods (default 2: `Missed` or `Failed` donations, or the pledge `Paused` that long) the sponsorship becomes `Lapsed`, its share returns to the slot, staff are told and the sponsor gets one message offering to resume; the child returns to the waiting list.
- End: the case decision's end date (age limit, family situation improved, child left the programme) ends every sponsorship of the slot; the sponsor is told and offered another child; the pledge is never moved to another child without the sponsor's choice.
- Progress reports and photos are drafts until a staff member approves them; approved reports are shown to the child's current sponsors only, and reports from before a sponsorship started are not shown to a new sponsor.
- Letters and gifts go through the organisation; free text from sponsors is reviewed before delivery, and no sponsor contact details are passed to the family.
- Need changes (school fees rise) are a `Version`-checked edit; a new need lower than `CoveredMinor` is refused with `409 NEED_BELOW_COVERED` until shares are reduced by agreement.

### Advanced — adds

- Programme rules per country or region (currency, age limit, stipend frequency) as dated rows.
- Sponsor visits to a child are a supervised appointment requested through staff, never arranged by message.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two donors choose the last 500.00 EGP of one child's 1,500.00 need at the same second | The guarded update lets one through; the other gets `409 SPONSORSHIP_FULL` and is shown other children |
| Donor offers 2,000.00 for a need of 1,500.00 | `409 SPONSORSHIP_FULL` for the slot; the extra can be a separate general or programme donation |
| Sponsor misses two months in a row | Sponsorship `Lapsed`, share returned, child back on the waiting list; the child's stipend continued both months |
| Child turns 18 per the programme rule | Case decision ends the slot; all sponsorships `Ended` with `EndReason = AgeLimit`; sponsors offered another child |
| Sponsor asks support for the child's address or phone | Not available in any sponsor endpoint; support screens show the same minimal profile to sponsor-facing staff |
| Guardian withdraws photo consent | Photo removed from sponsor views at once; reports with photos re-reviewed |
| Sponsor of tenant A requests a report id of tenant B or of a child they do not sponsor | `404`; same body as a missing id |
| Attacker walks profile ids to collect children's photos | Listing returns short-lived profile tokens; sequential guessing finds nothing; rate limit on the listing → `429` |
| Data at 100×: 60k children, 90k sponsorships, monthly run | Slot changes are single-row updates; the stipend job reads approved cases by `(TenantId, ProgrammeId, Status)` in batches of 500; reports keyset-paged per sponsor |
| Twice / parallel: sponsor double-clicks "sponsor" | Partial unique `(TenantId, SlotId, SponsorId) WHERE Active` plus the request's idempotency key: one sponsorship, one share taken |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function Sponsor(Ctx: TCtx, In: { SlotId: string; AmountMinor: bigint; PledgeId: string }) {
  if (In.AmountMinor < 10_000n || In.AmountMinor > 10_000_000n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "AmountMinor", Code: "out_of_range" }])
  return db.transaction(async (Tx) => {
    const Taken = await Tx.update(SponsorshipSlots)
      .set({ CoveredMinor: sql`${SponsorshipSlots.CoveredMinor} + ${In.AmountMinor}`, Status: sql`CASE WHEN ${SponsorshipSlots.CoveredMinor} + ${In.AmountMinor} = ${SponsorshipSlots.NeedMinor} THEN 'Full' ELSE 'Open' END`, Version: sql`${SponsorshipSlots.Version} + 1` })
      .where(and(eq(SponsorshipSlots.TenantId, Ctx.TenantId), eq(SponsorshipSlots.Id, In.SlotId), eq(SponsorshipSlots.Status, "Open"),
        sql`${SponsorshipSlots.CoveredMinor} + ${In.AmountMinor} <= ${SponsorshipSlots.NeedMinor}`))
      .returning({ Id: SponsorshipSlots.Id })
    if (Taken.length === 0) {
      const [Exists] = await Tx.select({ Id: SponsorshipSlots.Id }).from(SponsorshipSlots).where(and(eq(SponsorshipSlots.TenantId, Ctx.TenantId), eq(SponsorshipSlots.Id, In.SlotId)))
      throw Exists ? new AppError("SPONSORSHIP_FULL", 409) : new AppError("SLOT_NOT_FOUND", 404)
    }
    const [Row] = await Tx.insert(Sponsorships).values({ TenantId: Ctx.TenantId, SlotId: In.SlotId, SponsorId: Ctx.UserId, PledgeId: In.PledgeId, AmountMinor: In.AmountMinor, StartsOn: sql`(now() AT TIME ZONE 'Africa/Cairo')::date`, Status: "Active" })
      .onConflictDoNothing().returning({ Id: Sponsorships.Id })
    if (!Row) throw new AppError("ALREADY_SPONSORING", 409)
    return Row
  })
}

export const SponsorProfileColumns = { FirstName: SponsorshipProfiles.FirstName, AgeYears: SponsorshipProfiles.AgeYears, Governorate: SponsorshipProfiles.Governorate, SchoolStage: SponsorshipProfiles.SchoolStage, PhotoFileId: SponsorshipProfiles.ConsentedPhotoFileId }
```

The `ALREADY_SPONSORING` throw rolls back the share taken in the same transaction. The route resolves the profile token to `SlotId` and checks the pledge belongs to the caller (`PledgeId` loaded with `SponsorId = $me`) before calling. `SponsorshipProfiles` is a view over the person with only those columns; the sponsor API has no path to `Persons`.

Other stacks: the same conditional update and check constraint in any SQL database.

## Verify

- [ ] `[M]` 10 parallel sponsors of 500.00 on a 1,500.00 need: 3 succeed, `CoveredMinor` 150,000, never above.
- [ ] `[M]` No sponsor endpoint response contains a surname, national ID, address or phone (schema test over the response types).
- [ ] `[S]` Two missed donations lapse the sponsorship and return the share; the stipend job still pays the child.
- [ ] `[S]` An ended slot ends all its sponsorships and notifies each sponsor once.
- [ ] `[A]` A sponsor letter is not delivered before staff approval.

## Pitfalls

- **"Already sponsored?" checked in JS** → two sponsors over-cover one child → guarded update on the slot.
- **Stipend tied to the sponsor's charge** → the child loses support when one card fails → pay from the programme fund by case decision.
- **Full beneficiary record behind the sponsor screen** → children's addresses exposed → a view with the minimal consented columns.
- **Sponsor money silently moved to another child** → donor trust and consent broken → the sponsor chooses.

## Related

`domains/nonprofit/recurring-donations.md` · `domains/nonprofit/beneficiary-cases.md` · `domains/nonprofit/zakat-campaigns.md` · `backend/data/concurrency.md` · `security/personal-data.md`
