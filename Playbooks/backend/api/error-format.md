# API error format

- **Situation:** designing error responses, validation errors for forms, error codes the mobile app switches on, translated messages, a client asking "what errors can this return?".
- **Skip when:** never for an API with any client.
- **Decision:** the owner's shape `{ Success: false, Error: { Code, Message, Details?, RequestId? } }` is the default for a project with no error shape yet; an existing shape is kept and `Code`, `Message` and `Details` are mapped onto it. Either way every error uses one shape. `Code` is a stable English `UPPER_SNAKE` identifier clients switch on; `Message` is translated for humans and never parsed; `Details` carries field errors for forms. Server internals never appear.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Shape, codes and field details |
| Standard | Translated messages, a code catalogue, request id on 5xx |
| Advanced | Public API: documented codes per endpoint, `Retry-After`, problem-details compatibility if clients need it |

## Rules

### Minimum — always, never cut

- One shape for every error (the project's existing one, else the default above), produced only by the error middleware (`quality/reliability/error-handling.md`).
- Codes are stable and specific (`ORDER_NOT_FOUND`, `OUT_OF_STOCK`, `AUTH_INVALID`), not HTTP names (`BAD_REQUEST`) except for generic cases.
- Validation errors: `400 VALIDATION_FAILED` (`422` if that is the project's validation status) with `Details: [{ Field: "Items.0.Quantity", Code: "too_big", Params: { Max: 50 } }]`, field paths matching the request body. A bad field is a `Details` entry, never its own top-level code (`PHONE_INVALID`, `IBAN_INVALID` become `VALIDATION_FAILED` with `{ Field: "Phone", Code: "invalid_format" }`). Zod examples use Zod 4 issue codes (`invalid_format`, `invalid_value`, `invalid_type`, `too_big`, `too_small`, `unrecognized_keys`), not Zod 3's `invalid_string` / `invalid_enum_value`.
- Database errors: read the SQLSTATE with `PgCode(E)` (`backend/data/advisory-locks.md`; Drizzle 0.44+ puts it on `cause`), map it (`23505` → `409 <ENTITY>_EXISTS`, `23503` → `409 REFERENCE_NOT_FOUND`, `quality/reliability/error-handling.md`), and log only `PgCode(E)` plus a query label: a `DrizzleQueryError` or its `message` (SQL and every parameter) is never logged or returned.
- No stack traces, SQL, file paths or provider messages in any response, and no submitted values: `Details` carries the field path, code and limits, never what the user typed (passwords, card numbers, national ids).
- A record that is missing or belongs to another tenant or user gets the same `404 <ENTITY>_NOT_FOUND`, never `403` (`backend/auth/rbac.md`).

### Standard — adds

- `Message` translated from the code using `Accept-Language` (`ar`, `en`), falling back to English; the frontend may also translate from `Code` itself.
- `RequestId` on every 5xx, shown to the user as a reference number.
- A code catalogue in one module (`Core/Errors/App.Errors.ts`) with the status for each code; adding a code is a reviewed change.
- `429` and `503` carry `Retry-After`: the thrown error puts whole seconds in `Details.RetryAfter` (`new AppError("OVERLOADED", 503, { RetryAfter: 5 })`) and the error middleware copies it into the header. The field is always `RetryAfter`, never `RetryAfterSeconds`.
- Frontend maps `Details` onto form fields and shows `Message` for the rest.

### Advanced — adds

- Each endpoint's OpenAPI entry lists its possible codes.
- Codes never removed or renamed in a version; deprecated codes documented.
- `application/problem+json` (RFC 9457) offered when integrators require it, mapped from the same codes.

### Registry — the kit's codes (a project's existing codes win)

| Status | Code | Meaning |
|---|---|---|
| 400 | `VALIDATION_FAILED` | Any invalid input, too-long fields included; `Details: [{ Field, Code, Params? }]` |
| 401 | `AUTH_REQUIRED` | No credentials, or the session expired, was revoked or passed its idle limit; replaces `UNAUTHENTICATED` everywhere, server-action results included |
| 401 | `AUTH_INVALID` · `MFA_INVALID` · `LINK_INVALID` · `SIGNATURE_INVALID` | Presented credentials do not verify (password, refresh token, API key); wrong second factor; bad or used emailed link; bad request signature |
| 403 | `FORBIDDEN` · `STEP_UP_REQUIRED` | Signed in but not allowed; recent re-authentication needed |
| 404 | `<ENTITY>_NOT_FOUND` | Missing, or another tenant's or user's record; identical body |
| 409 | `<ENTITY>_EXISTS` · `EDIT_CONFLICT` · `INVALID_TRANSITION` | Duplicate; stale `Version` (current data in `Details`); status edge not in the map |
| 409 | `PRECONDITION_FAILED` | A business precondition of a state change failed (`backend/workflows/state-machines.md`); never 412 |
| 409 | `NO_SEATS` | No free seat (`domains/saas/seats-licensing.md`); replaces `SEATS_EXHAUSTED` |
| 412 | `PRECONDITION_NOT_MET` | HTTP `If-Match` did not match (`backend/api/conditional-requests.md`); `428 PRECONDITION_REQUIRED` when it is missing |
| 413 | `PAYLOAD_TOO_LARGE` | Raw body over the limit only |
| 429 | `RATE_LIMITED` | With `RetryAfter` |
| 503 | `OVERLOADED` | With `RetryAfter` |

Domain codes, meaning in the file that throws them:
- `400` `CONNECTION_INSECURE_STORE`, `SHEET_HEADER_MISSING`, `XML_INVALID`, `FETCH_URL_INVALID`, `FETCH_TARGET_FORBIDDEN`, `FETCH_DNS_FAILED`, `LINK_SIGNATURE_INVALID` · `401` `WEBHOOK_SIGNATURE_INVALID`, `BIOMETRIC_INVALID` · `402` `PLAN_LIMIT_REACHED`, `SPEND_CAP_REACHED` · `403` `SELF_APPROVAL_FORBIDDEN`, `SELF_REVIEW_FORBIDDEN`, `TENANT_INACTIVE`, `SUPPORT_ACCESS_REQUIRED`.
- `404` `ENROLLMENT_INVALID`, `LINK_CODE_INVALID`, `STREAM_NOT_FOUND`, `EXTENSION_NOT_FOUND`, `WORKSPACE_NOT_FOUND`, `BANK_ACCOUNT_NOT_FOUND`, `BILL_NOT_FOUND` · `410` `LINK_EXPIRED`, `LINK_CLOSED`.
- `409` `STREAM_CONFLICT`, `EXTENSION_ALREADY_INSTALLED`, `FIELD_OWNED_EXTERNALLY`, `AI_DISABLED_FOR_TENANT`, `DRAFT_STALE`, `WHATSAPP_WINDOW_CLOSED`, `PAYMENT_ATTEMPT_ALREADY_SUBMITTED`, `PAYMENT_ATTEMPT_STALE`, `BUDGET_NOT_SUBMITTED`, `PETTY_CASH_FLOAT_BELOW_SPENT`, `IC_STATE_CONFLICT`, `QUOTE_EXPIRED`, `PAYMENT_METHOD_REQUIRED`, `ADDON_REQUIRES_PLAN`, `BRANCH_NOT_EMPTY`, `OWNER_NOT_SCIM_MANAGED`, `ACCOUNT_EXISTS_SIGN_IN_TO_LINK`, `OAUTH_IDENTITY_IN_USE`, `CONFIRMATION_REQUIRED`, `RESERVATION_MISMATCH`, `WALLET_CLOSED`.
- `422` `QUERY_TOO_HEAVY`, `ACCOUNT_MAPPING_MISSING`, `PERIOD_VAT_FILED`, `FETCH_FAILED`, `UNKNOWN_BARCODE`, `COST_CENTRE_REQUIRED`, `COST_CODE_REQUIRED` · `429` `SEND_LIMIT_NEW_ACCOUNT`.
- `500` (our misconfiguration: alert, never retried) `LLM_REQUEST_REJECTED`, `AI_ROUTE_MISSING`, `AI_VENDOR_NOT_APPROVED`, `AI_DATA_CLASS_NOT_APPROVED` · `502` `PROVIDER_CONFIG_INVALID`, `WOO_BACKFILL_TOO_LARGE`.
- `503` with `RetryAfter`: `TENANT_MIGRATING`, `LLM_UNAVAILABLE`, `LLM_SLOW_START`, `FEATURE_PAUSED`.
- `Details` codes beyond Zod's, under `400 VALIDATION_FAILED`: `phone_not_mobile`, `country_not_supported`, `sms_not_allowed`, `check_digit`, `duplicate`, `same_wallet`, `currency_mismatch`, `empty_side`, `invalid_amount`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Several invalid fields | All reported in `Details`, not only the first, capped at 50 entries |
| Error in a nested array item | Field path with index (`Items.2.ProductId`) |
| Business error with data the UI needs (available stock) | In `Details` (`{ Available: 2 }`), never parsed from `Message` |
| Arabic user, unknown code in translations | English message, logged as a missing translation |
| Error from a provider (card declined) | Our code (`PAYMENT_DECLINED`) plus a safe reason code (`insufficient_funds`) if the UI needs it |
| Another tenant's order id in the path | `404 ORDER_NOT_FOUND`, byte-for-byte the body of a missing id |
| Invalid password or card field | `Details` names `Password` with `too_small`; the value never appears in the body or the log |
| 100×: 1,000 invalid requests/s with 500-item arrays | `Details` capped at 50 and built from issues only, so error bodies stay under a few KB; codes stable across versions, new codes additive |
| Twice / parallel: duplicate create | `409 <ENTITY>_EXISTS`, the same every time |

## Example — Standard

The samples use the owner's default shape; keep the project's own.

```json
{
  "Success": false,
  "Error": {
    "Code": "VALIDATION_FAILED",
    "Message": "بعض البيانات غير صحيحة",
    "Details": [
      { "Field": "Email", "Code": "invalid_format", "Params": { "Format": "email" } },
      { "Field": "Items.0.Quantity", "Code": "too_big", "Params": { "Max": 50 } }
    ]
  }
}
```

```ts
export const ValidationHook: Hook<unknown, AppEnv, string> = (Result, c) => {
  if (Result.success) return
  const Details = Result.error.issues.slice(0, 50).map((I) => ({ Field: I.path.join("."), Code: I.code, Params: IssueParams(I) }))
  return c.json({ Success: false, Error: { Code: "VALIDATION_FAILED", Message: T(c, "VALIDATION_FAILED"), Details } }, 400)
}
```

`IssueParams` copies only limits (`Max` from `maximum`, `Min` from `minimum`, `Format` from `format`), never `input` or `values`. Passed as the third argument of every `zValidator(...)` (or wrapped once in a project helper), so all validation errors share the format.

## Verify

- [ ] `[M]` Two invalid fields produce two `Details` entries with correct paths.
- [ ] `[M]` A forced 500 body contains only `Code`, `Message`, `RequestId`.
- [ ] `[S]` `Accept-Language: ar` returns Arabic messages; unknown codes fall back to English.
- [ ] `[S]` Every thrown code exists in the catalogue (a test scans `new AppError("` literals).
- [ ] `[A]` OpenAPI lists codes per endpoint.

## Pitfalls

- **Clients parsing `Message`** → breaks on translation or rewording → switch on `Code`.
- **Generic `BAD_REQUEST` everywhere** → the UI can't react specifically → specific codes.
- **Only the first validation error** → users fix one field at a time → all of them.

## Related

`quality/reliability/error-handling.md` · `backend/api/rest-design.md` · `frontend/INDEX.md`
