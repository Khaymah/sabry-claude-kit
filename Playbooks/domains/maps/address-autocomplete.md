# Address autocomplete with a places provider

- **Situation:** the address box that suggests streets, compounds and landmarks while the customer types (Google Places, Mapbox Search, HERE, or a self-hosted Photon/Nominatim), "the autocomplete bill is huge", one billing session per keystroke, suggestions from another country, Arabic and English names for the same street, the chosen suggestion landing on the area centre, provider down at checkout, "اكتب العنوان وهيطلعلك".
- **Skip when:** the combobox behaviour itself (debounce, abort, ARIA) is `frontend/search-as-you-type.md`; the structured form fields are `frontend/address-forms.md`; turning a saved address into a point in the background is `domains/maps/geocoding-distance.md`; pickers over our own tables are `backend/api/autocomplete-lookups.md`.
- **Decision:** the browser or app never calls the provider with a server key: it calls our `/places/autocomplete` and `/places/details` proxy with a session token (a UUID created when the address form opens, reused for every keystroke and for the one details call, then discarded), so the provider bills one session per address; the proxy validates and caps input, biases to the tenant's country and the user's area, claims a per-tenant daily call budget with a conditional `UPDATE` before each call, times out after 2 s and degrades to manual entry. Picking a suggestion moves the map pin there and the customer confirms the pin, which, not the provider's text, is what we store, with the place id and our own governorate and city ids. Provider, caps and limits are defaults when the project has none; server-only keys, edge validation, the budget, no logging of typed addresses and storing provider content only as its terms allow are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One provider, proxy with session tokens, manual entry always possible |
| Standard | Daily budgets per tenant, country and area bias, mapping to our governorates, degraded mode, saved addresses first |
| Advanced | Own landmark and compound index merged with provider results, provider failover, per-tenant provider choice |

## Rules

### Minimum — always, never cut

- Provider keys with server rights stay on the server (`security/secrets.md`); the browser key, if any, is referrer-restricted and limited to map display (`frontend/maps-ui.md`).
- `Input` is trimmed, 3 to 100 characters, control characters removed; `SessionToken` is a UUID; `Lang` is `ar` or `en` from the UI locale; anything else is `400 VALIDATION_FAILED`.
- One session token per address entry: created when the form opens, sent with every autocomplete call and with the single details call, and replaced right after details (Google: a Place Details (New) call with the token ends the session; a token reused afterwards is billed as no token; an abandoned session bills each autocomplete request). A token per keystroke turns one session into dozens of billed requests.
- The typed text is a home address: it is never logged, put in analytics or error reports; logs keep its length and the outcome (`security/log-scrubbing-pii.md`).
- The proxy times out after 2 s (`backend/reliability/outbound-calls.md`) and answers `200 { Items: [], Degraded: true }` on timeout, provider error or empty budget; the form keeps manual fields and the map pin, so checkout never depends on the provider.
- The stored address is the confirmed pin plus structured fields (`domains/egypt/addresses-governorates.md`); a suggestion only pre-fills them.

### Standard — adds

- Budget: `ProviderDailyUsage (TenantId, Day, Kind, Used, Cap)`, primary key `(TenantId, Day, Kind)`, claimed with one upsert before each call (`INSERT … Used = 1 ON CONFLICT DO UPDATE SET "Used" = "Used" + 1 WHERE "Used" < "Cap" RETURNING`, so the first call of a day creates the row) (defaults 5,000 autocomplete and 1,000 details calls a day per tenant, tenant-local day); no row back → degraded answer, and an alert at 80% (`backend/reliability/quotas-soft-limits.md`).
- Per-user and per-IP rate limit on the proxy (default 60 requests a minute) (`backend/reliability/rate-limit.md`); the client debounces 300 ms (`frontend/search-as-you-type.md`).
- Bias: `includedRegionCodes` set to the tenant's country (two-letter code, for example `eg`), location bias to the user's current pin or chosen city (20 km), never a hard restriction to a radius, so a customer ordering for his parents in another city still finds the street.
- Details: `/places/details?PlaceId=…&SessionToken=…` requests only the fields needed (location, address components, formatted address) through a field mask; `PlaceId` is validated as a provider id string of at most 512 characters.
- The details result moves the pin; precision from the provider's types (`Rooftop`, `Street`, `Area`, `City` as in `domains/maps/geocoding-distance.md`); `Area` or `City` asks the customer to drag the pin to the building.
- Governorate and city come from a reviewed `ProviderAreaMap (Provider, ProviderAreaKey, GovernorateId, CityId)`; an unmapped area leaves the pickers empty for the customer, never a free-text guess.
- Logged-in customers see their saved addresses as the first suggestions (our data, no provider call).
- Provider content is stored only as the provider's terms allow. Google's Places policies (read December 2026, check again): place ids may be stored indefinitely, latitude/longitude cached for at most 30 consecutive days, names and addresses not copied. The customer's typed fields and a pin he moved and confirmed are our data; if the business keeps Google's coordinates unchanged, confirm with the owner's lawyer.

