# Maps in the browser

- **Situation:** a map on a web screen: branches or listings on a map, "drop a pin for your address" at checkout, drivers or orders on a dispatcher map, drawing a delivery zone, "the map is slow with many points", "the map shows the whole bundle", "Arabic street names look broken", "our Google Maps key leaked", "the pin landed in the sea".
- **Skip when:** a static image of one location is enough (a store page with one address): use a static map image or a link to the maps app.
- **Decision:** one map library loaded only on the client and only on screens that need it (MapLibre GL through `react-map-gl/maplibre` by default, Google Maps when the owner chose it); the map asks the server for what is inside the visible box after the user stops moving (`moveend`, debounced), and the server returns at most 500 pins, or at most 400 clusters when zoomed out (`backend/data/geo-postgis.md`); the user's pin is the source of truth for an address (`domains/maps/geocoding-distance.md`); every map has a list view with the same results. The project's map provider, tile source and limits win over the defaults below; server-side tenant filter, coordinate validation and server-only provider keys stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One pin picker or under ~100 fixed points |
| Standard | Viewport loading, clustering, service areas, live vehicles |
| Advanced | Drawing and editing zones, 100k+ points, offline or field use |

## Rules

### Minimum — always, never cut

- Coordinates are named `Lat` and `Lng` everywhere in our code; GeoJSON and MapLibre take `[Lng, Lat]` and the conversion happens in one helper. Never a bare `[a, b]` pair from a form.
- Load the map with `next/dynamic` from a client component and keep it out of the first bundle (`frontend/web-performance.md`); Leaflet and MapLibre touch `window` and cannot render on the server.
- Only a browser key restricted by HTTP referrer and to the map APIs it uses may sit in `NEXT_PUBLIC_*`; geocoding, routing and places calls with server keys go through our API.
- The pin the user placed is sent as `{ Lat, Lng }` rounded to 6 decimals; the server validates range and service area (`409 OUT_OF_SERVICE_AREA`) and the UI shows that message next to the map.
- Every map screen has a list of the same results (name, address, distance) that works with the keyboard and a screen reader; the canvas alone is not accessible.

### Standard — adds

- Viewport loading on `onMoveEnd`, debounced 300 ms, with the box rounded to 4 decimals in the query key and `signal` passed to `fetch`; never on `onMove`.
- Past ~100 points draw with a GeoJSON source and a circle or symbol layer, not one React `<Marker>` per point.
- Clusters come from the server when zoomed out; clicking a cluster zooms to its box.
- Geolocation ("use my location") is requested only on a button press, shows the accuracy circle, and asks the user to adjust the pin when accuracy is worse than 100 m; a denial falls back to search and a governorate centre, without asking again.
- Arabic labels: load the RTL text plugin once, lazily (`setRTLTextPlugin` in MapLibre); map controls go to the start or end edge per `dir`.
- Live vehicles: positions arrive as SSE hints and are throttled to one redraw per second; old positions show their age ("2 min ago") (`frontend/realtime-ui.md`).
- Public maps never show the exact location of private customers or homes; listings marked private are snapped to an area by the server.

### Advanced — adds

- Zone drawing with a drawing tool; the client checks closed ring and vertex count for feedback, the server validates and simplifies (`backend/data/geo-postgis.md`).
- Field use: cache the tiles of the working area within the provider's terms and keep pins queued offline (`frontend/offline-pwa-web.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer drags the pin into the Nile or outside the service area | Area polygon is drawn; the quote call returns `409 OUT_OF_SERVICE_AREA` and the message sits next to the map; the order is not created |
| Geolocation denied or unavailable (desktop, HTTP) | Search box and governorate centre shown; no repeated prompt; checkout still possible with a manual pin |
| Geolocation returns 2 km accuracy | Accuracy circle shown, user asked to move the pin; stored precision is not "Rooftop" |
| User pans quickly across Cairo | One request per pause; superseded requests aborted; old responses never replace the current box |
| Twice / parallel: two viewport responses arrive out of order | Each is keyed by its box; only the current key renders, the late one is dropped |
| Data at 100×: 200k listings, zoomed out on all of Egypt | The server's GiST index on `Location` answers the box query; it returns at most 400 clusters with counts (at most 500 pins when zoomed in); the client draws them as one layer; panning stays above 30 fps on a mid-range phone |
| 2,000 points in view drawn as React markers | Not allowed: a GeoJSON layer draws them on the GPU; DOM stays small |
| Attacker sends a box of the whole world, `NaN` or `MinLng > MaxLng` | Malformed → `400`; a huge valid box returns clusters, never all rows; no other tenant's points ever appear |
| Someone copies the browser map key from the bundle | It works only from our referrers and only for map display, with a daily quota; server keys were never in the bundle |
| Tile provider down or blocked by the network | Map area shows an error state with Retry; the list view still works |
| Screen-reader user on the branch finder | The list announces count and each branch with address and distance; selecting one moves the map |
| Arabic street names without the RTL plugin | Letters render disconnected; the plugin is loaded before the first Arabic label shows |

