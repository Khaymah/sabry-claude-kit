# Settings pages

- **Situation:** the settings area of an app: my profile and preferences (language, theme, time zone, default branch), company settings (name, tax number, invoice footer, working hours), integrations with API keys, security, billing, a danger zone; "I saved and it didn't stick", "the secret key shows in the page", "two admins changed settings at once", "which settings are mine and which are the company's".
- **Skip when:** the app has one or two options that fit in the user menu.
- **Decision:** settings are split into sections, each its own route (`/settings/<Section>`) with its own form and its own save, never one giant form; personal preferences save per key at once (`PATCH /me/preferences`, `backend/workflows/user-preferences-settings.md`) while company settings use an explicit Save with `Version` (`409 EDIT_CONFLICT`); secrets are write-only (shown as set or not set, replaced on purpose, never pre-filled); destructive actions live in a danger zone behind a typed confirmation and step-up. The project's settings API, section names and codes win over the defaults below; server validation, permission per section and write-only secrets stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Profile and a few preferences |
| Standard | Company settings edited by admins, integrations with keys, tenant defaults |
| Advanced | Many sections, audit of changes, settings with delayed effect, per-branch overrides |

## Rules

### Minimum — always, never cut

- Each section is a route the server checks (`Settings.Manage` for company sections); a user without it gets the no-access state on that route, and the section is absent from the settings menu (`frontend/permission-aware-ui.md`).
- Secret fields (API keys, SMTP password, webhook secret) show "Set, ending 4f2a" or "Not set" and a Replace button; the input is empty and `autoComplete="new-password"` (browsers ignore `off` on password inputs and would fill the user's saved login password); an empty field on save means "unchanged"; clearing is a separate explicit action. Secrets never appear in the page source, toasts, logs or analytics.
- The server validates every value; the form shows the server's `400 VALIDATION_FAILED` `Details` on the fields (`frontend/forms.md`).
- Never send `UserId` or `TenantId` in a settings body; the session decides the target.
- A save shows "Saved" only after the server confirms.

### Standard — adds

- Preferences (toggles, selects that take effect at once) save per key on change with a small "Saved" status (`role="status"`); text and multi-field settings use an explicit Save with the unsaved-changes guard. One section uses one style, never both.
- Company sections send `Version`; `409 EDIT_CONFLICT` shows the other admin's values with "Keep mine" and "Use theirs".
- Inherited values say where they come from: "Using company default: Arabic" with "Reset to default" (`DELETE /me/preferences/:Key`).
- A preference naming data (default branch, default warehouse) that the user can no longer use shows "No longer available" and the fallback in use.
- Language change sets `lang` and `dir` on `<html>` and reloads into the new locale route; theme change applies at once (`frontend/theming-dark-mode.md`).
- Danger zone (delete company, transfer ownership, rotate keys, disable 2FA): a dialog that names the effect, a typed confirmation (the company name) for irreversible actions, the safe button focused, and step-up when the API answers `403 STEP_UP_REQUIRED` (`backend/auth/step-up-auth.md`).
- URLs typed in settings (webhook endpoints, logo URL) are validated by the server against SSRF rules (`security/ssrf.md`); the client only checks the format.
- Settings with a delayed effect say so ("applies to new invoices", "applies within a minute").

### Advanced — adds

- A "History" tab per section shows who changed what and when from the audit log, with secrets shown only as "changed".
- Per-branch overrides show the company value and the override side by side, with "Remove override".

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two admins edit the invoice footer at the same time | First save `200`; second `409 EDIT_CONFLICT` with the current text; nothing overwritten silently |
| Phone sets language while the laptop sets theme | Two per-key `PATCH` calls; both kept; neither device resets the other |
| Admin saves the Integrations section with the API key field empty | Key unchanged; response still shows "Set, ending 4f2a" |
| Admin views page source or the network tab on Integrations | No secret value anywhere; only `IsSet` and the last 4 characters |
| Cashier opens `/settings/company` from a bookmark | No-access state from the server check; the section is not in the menu; the API answers `403` for its endpoints |
| Attacker sends `PATCH /me/preferences` with `UserId` of a colleague | `400 VALIDATION_FAILED` from the strict schema; nothing changes |
| Webhook URL `http://169.254.169.254/latest` typed into settings | Server refuses with a field error; the client never fetched it |
| Default branch preference points to a branch the user lost access to | Shown as "No longer available", the fallback branch is used, the user can pick another |
| Delete company clicked | Dialog requires typing the exact company name; step-up prompt on `403 STEP_UP_REQUIRED`; the button stays disabled while pending |
| Twice / parallel: Save pressed twice, or a toggle flipped quickly on-off-on | One request per Save (`isSubmitting` guard); toggles serialise per key and the last value wins |
| Data at 100×: 40 sections, 300 keys | Each section loads with one request when opened; the settings index loads only names and permissions; never one request per key |
| Old stored value fails today's schema (removed language) | Field shows the default with a note; saving writes a valid value |

## Example — Standard, Next.js + TanStack Query

```tsx
"use client"

import { useMutation } from "@tanstack/react-query"
import { useState } from "react"

export function PreferenceSwitch({ Key, Value, Label }: { Key: "CompactTables"; Value: boolean; Label: string }) {
  const Save = useMutation({ scope: { id: `pref-${Key}` }, mutationFn: (Next: boolean) => PatchPreferences({ [Key]: Next }) })
  return (
    <label className="flex items-center gap-3">
      <input type="checkbox" role="switch" defaultChecked={Value} onChange={(E) => Save.mutate(E.target.checked)} />
      <span>{Label}</span>
      <span role="status" className="text-sm text-muted">{Save.isPending ? Labels.Saving : Save.isSuccess ? Labels.Saved : Save.isError ? Labels.NotSaved : ""}</span>
    </label>
  )
}

export function SecretField({ Name, Status, OnReplace }: { Name: string; Status: { IsSet: boolean; Last4?: string }; OnReplace: (Value: string) => Promise<void> }) {
  const [Editing, SetEditing] = useState(false)
  const [Draft, SetDraft] = useState("")
  if (!Editing) {
    return (
      <div>
        <span>{Status.IsSet ? `${Labels.SecretSet} ${Status.Last4 ?? ""}` : Labels.SecretNotSet}</span>
        <button type="button" onClick={() => SetEditing(true)}>{Labels.Replace}</button>
      </div>
    )
  }
  return (
    <form onSubmit={async (E) => { E.preventDefault(); if (Draft) await OnReplace(Draft); SetDraft(""); SetEditing(false) }}>
      <label htmlFor={Name}>{Labels.NewValue}</label>
      <input id={Name} type="password" autoComplete="new-password" dir="ltr" value={Draft} onChange={(E) => SetDraft(E.target.value)} />
      <button type="submit">{Labels.Save}</button>
    </form>
  )
}
```

The switch reverts its checked state and shows "Not saved" with Retry on failure (left out above). `OnReplace` posts only the new secret; the response is the new `IsSet`/`Last4`, never the value. Other stacks: the same per-section routes and write-only secret pattern in any framework.

## Verify

- [ ] `[M]` The Integrations page HTML and API responses never contain a secret value.
- [ ] `[M]` A user without `Settings.Manage` gets no-access on company sections and `403` from their endpoints.
- [ ] `[S]` Language on one device and theme on another both persist.
- [ ] `[S]` Two admins saving the same section: the second sees the conflict dialog.
- [ ] `[S]` Delete company requires the typed name and step-up.
- [ ] `[A]` The History tab shows the change with secrets masked.

## Pitfalls

- **One form for all settings** → a save in one tab overwrites another admin's change elsewhere → per-section forms with `Version`.
- **Secret pre-filled in a password input** → visible in devtools and page source → write-only status.
- **Saving the whole preferences object** → one device erases the other's change → per-key `PATCH`.
- **"Saved" toast before the response** → users trust a failed save → wait for the server.
- **Mixing autosave and Save buttons in one section** → users do not know what is saved → one style per section.

## Related

`backend/workflows/user-preferences-settings.md` · `backend/data/system-settings-table.md` · `frontend/forms.md` · `frontend/permission-aware-ui.md` · `backend/auth/step-up-auth.md` · `security/secrets.md` · `security/ssrf.md`
