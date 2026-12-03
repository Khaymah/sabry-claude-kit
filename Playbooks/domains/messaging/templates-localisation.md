# Message templates and localisation

- **Situation:** the text of SMS, push, email and in-app messages in Arabic and English, "the customer got `{{Name}}` instead of his name", "الرسالة وصلت بالانجليزي", per-tenant wording of order messages, Arabic plurals ("١ منتج / ٢ منتجين / ٣ منتجات"), amounts and dates inside messages, an English order number breaking an Arabic SMS, "the SMS cost tripled after we edited the text".
- **Skip when:** WhatsApp business-initiated messages: their text is Meta's approved template (`domains/messaging/whatsapp-templates-flows.md`). Contract and document templates (PDF, Word): `backend/workflows/document-templates-merge.md`, whose engine, catalog check and versioning this file reuses.
- **Decision:** a message template is one `TemplateVersions` row per `(Kind, Channel, Locale)` under `Templates` (tenant row first, platform row as fallback), rendered by logic-less Mustache against a view model that code builds and formats (amounts, dates, plurals, digits) in the recipient's locale and zone; the send row pins the version id and the view model, the locale falls back to the tenant's default (`ar`), and a missing required value stops the send instead of printing a blank. Names, limits and codes are defaults when the project has none; the owner's wording and the project's i18n library win. Escaping per channel, the tenant filter and per-channel length caps are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Fixed templates in code, `ar` and `en`, one tenant |
| Standard | Tenants edit wording, several channels, plurals, amounts and dates in messages |
| Advanced | Many locales, per-tenant brands, template preview and test-send, translation workflow |

## Rules

### Minimum — always, never cut

- One template per `(Kind, Channel, Locale)`: SMS, push, email and in-app texts are separate bodies, never one text cut to fit. Keys are constants in code (`OrderShipped`).
- Render with Mustache double braces only, against a view model of strings built by code (`backend/workflows/document-templates-merge.md`); triple braces, partials, lambdas and unknown tags are rejected at save with `400 VALIDATION_FAILED`.
- Escaping depends on the channel: HTML-escape for email and in-app HTML; identity escape for SMS, push and plain text (an escaped `&amp;` in an SMS is a bug). Every view-model string has control characters and bidi overrides (`U+202A–202E`, `U+2066–2069`) removed, so a customer name cannot reorder or hide text.
- A required variable that is empty fails the send with `TEMPLATE_DATA_MISSING` on the send row and an alert; the message never goes out with a blank or a raw `{{Tag}}`.
- Each view-model value is capped (default 100 characters for names); the rendered result is checked against the channel cap: SMS at most 3 segments (`422 SMS_TOO_LONG`, counted as in `domains/messaging/sms.md`), push title 50 and body 150 characters, email subject 120.
- The send row stores `TemplateVersionId`, `Locale` and the view model (secrets such as OTP codes excluded, `domains/messaging/sms.md`), so a retry renders the same text after the template was edited.

### Standard — adds

- Locale order: the recipient's saved locale, else the tenant's default locale, else `ar`; for each locale the tenant's template first, then the platform's. All candidates come from one query; none found → `TEMPLATE_NOT_FOUND` on the send row and an alert.
- Amounts are formatted from integer minor units (`backend/data/money.md`) with `Intl.NumberFormat` and the currency; dates with `Intl.DateTimeFormat` in the recipient's zone (default `Africa/Cairo`, `backend/data/time-zones.md`), never the server zone.
- Digits follow a tenant setting: `ar-EG` gives Arabic-Indic digits (`١٥٠`), `ar-EG-u-nu-latn` gives Latin digits; codes, order numbers and phone numbers always use Latin digits so they can be copied and typed.
- Arabic plurals use `Intl.PluralRules("ar")` with all six forms (`zero`, `one`, `two`, `few`, `many`, `other`) supplied by the template author for count phrases; English uses `one` / `other`.
- Latin runs inside Arabic text (order numbers, URLs, codes): `<bdi>` in email and in-app HTML; in SMS and push a left-to-right mark `U+200E` after the run when it ends the sentence, counted in the segment length.
- Saving a template shows the SMS encoding and segment count for a sample view model: one Arabic letter turns the whole SMS into UCS-2 (70 characters per segment, 67 when multipart), and an English template with a smart quote does the same.
- A template edit creates a new version guarded by the `Version` the editor loaded: a stale edit gets `409 EDIT_CONFLICT`. Edits are audited (`backend/data/audit-log.md`).

