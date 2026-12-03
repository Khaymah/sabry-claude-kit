# Forms and the keyboard on mobile

- **Situation:** a form in a React Native / Expo app: the keyboard covers the input or the Save button, "Next" does not move to the next field, the wrong keyboard for a phone or an amount, Arabic digits typed in a number field, password manager and SMS autofill not offered, the form submitted twice, server validation errors, Android 15 edge-to-edge breaking `adjustResize`, losing a half-filled form when the app goes to the background.
- **Skip when:** web forms (`frontend/forms.md`, which this file follows for schemas and server errors); a single search box (`mobile/list-performance.md`). OTP code fields: `mobile/otp-autofill.md`.
- **Decision:** `react-native-keyboard-controller` (`KeyboardProvider` at the root, `KeyboardAwareScrollView` around the fields, `KeyboardStickyView` for the submit bar) handles the keyboard on both platforms; every field sets its keyboard type, `autoComplete`, `textContentType`, return key and next-field focus; react-hook-form with a Zod schema validates on the device for speed while the server stays the authority and its `400 VALIDATION_FAILED` `Details` land on the fields; one submit in flight, with an idempotency key for creates. The project's form components and schema location win; server validation and the double-submit guard are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any form: inputs visible above the keyboard, right keyboards, digits normalised, one submit at a time, server errors on fields |
| Standard | Production: field chain with Next, autofill hints, sticky submit bar, leave guard, draft kept on background |
| Advanced | Long forms (KYC, inspections): sections saved server-side, resumable after the app is killed |

## Rules

### Minimum — always, never cut

- No input or primary button is hidden behind the keyboard on a 5.5" Android with the largest system font; checked on a real device in Arabic.
- Keyboard per field: `phone-pad` for phones, `decimal-pad` for amounts, `number-pad` for counts and codes, `email-address` with `autoCapitalize="none"` for email; amounts are text, never parsed with `parseFloat` (`backend/data/money.md`).
- Arabic-Indic (`٠-٩`) and Persian (`۰-۹`) digits are converted to ASCII as the user types or in the schema, before validation; phones then go through the server's `NormalizePhone` (`domains/egypt/phone-numbers.md`).
- Phones, emails, codes and amounts render left-to-right inside Arabic screens (`writingDirection: "ltr"`), aligned to the start side.
- The submit button is disabled while submitting; a create sends an `Idempotency-Key` that is kept for network retries and replaced after any server answer (`mobile/api-client-mobile.md`).
- `400 VALIDATION_FAILED` `Details` (`{ Field, Code, Params }`) are written to the matching fields with `setError`, the text translated from `Code` (`frontend/validation-messages-arabic.md`); unknown fields go to a form-level message. Client checks never replace server checks (`backend/api/request-validation.md`).
- Passwords: `secureTextEntry`, paste allowed, never logged or saved in drafts.

### Standard — adds

- `returnKeyType="next"` plus `submitBehavior="submit"` and `onSubmitEditing` focusing the next ref; the last field uses `"done"` and submits.
- Autofill hints on every personal field: `autoComplete` (`name`, `tel`, `email`, `postal-address`, `current-password`, `new-password`) and the iOS `textContentType` pair, so password managers and contact autofill work.
- `KeyboardAwareScrollView` with `keyboardShouldPersistTaps="handled"` so a tap on a button while the keyboard is open works the first time.
- The submit bar sits in `KeyboardStickyView` and moves with the keyboard; works with Android edge-to-edge (default from target SDK 35), where `adjustResize` alone no longer resizes the window.
- A dirty form asks before leaving (`UseLeaveGuard` in `mobile/navigation.md`).
- Drafts: when the app goes to the background, non-secret field values are saved per user and form; restored on return; deleted after a successful save and on sign-out.
- Errors are announced to screen readers and each field has a label (`mobile/accessibility-mobile.md`).

### Advanced — adds

