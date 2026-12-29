# Requirements and scope

- **Situation:** "write the requirements", turning a client's WhatsApp voice notes into a scope, "a system like Odoo but simpler", "and of course reports", what goes in the contract annex, the client's new manager reinterprets what was agreed, an e-invoicing or tax requirement nobody can describe, "is this included?".
- **Skip when:** an internal product where the owner decides features week by week (keep a backlog instead); a tender whose requirements are already written (answer them with a compliance matrix, `skills/quote/`).
- **Decision:** the scope is a numbered list of capabilities (`SCOPE-01`…), each one line of role + action + result with measurable acceptance criteria, followed by explicit non-functional numbers, a mandatory out-of-scope list, the items the client must deliver with dates, and the assumptions; it is signed by one named decision maker before the price is final, and anything not on it is a change request. The ID format and section list are defaults when the project has none; the client's own requirement format wins when the contract names it.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Small project, one role or two: SCOPE lines with acceptance, out-of-scope list, client deliverables |
| Standard | Paid client project with several roles or money: roles × data-visibility matrix, non-functional numbers, report specs, screens list |
| Advanced | Tender, government or enterprise: requirement-to-scope traceability, versioned scope document, formal sign-off per module |

## Rules

### Minimum — always, never cut

- One line per capability: `SCOPE-12 — Cashier sells items by barcode or name search and prints an Arabic receipt.` plus 2–5 acceptance criteria a tester can check.
- Banned words in scope: "etc.", "and so on", "full", "complete", "advanced", "like <app>", "all reports". Each is replaced by a list or removed.
- An out-of-scope section is always present and names at least: mobile apps, second language, data migration, integrations not listed, content and data entry, hosting fees, training beyond what is listed, support after the warranty.
- Client deliverables have owners and dates: logo, content, product data in the agreed template, provider accounts (payment, SMS, e-invoicing), domain, app store accounts. A late deliverable moves the delivery date by the same number of days.
- Who may see what is written: roles and, for multi-branch or multi-company clients, which branches each role sees. Default when silent: a user sees only their own branch.
- Scope changes after signing go through `practices/change-requests.md`; voice notes and calls are written into the document and confirmed by email the same day.

### Standard — adds

- Non-functional numbers: users at launch and in a year, branches, rows per year of the biggest table (orders, invoices), devices and browsers, languages and RTL, uptime expectation, data retention.
- Each report is its own SCOPE line: columns, filters, grouping, totals, export format, maximum date range (default 366 days).
- A screens list or rough wireframe per SCOPE line for anything the client will judge visually.
- Legal or tax requirements (Egyptian e-invoice, KSA ZATCA, VAT rates, payroll rules) are written as "per the client's accountant, confirmed by <date>", never guessed into the scope.
- One binding language: if the scope exists in English and Arabic, the document names which one wins.

### Advanced — adds

- Traceability: each tender requirement maps to SCOPE lines and later to UAT scenarios (`quality/testability/uat-checklists.md`).
- Scope document versioned (`v1.0` signed, `v1.1` after approved changes) with a change log.

## Edge cases

| Case | Expected behaviour |
|---|---|
| "Like Odoo but simpler" | The client picks 10–20 capabilities from a list we draft; everything else in the reference product is out of scope by name |
| "And of course the reports" | Each report becomes a SCOPE line with columns and filters, or the scope says "reports: only those listed" |
| The client's new operations manager says the stock module "obviously" includes transfers between branches | The signed SCOPE lines decide; if absent, it is a change request; if our wording was ambiguous, the owner decides whether to absorb it and the wording is fixed |
| Requirement depends on the client's third party (bank API, ETA credentials, a POS vendor) | Written as an assumption plus a client deliverable with a date; the related SCOPE line cannot start before it arrives |
| Branch visibility not discussed in a 12-branch retailer | Default written into scope: a branch manager sees only their branch; head office sees all. Any other rule is the client's written choice. Another branch's record by id returns "not found" (`404`) |
| Client asks for "the admin can see everything, including customers' passwords" | Refused in scope: passwords are never viewable; the admin gets a reset action instead (`security/password-storage-hashing.md`) |
| Data at 100×: client says "a few users" but has 30 branches and 400,000 invoices a year | The non-functional line records 30 branches and 400k invoices/year; lists are paginated and reports bounded to 366 days in the acceptance criteria |
| Twice / parallel: two SCOPE lines contradict (discounts by cashier vs only manager approves discounts) | Resolved before signing; one line wins, the other is rewritten; contradictions never reach development |
| Requirement given only as a 6-minute voice note | Transcribed into SCOPE lines, sent back by email "please confirm by <date>"; unconfirmed lines are not built |
| Client signs scope, then sends a 40-page Excel of "details" | Read against the scope: details that refine an existing line are absorbed; new capabilities are listed as change requests |

## Example — Standard, scope line and sections

```markdown
SCOPE-12 — Point of sale: cashier sells by barcode or Arabic/English name search
Roles: Cashier (own branch), Branch manager (own branch)
Acceptance:
1. Scanning a known barcode adds the item in under 1 s; unknown barcode shows "غير موجود".
2. Totals include VAT per line at the rate in settings; receipt prints on the 80 mm printer in Arabic.
3. A cashier cannot apply a discount above 10%; above that needs a manager PIN.
4. A sale for a quantity above stock is refused with "الكمية غير متاحة".

Non-functional: 12 branches, 25 cashiers, 400,000 sales/year, Chrome on Windows 10+, Arabic RTL first.
Out of scope: mobile app, offline mode, loyalty points, accounting journal, data entry of products.
Client delivers: product list in the template by 2026-01-10; printer model by 2026-01-05.
Assumptions: one currency (EGP); prices include VAT; VAT rate confirmed by the client's accountant.
Binding language: Arabic. Signed by: <name, title, date>.
```

## Verify

- [ ] `[M]` `grep -inE "etc\.|and so on|like (amazon|odoo|talabat)|all reports|إلخ|(^|[[:space:]])الخ([[:space:][:punct:]]|$)"` on the scope document finds nothing.
- [ ] `[M]` Every SCOPE line has acceptance criteria; the out-of-scope and client-deliverables sections exist.
- [ ] `[S]` Non-functional numbers (users, branches, rows/year) are present and each report has columns and filters.
- [ ] `[S]` Branch or company visibility per role is written.
- [ ] `[A]` Every tender requirement maps to at least one SCOPE line.

## Pitfalls

- **Scope as a paragraph of prose** → every sentence is argued at UAT → numbered lines with acceptance.
- **No out-of-scope list** → everything the client imagined is "included" → name the usual suspects.
- **Tax rules guessed by the developer** → wrong invoices in production → accountant confirms in writing.
- **Client deliverables without dates** → you wait, the deadline does not → dated deliverables and the slip rule.

## Related

`practices/estimation.md` · `practices/change-requests.md` · `practices/project-kickoff.md` · `quality/testability/uat-checklists.md` · `backend/auth/rbac.md` · `skills/quote/`