### Advanced — adds

- Preview and test-send render with sample data from the catalog and send only to the editor's verified address or phone.
- Translation status per key: a new `en` version marks `ar` "needs review" instead of silently diverging.
- Per-tenant brand variables (name, support phone) come from tenant settings, not typed into every template.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer name is empty for an "order shipped" SMS whose template requires it | The send row is marked `Failed` with `TEMPLATE_DATA_MISSING`; an alert names the template; nothing is sent |
| Customer name is `"{{OtpCode}}"` or `U+202E` followed by `gnp.exe` | Rendered literally once (Mustache does not re-expand values); the bidi override is stripped before rendering |
| Recipient locale `en`, only an `ar` version exists for this tenant and platform | The `ar` version is used; a missing-translation metric counts it |
| Tenant edits the template while 2,000 sends are queued | Queued rows keep their pinned `TemplateVersionId`; new sends use the new version |
| Arabic SMS with an order number `ORD-2026-000123` and an amount | One UCS-2 text; segment count includes the `U+200E` mark; over 3 segments → `422 SMS_TOO_LONG` at save of the sample and at send |
| Count 0, 1, 2, 5, 11, 100 in Arabic | `zero`, `one`, `two`, `few`, `many`, `other` forms, chosen by `Intl.PluralRules("ar")` |
| Amount `150050` piasters in an `ar-EG` message with Latin digits | `1,500.50 ج.م.` (with RTL marks) from `Intl.NumberFormat("ar-EG-u-nu-latn", { style: "currency", currency: "EGP" })`, never `Number()` division |
| Delivery time 23:30 UTC shown to a Cairo customer | Formatted in `Africa/Cairo`, so the date is the next local day where it is |
| Tenant B requests tenant A's template id for preview | `404`; templates are read through the tenant filter, platform rows are read-only |
| Data at 100×: 2M sends a day across 300 templates | Template versions are cached by id (immutable rows, no TTL needed); rendering is in the send job; the send row stores the view model, not the rendered HTML |
| Twice / parallel: two admins save the same template | The second save with the old `Version` gets `409 EDIT_CONFLICT`; one new version row |

## Example — Standard, Bun + Hono + Drizzle

