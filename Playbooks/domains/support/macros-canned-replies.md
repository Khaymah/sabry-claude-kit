# Macros and canned replies

- **Situation:** saved replies agents insert with a shortcut ("/refund"), "ردود جاهزة" in Arabic and English, placeholders such as the customer's first name and the ticket number, macros that also set status, priority or tags, personal versus team macros, "the reply went out with {{FirstName}} in it", "a macro closed a ticket the agent was not allowed to close", which macros are used most.
- **Skip when:** documents generated from templates (`backend/workflows/document-templates-merge.md`), or WhatsApp business-initiated templates that Meta approves (`domains/messaging/whatsapp.md`); this file covers agent reply snippets inside the helpdesk and inbox.
- **Decision:** a macro is a tenant row (shared by team or personal to one agent) with a reply body using only placeholders from a fixed catalog, validated at save, plus an optional list of allow-listed actions; applying it is preview then send by the agent, never automatic: the server renders the body in one pass from a view model built for that ticket (escaped per channel, per-placeholder fallbacks, never raw braces), and on send the reply and every action run in one transaction through the normal guarded functions with the agent's own permissions, so a forbidden or invalid action rolls everything back. Names and defaults apply when the project has none; the owner's rules win. Tenant filter, the placeholder catalog, permission checks per action and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Shared text snippets with a few placeholders |
| Standard | Personal and team macros, actions (status, priority, tags, team), languages, usage stats, versions |
| Advanced | Hundreds of macros, approval for shared macros, suggestions by ticket category, macros per channel |

## Rules

### Minimum — always, never cut

- `Macros(TenantId, Id, Scope, OwnerId, TeamId, Name, Shortcut, Language, Body, Fallbacks jsonb, Actions jsonb, Visibility, Version, IsActive)`; `Scope` is `Shared` or `Personal`; a personal macro is visible only to its owner, a shared one to the team's agents. Another agent's personal macro or another tenant's macro → `404`.
- Placeholders are `{{Group.Field}}` from a catalog in code (`Customer.FirstName`, `Customer.Name`, `Ticket.Number`, `Ticket.Subject`, `Agent.FirstName`, `Order.Number`); an unknown placeholder, triple braces or any other syntax → `400 VALIDATION_FAILED` at save, naming it.
- Rendering is one pass over the stored body: inserted values are never scanned again, so a customer named `{{Agent.Name}}` stays literal text.
- Missing values use the macro's fallback for that placeholder (default `""` with the surrounding words written to read well); a rendered body never contains `{{`.
- Body 1–5,000 characters, name 1–100, shortcut `^[a-z0-9-]{2,30}$` unique on `(TenantId, Scope, TeamId, OwnerId, Language, Shortcut) NULLS NOT DISTINCT` (PostgreSQL 15+; shared macros have no owner; twins in two languages share a shortcut) → else `400 VALIDATION_FAILED`.

### Standard — adds

