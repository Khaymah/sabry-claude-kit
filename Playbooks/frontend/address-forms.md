# Address forms

- **Situation:** the delivery or billing address form at checkout and in the customer's address book, governorate then city pickers, building / floor / apartment and the landmark ("علامة مميزة"), choosing a saved address, "the city list didn't change when I changed the governorate", "my city is not in the list", the courier calling because the address is unclear.
- **Skip when:** the app stores one free-text address nobody filters or prices on. Reference tables, snapshots, hashes and import: `domains/egypt/addresses-governorates.md`; the map pin itself: `frontend/maps-ui.md`. This file covers the form.
- **Decision:** the form renders the structured fields of the address playbook in Egyptian order (governorate, city, street, building, floor, apartment, landmark, recipient name and phone); governorates and cities load from the server's reference endpoint by locale (cached for a day), never from a frontend constant; the city picker depends on the governorate and clears when it changes; the client sends ids and text, the server validates them and keeps order snapshots. Checkout shows saved addresses first with "new address" as one option. The project's address component, field names and caps win over the defaults below; server validation, tenant and owner scoping stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Governorate picker plus address text, recipient phone |
| Standard | Dependent city picker, structured fields, address book at checkout, "Other" city, edit as new version |
| Advanced | Map pin with mismatch warning, courier coverage check per city, address validation service |

## Rules

### Minimum — always, never cut

- Governorate and city options come from `GET /reference/governorates` and `GET /reference/governorates/{Id}/cities` in the active locale; no names in frontend code.
- The form sends `GovernorateId` and `CityId` (integers), never names; the server checks they exist, are active and belong together (`400` otherwise).
- Field caps match the server (`Street` and `RecipientName` 200, `Building`, `Floor`, `Apartment` 20, `Landmark` 200, `CityOther` 100) through the shared schema; the server still enforces them.
- `Building`, `Floor` and `Apartment` are text, not numbers ("أرضي", "1 مكرر", "B"); Arabic-Indic digits are kept as typed.
- The recipient phone uses `PhoneInput` (`frontend/phone-input.md`); a courier cannot deliver without it.
- Address ids in the address book are loaded and edited through the session's customer and tenant; another customer's id → `404`.

### Standard — adds

- Changing the governorate clears `CityId` and `CityOther` and refetches cities; the city field shows its loading state, never the old governorate's list.
- The city picker is a searchable combobox when a governorate has more than about 15 cities; it filters in memory with the same Arabic folding as the server (`domains/egypt/arabic-text-search.md`), so `اكتوبر` finds `6 أكتوبر`.
- "My city is not listed" selects the "Other" row and reveals `CityOther`; checkout is not blocked.
- Autofill tokens: `name` on recipient name, `tel` on phone, `address-level1` on governorate, `address-level2` on city, `address-line1` on street; none on floor and apartment.
- Checkout lists the customer's saved addresses (at most 20) as radio cards with the formatted address and recipient; the default is preselected; "Add new address" opens the form inline. Editing a saved address saves a new version on the server; past orders keep their snapshot.
- The landmark has a hint ("near the pharmacy, behind the mosque") and is plain text; it is never parsed.
- Field order and grouping follow the visual direction; labels stay visible (no placeholder labels), and the whole form works with the keyboard (`frontend/accessibility.md`).

### Advanced — adds

- Optional map pin (`frontend/maps-ui.md`); a pin outside the chosen governorate shows a warning and the server flags it, never silently changes the governorate.
- Courier coverage: after the city is chosen, the server answers whether delivery is available and the fee (`domains/commerce/shipping.md`); the UI shows it before payment.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User picks Giza, then Sheikh Zayed, then switches to Alexandria | City cleared, Alexandria's cities load; submitting without a city shows the field error |
| Attacker posts `CityId` from another governorate | The server's same-governorate check answers `400 VALIDATION_FAILED` with `Details` on `CityId` before the insert (the composite foreign key is the backstop); field error on City |
| Attacker loads or edits `/addresses/<id>` of another customer or tenant | `404`; no data returned, nothing changed |
| 50 KB pasted into Street | Client stops at 200; a script posting it directly gets `400 VALIDATION_FAILED` with `too_big` |
| Saved address uses a governorate that was later deactivated | Shown read-only in the address book; choosing it at checkout prompts "update this address"; the server refuses new orders on it with `400` |
| City not in the list (new compound) | "Other" plus `CityOther`; order proceeds; admins see it flagged |
| Building `١٢` and floor `أرضي` | Saved and shown as typed; only the search key folds digits |
| Customer already has 20 addresses | "Add new address" disabled with the reason; the server also answers `400` |
| Reference endpoint fails during checkout | City picker shows an error with Retry; the rest of the form keeps its values; no hard-coded fallback list |
| Data at 100×: 10,000 checkouts per hour | Reference lists cached by `[Locale, GovernorateId]` with a one-day `staleTime` and long `Cache-Control`; one address-book read per checkout returning at most 20 rows |
| Twice / parallel: "Save address" double-clicked, or saved from two tabs | One request per form; the server's partial unique index on the address hash returns the existing row for the second, so the book shows one entry |