## Example — Standard, Next.js + react-map-gl/maplibre + TanStack Query

```tsx
"use client"

import MapView, { Source, Layer } from "react-map-gl/maplibre"
import type { LngLatBounds } from "maplibre-gl"
import "maplibre-gl/dist/maplibre-gl.css"
import { useState } from "react"
import { useQuery, keepPreviousData } from "@tanstack/react-query"
import { useDebouncedValue } from "@/Lib/Hooks/UseDebouncedValue"

const Round = (N: number) => Math.round(N * 1e4) / 1e4

export function BranchMap({ Scope, Initial }: TBranchMapProps) {
  const [Box, SetBox] = useState<TBox | null>(null)
  const Debounced = useDebouncedValue(Box, 300)
  const Pins = useQuery({
    queryKey: Keys.MapPins(Scope, Debounced),
    queryFn: ({ signal }) => GetPins(Debounced as TBox, signal),
    enabled: Debounced !== null,
    placeholderData: keepPreviousData,
  })
  const ReadBox = (Target: { getBounds: () => LngLatBounds }) => {
    const B = Target.getBounds()
    SetBox({ MinLng: Round(B.getWest()), MinLat: Round(B.getSouth()), MaxLng: Round(B.getEast()), MaxLat: Round(B.getNorth()) })
  }
  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_2fr]">
      <BranchList Query={Pins} />
      <div className="h-[60vh]" role="region" aria-label={Labels.Map}>
        <MapView initialViewState={{ longitude: Initial.Lng, latitude: Initial.Lat, zoom: 11 }} mapStyle={MapStyleUrl} onLoad={(E) => ReadBox(E.target)} onMoveEnd={(E) => ReadBox(E.target)}>
          <Source id="Pins" type="geojson" data={ToFeatureCollection(Pins.data?.Items ?? [])}>
            <Layer id="PinDots" type="circle" paint={{ "circle-radius": 6, "circle-color": Tokens.MapPin }} />
          </Source>
        </MapView>
      </div>
    </div>
  )
}

export const ToFeatureCollection = (Items: TPin[]) => ({
  type: "FeatureCollection" as const,
  features: Items.map((P) => ({ type: "Feature" as const, geometry: { type: "Point" as const, coordinates: [P.Lng, P.Lat] }, properties: { Id: P.Id, Kind: P.Kind } })),
})
```

The page imports `BranchMap` with `dynamic(() => import(…), { ssr: false })` from a client component. The map region keeps its zoom buttons reachable; `BranchList` carries the same results for keyboard and screen-reader users (never `aria-hidden` on a region with focusable controls). Other stacks: Leaflet with `react-leaflet` follows the same viewport and list rules; Google Maps uses `@vis.gl/react-google-maps` with a referrer-restricted key.

## Verify

- [ ] `[M]` The production bundle contains no server geocoding or routing key; the browser key is referrer-restricted in the provider console.
- [ ] `[M]` A pin outside the service area shows the server's message; nothing is created.
- [ ] `[M]` The list view gives the same results with the keyboard only.
- [ ] `[S]` Panning sends one request per pause (network tab) and never more than 500 pins come back.
- [ ] `[S]` Arabic street names render joined in RTL.
- [ ] `[A]` A drawn zone with a self-intersection is rejected by the server with a field error.

## Pitfalls

- **`[Lat, Lng]` passed to GeoJSON** → pins land in the wrong country → one conversion helper.
- **Fetching on every `move` event** → dozens of requests per second → `moveend` plus debounce.
- **Server API key in `NEXT_PUBLIC_*`** → anyone runs geocoding on our bill → proxy through the API.
- **One `<Marker>` per row for thousands of rows** → frozen page → GeoJSON layer.
- **Map-only UI** → screen-reader and keyboard users cannot use it → list view.

## Related

`backend/data/geo-postgis.md` · `domains/maps/geocoding-distance.md` · `frontend/realtime-ui.md` · `frontend/web-performance.md` · `frontend/accessibility.md` · `security/secrets.md`