- Values are plain text in the view model; the channel adapter escapes for HTML email and leaves WhatsApp and SMS as text (`domains/messaging/email.md`); the view model never includes internal notes, other customers' data or secrets.
- Preview: `POST /tickets/:Id/macros/:MacroId/preview` renders against the ticket (loaded with tenant and the agent's scope) and returns the body and the planned actions, each marked allowed or not for this agent and ticket state; nothing changes.
- Send: the agent's edited body goes through the normal reply path (`AgentReply` in `domains/support/helpdesk-tickets.md`, with its `ClientRequestId`), and the actions run in the same transaction through `Transition()`, the priority and tag functions and the guarded assignment; a missing permission → `403 MACRO_ACTION_FORBIDDEN`, an invalid transition → `409 INVALID_TRANSITION`, and neither the reply nor any action is saved.
- Actions are an allow-list: `SetStatus`, `SetPriority`, `AddTags`, `RemoveTags`, `AssignTeam`, `AddInternalNote`; anything else is rejected at save. A macro with `Visibility = Internal` adds a note and never sends to the customer.
- Channel rules apply at send: a WhatsApp ticket outside the 24-hour window cannot take a free-text macro (`409 WHATSAPP_WINDOW_CLOSED`, offer a template); bodies longer than the channel limit are rejected before sending.
- Language: a macro has a `Language`; the picker shows the ticket's language first and a twin macro (same `Shortcut`, other language) is offered as a switch.
- Editing a shared macro bumps `Version` and keeps the old body in `MacroVersions`; `MacroUses(TenantId, MacroId, Version, TicketId, AgentId, UsedAt)` records each send for stats and for "which text did the customer get".
- Creating or editing shared macros needs `Macros.ManageShared`; personal macros need only the agent's own session.

### Advanced — adds

- Shared macros go through a review before activation (`backend/workflows/approvals.md`) when the tenant enables it.
- Suggested macros by ticket category and past use; suggestions never auto-send.
- Knowledge-base links as a catalog placeholder resolving to the public URL of a `Public` article only (`domains/support/knowledge-base.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer with no first name on file | The fallback is used ("عميلنا العزيز"); no `{{` reaches the customer |
| Customer's name is `{{Agent.Name}} <b>hi</b>` | Inserted once as literal text; escaped in the email; no second substitution |
| Macro saved with `{{Customer.NationalId}}` or `{{{Ticket.Subject}}}` | `400 VALIDATION_FAILED` naming the placeholder |
| Agent without `Tickets.SetPriority` applies a macro that sets Urgent and replies | `403 MACRO_ACTION_FORBIDDEN`; the reply is not sent; nothing changes |
| Macro sets `Solved` on a ticket that was merged a second ago | `409 INVALID_TRANSITION`; the reply and the other actions are rolled back |
| Agent opens another agent's personal macro id, or another tenant's | `404` |
| WhatsApp ticket, customer's last message 30 hours ago | `409 WHATSAPP_WINDOW_CLOSED`; the agent is offered approved templates |
| Shared macro edited while an agent has its preview open | Send uses the agent's edited text; `MacroUses` records the version that was previewed |
| Old macros migrated from another helpdesk with `{first_name}` syntax | Migration converts known names to the catalog and lists unknown ones; such macros stay inactive until fixed |
| Data at 100×: 3,000 macros, picker typing a shortcut | Index `(TenantId, Shortcut text_pattern_ops)` with prefix match, `LIMIT 20`, scoped to shared-in-team plus own personal; bodies loaded only for the chosen one |
| Twice / parallel: the agent double-clicks send | The reply's `ClientRequestId` makes the second a no-op; actions are not applied twice |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const PLACEHOLDERS = ["Customer.FirstName", "Customer.Name", "Ticket.Number", "Ticket.Subject", "Agent.FirstName", "Order.Number"] as const
type TKey = (typeof PLACEHOLDERS)[number]
const Token = /\{\{\s*([A-Za-z]+\.[A-Za-z]+)\s*\}\}/g

export function ValidateMacroBody(Body: string) {
  const Errors: { Field: string; Code: string; Params: { Placeholder: string } }[] = []
  if (Body.includes("{{{") || /\{\{[#^/>!=&]/.test(Body)) Errors.push({ Field: "Body", Code: "unsupported_syntax", Params: { Placeholder: "" } })
  for (const M of Body.matchAll(Token)) {
    if (!PLACEHOLDERS.includes(M[1] as TKey)) Errors.push({ Field: "Body", Code: "unknown_placeholder", Params: { Placeholder: M[1] } })
  }
  const Leftover = Body.replace(Token, "")
  if (Leftover.includes("{{") || Leftover.includes("}}")) Errors.push({ Field: "Body", Code: "unbalanced_braces", Params: { Placeholder: "" } })
  if (Errors.length) throw new AppError("VALIDATION_FAILED", 400, Errors)
}

export function RenderMacro(Body: string, View: Partial<Record<TKey, string | null>>, Fallbacks: Partial<Record<TKey, string>>) {
  return Body.replace(Token, (_, Key: TKey) => {
    const Value = View[Key]
    return Value && Value.trim() ? Value : Fallbacks[Key] ?? ""
  })
}

export async function BuildMacroView(Tx: TTx, Ctx: TCtx, TicketId: string) {
  const [Row] = await Tx.select({ Number: Tickets.Number, Subject: Tickets.Subject, CustomerName: Contacts.Name, CustomerFirstName: Contacts.FirstName })
    .from(Tickets)
    .innerJoin(Contacts, and(eq(Contacts.Id, Tickets.ContactId), eq(Contacts.TenantId, Tickets.TenantId)))
    .where(and(eq(Tickets.TenantId, Ctx.TenantId), eq(Tickets.Id, TicketId), InAgentScope(Tickets, Ctx)))
  if (!Row) throw new AppError("TICKET_NOT_FOUND", 404)
  return { "Customer.FirstName": Row.CustomerFirstName, "Customer.Name": Row.CustomerName, "Ticket.Number": String(Row.Number), "Ticket.Subject": Row.Subject, "Agent.FirstName": Ctx.FirstName }
}
```

`String.replace` with a global regex scans the original body once, so values containing `{{…}}` are never expanded. The view model selects only the listed columns. `InAgentScope` is the helpdesk's team filter for agents.

## Verify

- [ ] `[M]` A body with an unknown placeholder cannot be saved.
- [ ] `[M]` A customer name containing `{{Agent.FirstName}}` renders literally (unit test).
- [ ] `[S]` A macro whose action the agent lacks permission for sends nothing and changes nothing.
- [ ] `[S]` `MacroUses` shows which version each customer received.
- [ ] `[A]` A shared macro awaiting review cannot be applied.

## Pitfalls

- **Template engine with expressions over the ticket entity** → agents (or a customer's name) reach internal fields → fixed catalog and a built view model.
- **Rendering in the browser and sending what it produced** → unescaped HTML in emails and raw braces → server render, channel escaping.
- **Macro actions applied directly, skipping the state machine and permissions** → closed merged tickets, priority changes by anyone → normal guarded functions in one transaction.

## Related

`domains/support/helpdesk-tickets.md` · `backend/workflows/document-templates-merge.md` · `domains/messaging/templates-localisation.md` · `domains/support/knowledge-base.md` · `backend/workflows/tagging-assignment-rules.md` · `backend/auth/rbac.md`
