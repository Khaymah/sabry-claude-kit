# Build or buy

- **Situation:** "should we build our own or use a service", auth, payments, email, SMS, search, chat, CMS, invoicing, maps, analytics, an ERP or CRM SaaS, "the client does not want monthly fees", open-source self-hosted versus a managed service, a vendor quote in dollars.
- **Skip when:** the client's contract already names the product; choosing between two small libraries for a few functions (`practices/dependency-management.md`).
- **Decision:** buy (a managed service or a mature library) for anything that is not the client's differentiator and carries security, compliance or deliverability risk: card handling, email and SMS delivery, maps and geocoding data, error tracking, cryptography. Build the client's business rules, workflows and data model. Every bought service sits behind our adapter, our database keeps the business record (the vendor is never our only copy of orders, customers or invoices), and the choice is recorded through the `architecture-decision` skill with a 3-year cost, data location, limits and a tested exit path. The owner's decision wins once the costs are on the table.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Never-build list applied; adapter plus our own records for anything bought |
| Standard | Written comparison with 3-year cost at 1×, 10× and 100× volume, a 1–2 day spike, exit path checked |
| Advanced | A second provider as failover for capabilities whose outage cost is measured |

## Rules

### Minimum — always, never cut

- Never build: card data handling (use the gateway's hosted page or fields), cryptographic primitives, an outbound mail server for transactional email, an SMS gateway, map data.
- Always build: pricing, discounts, approvals, workflows, reports the client sells on; they are the product.
- Bought services are called through one adapter (`architecture/ports-adapters.md`); their ids are stored as external references next to our own rows.
- Our database keeps every business record; a vendor outage or exit never loses an order, invoice or customer.
- Vendor credentials live in `SystemSettings` as encrypted secrets (`security/secrets.md`); the vendor receives only the fields it needs.

### Standard — adds

- Compare on: 3-year cost (subscription or usage at 1×, 10× and 100× of today's volume, plus integration and maintenance hours), Arabic and RTL support where users see it, Egyptian payment methods where money moves, data location (`architecture/data-residency-multi-region.md`), rate limits, export of our data, and the vendor's health (age, funding or maintainers, release activity).
- Price in the currency the client pays in: dollar-priced vendors are shown in EGP at today's rate and at a stress rate the owner picks.
- A spike of 1–2 days proves the top three requirements against the real API before any commitment.
- Self-hosted open source counts its operations: install, upgrades, backups, monitoring, security patches, on our VPS default.
- The exit path is checked, not assumed: the export format exists and a sample export imports into our schema.

### Advanced — adds

- Failover provider behind the same port for SMS, email or payments when an hour of outage costs more than the second integration.
- Yearly review of usage-priced vendors against the cost of building, using real invoices.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Client wants "no monthly fees", so we build email delivery | 3-year cost table shows our hours plus deliverability risk; owner decides; recorded in the ADR |
| Vendor prices in dollars, client earns EGP | Cost shown at today's rate and at the stress rate; usage caps in the adapter so a spike cannot run up the bill |
| Search SaaS mangles Arabic (no normalization of ة/ه or ى/ي) | Disqualified for user-facing search; Postgres with `NameKeyV2` (`backend/data/search.md`) |
| CRM SaaS would hold the only copy of customers | Rejected as designed; our `Customers` table is the record, the CRM is synced through the adapter |
| Vendor triples its price or shuts down | Adapter plus our records: a new adapter in weeks; the tested export moves history |
| Building our own login with SSO and SAML for an enterprise client | Bought or a mature library; plain email and password stays in-house with `Bun.password` and `backend/auth/sessions.md` |
| Attacker: vendor dashboard leaks tenant data, or a compromised vendor key | Minimum fields sent, key rotatable without downtime, vendor listed as a sub-processor; incident follows `practices/incident-postmortem.md` |
| Data at 100×: SMS per message, LLM tokens, email per thousand | Cost modeled at 10× and 100×; price tiers and cliffs marked; the point where building or a cheaper provider pays is written down |
| Twice / parallel: two features pick two different email providers | One provider per capability unless a failover was decided; the second integration is removed |
| An open-source library with no release in two years | Treated as a fork we maintain; counted as build in the cost table |

## Example — Standard, decision record and external references

```md
## Decision: transactional email — buy (provider A)
| Option | Year 1 | Year 3 (10× volume) | Arabic | Data location | Exit |
|---|---|---|---|---|---|
| Provider A | 4,800 EGP | 38,000 EGP | n/a | EU | Message log export, swap adapter |
| Self-hosted MTA | 90 h setup | 40 h/yr + IP reputation risk | n/a | Our VPS | n/a |
Rates: USD at today's rate and at the owner's stress rate. Review: 2027-12.
```

```ts
export const ExternalRefs = pgTable("ExternalRefs", {
  TenantId: uuid("TenantId").notNull(),
  System: text("System").notNull(),
  EntityType: text("EntityType").notNull(),
  ExternalId: text("ExternalId").notNull(),
  InternalId: uuid("InternalId").notNull(),
  CreatedAt: timestamp("CreatedAt", { withTimezone: true }).notNull().defaultNow(),
}, (T) => [
  primaryKey({ columns: [T.TenantId, T.System, T.EntityType, T.ExternalId] }),
  uniqueIndex("ExternalRefsInternal").on(T.TenantId, T.System, T.EntityType, T.InternalId),
])
```

The figures in the record are placeholders for the shape; real ones come from the vendor's current price page and our volumes. `ExternalRefs` is shared with `architecture/anti-corruption-layer.md`.

Other stacks: the decision and the reference table are stack-independent.

## Verify

- [ ] `[M]` No card number, CVV or raw card field reaches our servers (gateway hosted page or fields only).
- [ ] `[M]` Every bought service is called from one adapter folder; `grep` for its SDK finds nothing elsewhere.
- [ ] `[S]` The ADR has a 3-year cost at 1×, 10× and 100×, data location and an exit test result.
- [ ] `[S]` A sample export from the vendor imports into our tables.
- [ ] `[A]` Failover test: with the primary provider stubbed down, messages go through the secondary.

## Pitfalls

- **Building commodity infrastructure to save a subscription** → months of work and a worse result → buy, spend the time on the client's rules.
- **Buying the core of the product** → the client's differentiator locked in a vendor's limits → build what they sell on.
- **Vendor as the system of record** → data loss or lock-in on exit → our database keeps the record.
- **Cost at today's volume only** → usage pricing explodes after launch → model 10× and 100×.

## Related

`architecture/ports-adapters.md` · `architecture/anti-corruption-layer.md` · `practices/dependency-management.md` · `backend/reliability/outbound-calls.md` · `architecture/data-residency-multi-region.md` · `security/secrets.md`