### Advanced — adds

- Our own index of compounds, malls and landmarks (folded with `NameKeyV2`, `domains/egypt/arabic-text-search.md`) answers first; the provider is called only when ours has fewer than 3 matches, which cuts cost where provider coverage of Egyptian compounds is weak.
- Provider failover behind one adapter (Google → Mapbox or self-hosted Photon) with the same `{ PlaceId, Primary, Secondary }` shape and a `Provider` field on stored place ids.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer types "شارع التسعين" letter by letter | Debounced calls with one session token, then one details call; billed as one session |
| Two letters typed, or 5,000 characters pasted | `400 VALIDATION_FAILED`; no provider call, no budget used |
| Provider takes 6 seconds | Aborted at 2 s: `{ Items: [], Degraded: true }`; the form says "type the address and drop the pin" |
| Tenant reaches its daily budget at 18:00 | Further calls degrade until midnight in the tenant's zone; owner alerted at 80% |
| Suggestion is a whole district ("التجمع الخامس") | Pin moves to the district centre with precision `Area`; checkout asks the customer to move the pin to the building |
| Provider's area has no row in `ProviderAreaMap` | Governorate and city pickers left empty for the customer; the unmapped key is reported for review |
| Same street name exists in Cairo and Alexandria | Location bias ranks the customer's city first; the other city still appears |
| Customer abroad orders for a Cairo address | Region code limits suggestions to Egypt; bias falls back to the chosen city, not the device location |
| Script calls the proxy 10,000 times a minute | Rate limit `429` per user and IP; the tenant budget caps any cost that slips through |
| Error from the provider includes the key in a URL | The adapter logs status and duration only; the client sees the degraded answer |
| Data at 100×: 50 tenants with raised caps, 300 autocomplete requests/s at peak | One primary-key upsert per call for the budget (about 6 a second on each tenant's row, the row lock held for microseconds), provider calls in parallel with timeouts; no database read of addresses on this path |
| Twice / parallel: two tabs share one session token | Both work; the provider may bill a second session; tokens are per form instance, never reused across forms |

## Example — Standard, Bun + Hono + Drizzle

```ts
const AutocompleteQuery = z.object({
  Input: z.string().trim().min(3).max(100),
  SessionToken: z.string().uuid(),
  Lang: z.enum(["ar", "en"]).default("ar"),
  Lat: z.coerce.number().finite().min(-90).max(90).optional(),
  Lng: z.coerce.number().finite().min(-180).max(180).optional(),
})

const ClaimCall = async (TenantId: string, Day: string, Kind: string, Cap: number) => (await db.insert(ProviderDailyUsage)
  .values({ TenantId, Day, Kind, Used: 1, Cap })
  .onConflictDoUpdate({ target: [ProviderDailyUsage.TenantId, ProviderDailyUsage.Day, ProviderDailyUsage.Kind], set: { Used: sql`${ProviderDailyUsage.Used} + 1` }, setWhere: sql`${ProviderDailyUsage.Used} < ${ProviderDailyUsage.Cap}` })
  .returning({ Used: ProviderDailyUsage.Used })).length > 0

Places.get("/places/autocomplete", zValidator("query", AutocompleteQuery, ValidationHook), async (c) => {
  const { Input, SessionToken, Lang, Lat, Lng } = c.req.valid("query")
  if (!(await ClaimCall(c.get("TenantId"), c.get("TenantDay"), "Autocomplete", c.get("PlacesCaps").Autocomplete))) return c.json({ Items: [], Degraded: true })
  const Body = {
    input: Input, sessionToken: SessionToken, languageCode: Lang, includedRegionCodes: [c.get("TenantCountry")],
    ...(Lat !== undefined && Lng !== undefined ? { locationBias: { circle: { center: { latitude: Lat, longitude: Lng }, radius: 20_000 } } } : {}),
  }
  try {
    const Res = await fetch("https://places.googleapis.com/v1/places:autocomplete", {
      method: "POST", signal: AbortSignal.timeout(2_000),
      headers: { "Content-Type": "application/json", "X-Goog-Api-Key": Env.PlacesServerKey },
      body: JSON.stringify(Body),
    })
    if (!Res.ok) return c.json({ Items: [], Degraded: true })
    const Data = (await Res.json()) as TGoogleSuggestions
    const Items = (Data.suggestions ?? []).flatMap((S) => S.placePrediction ? [{
      PlaceId: S.placePrediction.placeId,
      Primary: S.placePrediction.structuredFormat?.mainText?.text ?? "",
      Secondary: S.placePrediction.structuredFormat?.secondaryText?.text ?? "",
    }] : []).slice(0, 5)
    return c.json({ Items, Degraded: false })
  } catch {
    return c.json({ Items: [], Degraded: true })
  }
})
```

Tested with a mocked provider and Postgres 16: a normal call returns mapped suggestions, a 2-character input is rejected before any call, a provider that hangs degrades after 2 s, and 10 parallel claims on a fresh day with a cap of 4 let exactly 4 through. Request and response fields (`input`, `sessionToken`, `languageCode`, `includedRegionCodes` up to 15 two-letter ccTLD codes, `locationBias.circle` radius up to 50,000 m, `suggestions[].placePrediction.structuredFormat`) were checked against Google's Places API (New) docs in December 2026. The route sits behind the session (or guest checkout) middleware that sets `TenantId`, the tenant-local `TenantDay` and `TenantCountry`, the tenant's daily caps (`PlacesCaps`, from `SystemSettings`, at least 1) and the per-user rate limit. The request shape is Google Places API (New); the adapter keeps provider fields out of the rest of the code. The details route is the same pattern with `GET /v1/places/{PlaceId}`, the same `sessionToken` and an `X-Goog-FieldMask`.

Other stacks: Mapbox Search Box API also uses session tokens; Photon or Nominatim self-hosted need no budget but the same validation, timeout and degraded mode (Nominatim's public server forbids autocomplete use).

## Verify

- [ ] `[M]` The client bundle and network tab show no server provider key; requests go to our proxy only.
- [ ] `[M]` One address entry produces one session token across all its autocomplete calls and the details call.
- [ ] `[M]` Logs after a test checkout contain no typed address text.
- [ ] `[S]` Blocking the provider host: checkout still completes with manual fields and a pin.
- [ ] `[S]` The budget stops provider calls at the cap and resets at the tenant's midnight.
- [ ] `[A]` Our compound index answers known compounds without a provider call.

## Pitfalls

- **New session token on every keystroke** → each request billed separately → one token per form until details.
- **Storing the provider's formatted address as the address** → couriers get an area name, terms broken → confirmed pin and our structured fields.
- **Autocomplete required to place an order** → provider outage stops sales → degraded manual mode.
- **Calling the provider from the browser with an unrestricted key** → the key is copied and billed by others → server proxy.

## Related

`frontend/search-as-you-type.md` · `frontend/address-forms.md` · `domains/maps/geocoding-distance.md` · `domains/egypt/addresses-governorates.md` · `frontend/maps-ui.md` · `backend/reliability/outbound-calls.md` · `backend/reliability/quotas-soft-limits.md`