- Long forms save each completed section to the server (`backend/workflows/drafts-autosave.md`); the app resumes from the server copy, never from params.
- Photos and signatures inside a form upload in the background before submit (`mobile/file-upload-mobile.md`); the form sends only file ids.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User types `٠١٠٢٣٤٥٦٧٨٩`, or iOS contact autofill inserts `+20 10 2345 6789` | Digits mapped to ASCII as typed; both pass the loose client check (up to 32 characters, no 11-character cap that would cut the autofill); the server's `NormalizePhone` stores `+201023456789` or answers `400 VALIDATION_FAILED` on the field |
| Amount `١٥٠٫٥٠` or `1,500.50` | Parsed once by `ToMinor` from `backend/data/money.md` (`٫` is the decimal point, `,` and `٬` are thousands separators): `15050` and `150050` minor units; `10.999` EGP is a field error, never rounded |
| Keyboard opens over the last field on a small Android with system font at 130% | The scroll view moves the field and the sticky Save bar above the keyboard |
| User taps Save twice quickly | One request: the button is disabled on the first tap and both taps share one key |
| Server answers `400 VALIDATION_FAILED` with `Details: [{ Field: "Phone", Code: "PHONE_TAKEN" }]` | The phone field shows the app's Arabic text for `PHONE_TAKEN` (`Details` items carry `Field`, `Code`, `Params`, no message: `backend/api/error-format.md`); focus moves to it; the next submit uses a new idempotency key |
| Request timed out after the server saved | Retry with the same key returns the saved record; no duplicate address |
| App sent to the background mid-form, killed by the OS, reopened | Draft restored with a "restored draft" note; password fields empty |
| Attacker edits the app to skip client validation and posts a 1 MB `Notes` or another user's `CustomerId` | Server `400 VALIDATION_FAILED` for the length (`413` only past the raw body limit); another tenant's id → `404` |
| Old rows: addresses saved by older builds with Arabic-Indic digits in the phone | Read and displayed as is; normalised by a server backfill (`backend/data/data-backfills.md`), never rewritten by the app |
| Data at 100×: inspection form with 300 fields and photos | Split into sections saved separately; only the visible section is mounted; field components are memoised so typing re-renders one field |
| Twice / parallel: the same draft edited on a phone and a tablet | Drafts are per device; the server record has a `Version` and the second save gets `409 EDIT_CONFLICT` with the server copy |

## Example — Standard, Expo + react-hook-form + react-native-keyboard-controller

```tsx
import { zodResolver } from "@hookform/resolvers/zod"
import { useMutation } from "@tanstack/react-query"
import { useRef, type ComponentRef } from "react"
import { Controller, useForm, type UseFormSetError } from "react-hook-form"
import { TextInput, View } from "react-native"
import { KeyboardAwareScrollView, KeyboardStickyView } from "react-native-keyboard-controller"
import { z } from "zod"

const AddressInput = z.object({
  Name: z.string().trim().min(2).max(100),
  Phone: z.string().trim().min(10).max(32).regex(/^\+?[\d\s\-()]+$/),
  Notes: z.string().trim().max(500),
})
type TAddressInput = z.infer<typeof AddressInput>

export const NormalizeDigits = (S: string) =>
  S.replace(/[٠-٩۰-۹]/g, (D) => String(D.charCodeAt(0) - (D.charCodeAt(0) >= 0x06f0 ? 0x06f0 : 0x0660)))

function ApplyServerErrors(SetError: UseFormSetError<TAddressInput>, Details: unknown) {
  const Items = z.array(z.object({ Field: z.enum(["Name", "Phone", "Notes"]), Code: z.string().max(100), Params: z.record(z.string(), z.unknown()).optional() })).safeParse(Details)
  if (!Items.success) return false
  Items.data.forEach((I, Index) => SetError(I.Field, { message: T(`Validation.${I.Code}`, I.Params) }, { shouldFocus: Index === 0 }))
  return true
}

export function AddressForm({ OnSaved }: { OnSaved: (Id: string) => void }) {
  const Form = useForm<TAddressInput>({ resolver: zodResolver(AddressInput), defaultValues: { Name: "", Phone: "", Notes: "" } })
  const PhoneRef = useRef<ComponentRef<typeof TextInput>>(null)
  const NotesRef = useRef<ComponentRef<typeof TextInput>>(null)
  const Key = useRef<string | null>(null)
  const Save = useMutation({ mutationFn: (V: TAddressInput) => ApiFetch("/addresses", AddressSchema, { Method: "POST", Body: V, IdempotencyKey: Key.current ?? undefined }) })
  UseLeaveGuard(Form.formState.isDirty && !Save.isSuccess)

  const Submit = Form.handleSubmit(async (V) => {
    Key.current ??= NewIdempotencyKey()
    try {
      const Saved = await Save.mutateAsync(V)
      Key.current = null
      OnSaved(Saved.Id)
    } catch (E) {
      if (!(E instanceof ApiError) || E.Status === 0 || E.Status >= 500) return ShowRetry(E)
      Key.current = null
      if (!(E.Code === "VALIDATION_FAILED" && ApplyServerErrors(Form.setError, E.Details))) ShowError(E)
    }
  })

  return (
    <View style={{ flex: 1 }}>
      <KeyboardAwareScrollView bottomOffset={96} keyboardShouldPersistTaps="handled">
        <Controller control={Form.control} name="Name" render={({ field, fieldState }) => (
          <TextField Label={T("Address.Name")} Error={fieldState.error?.message} value={field.value} onBlur={field.onBlur}
            onChangeText={field.onChange} autoComplete="name" textContentType="name" maxLength={100}
            returnKeyType="next" submitBehavior="submit" onSubmitEditing={() => PhoneRef.current?.focus()} />
        )} />
        <Controller control={Form.control} name="Phone" render={({ field, fieldState }) => (
          <TextField ref={PhoneRef} Label={T("Address.Phone")} Error={fieldState.error?.message} value={field.value} onBlur={field.onBlur}
            onChangeText={(S) => field.onChange(NormalizeDigits(S))} keyboardType="phone-pad" autoComplete="tel"
            textContentType="telephoneNumber" maxLength={32} style={{ writingDirection: "ltr", textAlign: "auto" }}
            returnKeyType="next" submitBehavior="submit" onSubmitEditing={() => NotesRef.current?.focus()} />
        )} />
        <Controller control={Form.control} name="Notes" render={({ field, fieldState }) => (
          <TextField ref={NotesRef} Label={T("Address.Notes")} Error={fieldState.error?.message} value={field.value}
            onBlur={field.onBlur} onChangeText={field.onChange} multiline maxLength={500} />
        )} />
      </KeyboardAwareScrollView>
      <KeyboardStickyView offset={{ closed: 0, opened: 0 }}>
        <SubmitBar Title={T("Save")} Busy={Form.formState.isSubmitting} OnPress={Submit} />
      </KeyboardStickyView>
    </View>
  )
}
```