## Example — Standard, Next.js + react-hook-form + TanStack Query

```tsx
"use client"

export function AddressFields({ Form, Locale }: { Form: UseFormReturn<AddressInput>; Locale: "ar" | "en" }) {
  const GovernorateId = Form.watch("GovernorateId")
  const Governorates = useQuery({ queryKey: ["Governorates", Locale], queryFn: () => GetGovernorates(Locale), staleTime: 86_400_000 })
  const Cities = useQuery({
    queryKey: ["Cities", Locale, GovernorateId],
    queryFn: () => GetCities(Locale, GovernorateId),
    enabled: Number.isInteger(GovernorateId) && GovernorateId > 0,
    staleTime: 86_400_000,
  })
  const OnGovernorate = (Value: number) => {
    Form.setValue("GovernorateId", Value, { shouldDirty: true, shouldValidate: true })
    Form.setValue("CityId", 0, { shouldDirty: true })
    Form.setValue("CityOther", "", { shouldDirty: true })
  }
  return (
    <fieldset className="grid gap-4 sm:grid-cols-2">
      <legend>{Labels.DeliveryAddress}</legend>
      <label htmlFor="GovernorateId">{Labels.Governorate}</label>
      <select id="GovernorateId" autoComplete="address-level1" value={GovernorateId || ""} onChange={(E) => OnGovernorate(Number(E.target.value))}>
        <option value="" disabled>{Labels.Choose}</option>
        {Governorates.data?.map((G) => <option key={G.Id} value={G.Id}>{G.Name}</option>)}
      </select>
      <CityCombobox Form={Form} Options={Cities.data ?? []} Pending={Cities.isFetching} Error={Cities.isError} OnRetry={() => Cities.refetch()} />
      <TextField Form={Form} Name="Street" Label={Labels.Street} MaxLength={200} AutoComplete="address-line1" />
      <TextField Form={Form} Name="Building" Label={Labels.Building} MaxLength={20} />
      <TextField Form={Form} Name="Floor" Label={Labels.Floor} MaxLength={20} />
      <TextField Form={Form} Name="Apartment" Label={Labels.Apartment} MaxLength={20} />
      <TextField Form={Form} Name="Landmark" Label={Labels.Landmark} Hint={Labels.LandmarkHint} MaxLength={200} />
    </fieldset>
  )
}

export const AddressSchema = z.object({
  GovernorateId: z.number().int().positive(),
  CityId: z.number().int().positive(),
  CityOther: z.string().trim().max(100).optional(),
  Street: z.string().trim().min(1).max(200),
  Building: z.string().trim().max(20).optional(),
  Floor: z.string().trim().max(20).optional(),
  Apartment: z.string().trim().max(20).optional(),
  Landmark: z.string().trim().max(200).optional(),
  RecipientName: z.string().trim().min(1).max(200),
  RecipientPhone: z.string().max(32),
})
```

`AddressSchema` lives in the shared contracts package; the server adds the existence, active and same-governorate checks and `NormalizePhone`. `CityId` `0` after a governorate change fails `positive()`, so a stale city can never be submitted. Other stacks: the same dependent-select pattern in Vue with `watch` on the governorate.

## Verify

- [ ] `[M]` No governorate or city names in the frontend source (grep a few Arabic names).
- [ ] `[M]` Post a city of another governorate and another customer's address id: `400` and `404`.
- [ ] `[S]` Change the governorate after picking a city: the city clears and the new list loads.
- [ ] `[S]` Type `اكتوبر` in the Giza city picker: `6 أكتوبر` appears.
- [ ] `[S]` Edit a saved address used by a past order: the order still shows the old address.
- [ ] `[A]` A pin dropped in another governorate shows the warning.

## Pitfalls

- **City kept after a governorate change** → impossible addresses reach couriers → clear and revalidate.
- **Hard-coded governorate array** → new areas need a release, ids drift → reference endpoint.
- **Numeric floor and building fields** → "أرضي" and "1 مكرر" rejected → text.
- **Placeholder as the only label** → the hint disappears while typing → visible labels.

## Related

`domains/egypt/addresses-governorates.md` · `frontend/phone-input.md` · `frontend/forms.md` · `frontend/maps-ui.md` · `domains/commerce/shipping.md` · `domains/egypt/arabic-text-search.md`
