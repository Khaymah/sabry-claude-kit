# Maps in the mobile app

- **Situation:** a map in a React Native / Expo app: "pick your location" for a delivery address, branches or stores near me, orders or drivers on a map for a dispatcher, "navigate to the customer" in Google Maps or Waze, "the map is blank in the Play Store build", the Google Maps bill, the pin lands in the wrong place, the map freezes with many markers.
- **Skip when:** web maps (`frontend/maps-ui.md`); geocoding, distance and service areas on the server (`domains/maps/geocoding-distance.md`, `domains/logistics/zones-pricing.md`); tracking a driver in the background (`mobile/background-location.md`).
- **Decision:** `react-native-maps` with the platform default provider (Apple Maps on iOS, needs no key; Google on Android with a key restricted to the package name and the SHA-1 of every signing certificate) unless the owner requires Google on both; the app asks the server for what lies inside the visible region after the user stops moving (debounced `onRegionChangeComplete`), and the server returns at most 500 pins, or at most 400 clusters when zoomed out (`backend/data/geo-postgis.md`); an address is the map pin the user confirms (fixed centre pin, the map moves under it), stored as latitude and longitude and checked by the server against the service area; navigation hands coordinates to the user's maps app. Location permission is "while using", asked only when the user taps "my location". Provider, caps and codes are defaults when the project has none; key restriction and server-side checks are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One map screen: pin picker or branch map, restricted key, list alternative |
| Standard | Region queries with clustering, navigation hand-off, permission flow, service-area errors, budget alerts on the key |
| Advanced | Dispatcher maps with live markers, offline areas, polygons drawn by staff |

## Rules

### Minimum — always, never cut

- The Android Maps key is restricted in Google Cloud to our package name plus the SHA-1 of the upload key and of the Play App Signing key (and the debug key in a separate dev key); the API restriction allows only "Maps SDK for Android".
- Every map screen has a list or text alternative (addresses, distances), for screen readers and blank-map failures.
- The address pin is the user's confirmed choice, sent as `{ Latitude, Longitude }` named fields (never an array, whose order differs between GeoJSON and map libraries); the server validates ranges (latitude −90..90, longitude −180..180) and the service area (`409 OUT_OF_SERVICE_AREA`).
- Location permission only "while using", requested when the user taps "use my location", never at app start (`mobile/permission-prompts.md`); denied → the map opens on the saved address or the tenant's default city.
- The app never computes delivery fees or "inside the zone" itself; it shows what the server returns.

### Standard — adds