`KeyboardProvider` wraps the app once in the root layout. `TextField` is the house input (label, error text, RTL-aware) forwarding `TextInputProps` and its ref; `SubmitBar` disables itself while `Busy`. The key is created on the first submit, kept across network retries, and cleared after any server answer, which matches the server storing `4xx` replies (`backend/reliability/idempotency.md`). Typechecked with `tsc --strict` against React Native 0.88 `TextInput` props (`submitBehavior`, `autoComplete`, `textContentType`), `react-native-keyboard-controller` 1.22, `react-hook-form` 7.92 with `@hookform/resolvers` 7 and `zod` 4.

Other stacks: Flutter `TextFormField` with `textInputAction`, `autofillHints`, `FocusScope.nextFocus()` and `Scaffold(resizeToAvoidBottomInset: true)`; same server-error mapping.

## Verify

- [ ] `[M]` On a small Android with the biggest font, in Arabic, every field and Save are reachable with the keyboard open.
- [ ] `[M]` Typing `٠١٠٠٠٠٠٠٠٠٠` in the phone field submits `01000000000`.
- [ ] `[M]` Double tap Save on a slow network: one row on the server.
- [ ] `[S]` "Next" walks through all fields; the last one submits.
- [ ] `[S]` iOS offers saved passwords and contact autofill on the right fields.
- [ ] `[A]` Kill the app mid-inspection: the completed sections come back from the server.

## Pitfalls

- **`KeyboardAvoidingView` with a guessed `keyboardVerticalOffset`** → broken on one platform or with edge-to-edge → keyboard controller views.
- **`keyboardType="numeric"` and `parseFloat` for money** → floats and dropped Arabic digits → text plus integer conversion.
- **New idempotency key per tap** → duplicates after timeouts; **same key after editing** → `422` → key per attempt, cleared after a server answer.
- **Saving password fields in drafts** → secrets in plain storage → drafts exclude secure fields.

## Related

`frontend/forms.md` · `mobile/api-client-mobile.md` · `mobile/navigation.md` · `mobile/otp-autofill.md` · `mobile/rtl-localisation-mobile.md` · `mobile/accessibility-mobile.md` · `frontend/phone-input.md` · `backend/data/money.md`