```ts
import Mustache from "mustache"

const Unsafe = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g
const PlainChannels = new Set<TChannel>(["Sms", "Push", "InApp"])

export const CleanValue = (Value: string, Max = 100) => Value.replace(Unsafe, "").trim().slice(0, Max)

export function FormatMoney(AmountMinor: bigint, Currency: string, Locale: string, LatinDigits: boolean) {
  const Tag = Locale === "ar" ? (LatinDigits ? "ar-EG-u-nu-latn" : "ar-EG") : "en-EG"
  const Exp = CURRENCY_EXPONENT[Currency] ?? 2
  const Sign = AmountMinor < 0n ? "-" : ""
  const Abs = (AmountMinor < 0n ? -AmountMinor : AmountMinor).toString().padStart(Exp + 1, "0")
  const Decimal = Exp === 0 ? Abs : `${Abs.slice(0, -Exp)}.${Abs.slice(-Exp)}`
  return new Intl.NumberFormat(Tag, { style: "currency", currency: Currency }).format(`${Sign}${Decimal}` as Intl.StringNumericLiteral)
}

export function PluralPhrase(Count: number, Locale: string, Forms: Partial<Record<Intl.LDMLPluralRule, string>>) {
  const Rule = new Intl.PluralRules(Locale).select(Count)
  return (Forms[Rule] ?? Forms.other ?? "").replace("#", String(Count))
}

export async function PickTemplateVersion(TenantId: string, Kind: string, Channel: TChannel, Locale: string, TenantLocale: string) {
  const Locales = [...new Set([Locale, TenantLocale, "ar"])]
  const Rows = await Db.select({ VersionId: Templates.CurrentVersionId, TenantId: Templates.TenantId, Locale: Templates.Locale })
    .from(Templates)
    .where(and(eq(Templates.Kind, Kind), eq(Templates.Channel, Channel), inArray(Templates.Locale, Locales),
      or(eq(Templates.TenantId, TenantId), isNull(Templates.TenantId))))
  const Rank = (R: (typeof Rows)[number]) => Locales.indexOf(R.Locale) * 2 + (R.TenantId ? 0 : 1)
  const Best = Rows.sort((A, B) => Rank(A) - Rank(B))[0]
  if (!Best?.VersionId) throw new AppError("TEMPLATE_NOT_FOUND", 500, { Kind, Channel })
  return Best.VersionId
}

export function RenderMessage(Body: string, Channel: TChannel, View: Record<string, string>, Required: string[]) {
  const Missing = Required.filter((K) => !View[K])
  if (Missing.length) throw new AppError("TEMPLATE_DATA_MISSING", 409, { Fields: Missing })
  const Clean = Object.fromEntries(Object.entries(View).map(([K, V]) => [K, CleanValue(V)]))
  const Escape = PlainChannels.has(Channel) ? (S: string) => S : undefined
  return Mustache.render(Body, Clean, {}, Escape ? { escape: Escape } : undefined)
}
```

`Templates` holds one row per `(TenantId, Kind, Channel, Locale)` (unique with `NULLS NOT DISTINCT`, `TenantId` null for platform rows) pointing at its current `TemplateVersions` row. The send job calls `RenderMessage`, then `CountSegments` from `domains/messaging/sms.md` for SMS. Run in Bun 1.4 with `mustache` 4.2.0 (the `{ escape }` config needs 4.2 or later; check your version): a name `{{OtpCode}} <b>&` plus `U+202E` renders literally in SMS and escaped in email with the override gone; `150050n` gives `1,500.50 ج.م.` with Latin digits and `١٬٥٠٠٫٥٠ ج.م.` with Arabic-Indic, each wrapped in `U+200F` marks; `ar` plural rules give 0 zero, 1 one, 2 two, 5 few, 11 many, 100 other. Money formatting stays in strings and `bigint`; the invisible characters are written as `\u` escapes, never pasted.

## Verify

- [ ] `[M]` A name containing `{{X}}`, `<b>` and `U+202E` renders literally in SMS, escaped in email, with the override removed.
- [ ] `[M]` A required empty field fails the send with `TEMPLATE_DATA_MISSING`; no provider call.
- [ ] `[S]` `ar` counts 0, 1, 2, 3, 11 and 100 pick six different phrases.
- [ ] `[S]` `150050n` EGP formats with the tenant's digit setting; no `Number()` on the amount.
- [ ] `[S]` Editing a template while sends are queued leaves queued texts unchanged.
- [ ] `[A]` A test-send goes only to the editor's own verified destination.

## Pitfalls

- **HTML escaping SMS text** → `&amp;` and `&#39;` in the customer's phone → identity escape for plain channels.
- **String concatenation for plurals** (`count + " منتج"`) → wrong Arabic for 2 and 3–10 → `Intl.PluralRules` forms.
- **Rendering at enqueue with today's template, or at send with no pinned version** → retries change text → pin the version id.
- **Formatting dates with the server zone** → "delivered tomorrow" on the wrong day → recipient zone.

## Related

`backend/workflows/document-templates-merge.md` · `domains/messaging/sms.md` · `domains/messaging/notifications.md` · `frontend/rtl-i18n.md` · `frontend/arabic-latin-numerals.md` · `backend/data/money.md` · `backend/data/time-zones.md`