- Region queries: `onRegionChangeComplete` debounced 400 ms; the request carries the bounding box and zoom; the previous request is cancelled; the box is rounded to 4 decimals in the query key; the server validates the box (span ≤ 2° by default) and returns at most 500 points, or at most 400 grid clusters above that (`backend/data/geo-postgis.md`).
- Custom marker views set `tracksViewChanges={false}` after their image has loaded; otherwise every marker re-renders on every frame.
- Reduced-accuracy location (iOS "Precise: off", Android coarse) is shown as a circle, and the pin picker asks the user to place the pin by hand; an approximate fix is never saved as the address.
- "Navigate" opens `https://www.google.com/maps/dir/?api=1&destination=<lat>,<lng>` (or Waze's `https://waze.com/ul?ll=<lat>,<lng>&navigate=yes` when chosen), with coordinates, not address text.
- Budget alerts and per-day quotas on the Maps key in the provider console; map loads are counted per platform.
- Arabic labels: the map follows the device language; our own callouts and lists use the app's language and RTL layout.

### Advanced — adds

- Dispatcher maps update markers from realtime events (`backend/api/realtime-sse.md`), moving existing markers by id instead of re-creating them; at most a few hundred live markers, clusters beyond.
- Delivery zones drawn by staff are polygons validated on the server (closed ring, no self-intersection, area limits).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Map blank in the Play Store build, fine in the debug build | The key lacks the Play App Signing SHA-1; added in the console; caught before release by testing the internal-track build |
| Huawei phone without Google services | Google map tiles cannot load; the app detects it and uses the fallback map and location provider (`mobile/huawei-no-gms.md`), or the list view |
| User denies location | Map opens on the saved address or the tenant's default city; the user pans and confirms the pin by hand |
| iOS user with "Precise Location" off | Blue circle of a few km; the picker asks for a manual pin; nothing auto-saved |
| Pin confirmed in the Nile or outside the delivery area | Server `409 OUT_OF_SERVICE_AREA` with the nearest served area; the app shows it and keeps the pin for adjustment |
| User pans quickly across Cairo | One request after each pause; earlier ones cancelled; results for an old region never replace the current ones |
| Attacker sends a bounding box covering the world with `Limit=100000`, or another tenant's branch ids | Server rejects a box wider than its span cap (`400 VALIDATION_FAILED`) or returns at most 400 clusters, ignores the client's limit beyond 500, and filters by the caller's tenant; foreign ids `404` |
| Maps key extracted from the APK and used on a website | Rejected for web use; Android app restrictions rely on headers a determined attacker can spoof, so the API restriction (Maps SDK for Android only), daily quotas and budget alerts cap the cost |
| Old rows: addresses saved as text before pins existed | Geocoded in a background job as a hint with its precision; the user confirms the pin at the next checkout |
| Data at 100×: 20,000 branches or 5,000 open orders on the dispatcher map | Server clusters per zoom level and returns ≤ 500 pins or ≤ 400 clusters per request using the GiST index on `Location` (with `TenantId` through `btree_gist` when tenants share the table); markers have `tracksViewChanges={false}`; frame rate stays smooth |
| Twice / parallel: user taps "Save address" twice | One request with one idempotency key (`mobile/api-client-mobile.md`); one address row |

## Example — Standard, Expo + `react-native-maps` 1.29

```tsx
import { useQuery } from "@tanstack/react-query"
import { useMemo, useRef, useState } from "react"
import { Linking, View } from "react-native"
import MapView, { Marker, type Region } from "react-native-maps"

const R4 = (N: number) => Math.round(N * 10_000) / 10_000

export function ToBox(R: Region) {
  return {
    MinLat: R4(Math.max(-90, R.latitude - R.latitudeDelta / 2)),
    MaxLat: R4(Math.min(90, R.latitude + R.latitudeDelta / 2)),
    MinLng: R4(Math.max(-180, R.longitude - R.longitudeDelta / 2)),
    MaxLng: R4(Math.min(180, R.longitude + R.longitudeDelta / 2)),
  }
}

export function BranchesMap({ Start }: { Start: Region }) {
  const [Visible, SetVisible] = useState(Start)
  const Timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const Box = useMemo(() => ToBox(Visible), [Visible])
  const Pins = useQuery({
    queryKey: ["BranchPins", Box],
    queryFn: ({ signal }) => ListBranchPins(Box, signal),
    placeholderData: (Previous) => Previous,
  })
  return (
    <MapView
      style={{ flex: 1 }}
      initialRegion={Start}
      onRegionChangeComplete={(R) => {
        if (Timer.current) clearTimeout(Timer.current)
        Timer.current = setTimeout(() => SetVisible(R), 400)
      }}
    >
      {(Pins.data?.Items ?? []).map((P) => (
        <Marker key={P.Id} coordinate={{ latitude: P.Latitude, longitude: P.Longitude }} title={P.Name} tracksViewChanges={false} />
      ))}
    </MapView>
  )
}

export function PinPicker({ Start, OnConfirm }: { Start: Region; OnConfirm: (P: { Latitude: number; Longitude: number }) => void }) {
  const Center = useRef({ Latitude: Start.latitude, Longitude: Start.longitude })
  return (
    <View style={{ flex: 1 }}>
      <MapView style={{ flex: 1 }} initialRegion={Start}
        onRegionChangeComplete={(R) => { Center.current = { Latitude: R.latitude, Longitude: R.longitude } }} />
      <CenterPin />
      <ConfirmBar OnPress={() => OnConfirm(Center.current)} />
    </View>
  )
}

export function OpenNavigation(Latitude: number, Longitude: number, App: "Google" | "Waze" = "Google") {
  const Url = App === "Waze"
    ? `https://waze.com/ul?ll=${Latitude},${Longitude}&navigate=yes`
    : `https://www.google.com/maps/dir/?api=1&destination=${Latitude},${Longitude}`
  return Linking.openURL(Url)
}
```

`ListBranchPins` calls `ApiFetch` with the box and the query's `signal`; the server validates the box, applies the tenant filter, caps the result and clusters (the same region-query contract as `frontend/maps-ui.md`). `CenterPin` is a fixed image over the map's centre and `ConfirmBar` sends the coordinates through the address form, where the server answers `409 OUT_OF_SERVICE_AREA` when needed. The Android key goes in through the `react-native-maps` config plugin (`androidGoogleMapsApiKey`, `mobile/expo-project-structure.md`). Typechecked with `tsc --strict` against `react-native-maps` 1.29 (`Region`, `onRegionChangeComplete`, `tracksViewChanges`) and `@tanstack/react-query` 5.108.

Other stacks: Flutter `google_maps_flutter` (or `apple_maps_flutter`) with the same region query and key restrictions; MapLibre Native when the owner wants no Google dependency.

## Verify

- [ ] `[M]` The Android build from the Play internal track shows map tiles.
- [ ] `[M]` The Maps key in the console lists only our package and certificate fingerprints.
- [ ] `[M]` Deny location: the map still opens and a pin can be confirmed by hand.
- [ ] `[S]` Pan quickly for 10 s: the network log shows one request per pause, earlier ones cancelled.
- [ ] `[S]` A pin outside the zone gets `409 OUT_OF_SERVICE_AREA` shown in the form.
- [ ] `[A]` 5,000 open orders on the dispatcher map stay smooth on the low-end test phone.

## Pitfalls

- **Unrestricted Maps key** → someone else's traffic on our bill → package and SHA-1 restrictions plus quotas.
- **Forgetting the Play App Signing fingerprint** → blank map for every store user → add both upload and signing SHA-1.
- **Fetching all points at start** → frozen map and big responses → region queries with caps and clusters.
- **Saving the GPS fix as the address** → wrong building, km off with approximate location → user-confirmed pin.

## Related

`frontend/maps-ui.md` · `domains/maps/geocoding-distance.md` · `domains/logistics/zones-pricing.md` · `backend/data/geo-postgis.md` · `mobile/background-location.md` · `mobile/permission-prompts.md` · `mobile/huawei-no-gms.md` · `mobile/expo-project-structure.md`
