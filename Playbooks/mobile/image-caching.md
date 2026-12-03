# Image loading and caching in the mobile app

- **Situation:** product photos, avatars, banners and private documents (ID scans, invoices, delivery photos) in a React Native / Expo app: "the old photo still shows after the admin changed it", images re-downloading every time, signed image URLs expiring in a cached list, "the next user saw the previous user's ID card", heavy data use on 4G, blank boxes while scrolling, a URL from user content pointing somewhere else.
- **Skip when:** generating sizes and formats on the server (`quality/performance/image-optimization.md`), signing and permission checks (`backend/files/signed-urls-storage.md`), or taking and uploading photos (`mobile/file-upload-mobile.md`). This file is the device side of showing them.
- **Decision:** every remote image goes through one `AppImage` component on `expo-image`; public images use versioned, immutable URLs at an allow-listed width chosen from the layout size and pixel ratio, cached on disk; private images use a short-lived signed URL with a stable `cacheKey` (file id plus width), cached in memory only when sensitive; only `https` URLs on our image hosts are loaded; sign-out and account switch clear the memory and disk caches. Widths, hosts and the sensitivity list are defaults when the project has none; the host allow-list and the cache wipe on sign-out are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any app with remote images: `expo-image`, sized URLs, host allow-list, caches cleared on sign-out |
| Standard | Production: versioned URLs, thumbhash placeholders, private images with stable cache keys, expiry recovery |
| Advanced | Sensitive documents (KYC, medical): memory-only cache, screen-capture protection, offline packs of catalogue images |

## Rules

### Minimum — always, never cut

- One `AppImage` component wraps `expo-image`; no screen uses React Native's `Image` or a raw URL directly.
- The requested width is the layout width × `PixelRatio.get()`, rounded up to the server's allow-listed widths (default 160, 320, 640, 1280); never the original upload.
- Only `https://` URLs whose host is in `Config.ImageHosts` are rendered; anything else shows the placeholder (user content, rich text and push payloads included).
- Sign-out and account or tenant switch call `Image.clearMemoryCache()` and `Image.clearDiskCache()` along with the other per-user caches (`mobile/token-storage-auth.md`).
- Rows in recycled lists pass `recyclingKey={Row.Id}` (`mobile/list-performance.md`).

### Standard — adds

- Public images have versioned URLs (`/p/<ProductId>/v<Version>/<Width>.webp`, served with `Cache-Control: public, max-age=31536000, immutable`); a new upload changes the version, so no cache invalidation is needed on the device.
- Private images: the API returns a signed URL for the requested width; `AppImage` sets `source.cacheKey` to `file:<FileId>:<Width>`, so a re-signed URL hits the same cache entry.
- An expired signed URL (`403` from storage) triggers `onError` → the screen's query is invalidated once to get a fresh URL; a second failure shows the placeholder with a retry.
- A `Thumbhash` string from the server (generated after upload) is the placeholder; `transition={150}`; no spinners inside list rows.
- Prefetch with `Image.prefetch` only for the next screen's hero image and only on unmetered networks.
- Images keep their aspect ratio from server-provided `Width`/`Height`, so rows do not jump when they load.

### Advanced — adds

- Sensitive documents use `cachePolicy="memory"`: never written to the disk cache; the viewer screen blocks screenshots and the app-switcher preview where the platform allows (`mobile/device-integrity-root.md`).
- Offline catalogue packs: images for the user's assigned products downloaded into the app's own directory with `expo-file-system`, listed in the local database, and removed with the account's data.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Admin replaces a product photo | The API returns the new version in the URL; the app loads the new file; the old one ages out of the cache |
| List cached for an hour, its signed avatar URLs (5 min) have expired | Disk cache hit by `cacheKey` shows the image with no request; an uncached one fails with `403`, the query is refetched once and the new URL loads |
| User A signs out, user B signs in on the same phone | Memory and disk image caches cleared; B never sees A's ID scan or delivery photos |
| National ID scan opened in the KYC review screen | Memory-only cache; nothing on disk after the app is killed |
| Rich-text description contains `<img src="http://10.0.0.5/admin">` or a tracking pixel host | Not in the allow-list → placeholder; no request leaves the phone |
| Attacker uploads a 20,000 × 20,000 PNG as a product photo | The server's bounded decode rejects or resizes it (`quality/performance/image-optimization.md`); the app only ever loads 1280 px variants |
| No network | Cached images show; uncached ones show the thumbhash; no infinite spinner |
| Old rows: products uploaded before variants and thumbhashes existed | A backfill job generates them; until then the API returns the nearest variant and a neutral colour placeholder |
| Data at 100×: grid of 2,000 products, three columns, on 4G | 320 px WebP thumbnails (tens of KB each), loaded only for visible rows plus the draw distance; disk cache hits on revisit; data use stays a few MB per session |
| Twice / parallel: the same image in the list row and the detail header | Same URL or `cacheKey` → one cache entry; the second view is a memory or disk hit, not a second file on disk |

## Example — Standard, Expo SDK 58 (`expo-image`)

```tsx
import { Image, type ImageErrorEventData } from "expo-image"
import { PixelRatio } from "react-native"

const WIDTHS = [160, 320, 640, 1280] as const
export const PickWidth = (LayoutWidth: number) => WIDTHS.find((W) => W >= LayoutWidth * PixelRatio.get()) ?? 1280

export function IsAllowedImageUrl(Value: string) {
  try {
    const U = new URL(Value)
    return U.protocol === "https:" && Config.ImageHosts.includes(U.host)
  } catch {
    return false
  }
}

type TSource =
  | { Kind: "Public"; Url: string; Thumbhash: string | null }
  | { Kind: "Private"; FileId: string; Url: string; Sensitive: boolean; Thumbhash: string | null }

export function AppImage({ Src, Width, Height, RecycleId, OnExpired }: {
  Src: TSource; Width: number; Height: number; RecycleId?: string; OnExpired?: () => void
}) {
  const Placeholder = Src.Thumbhash ? { thumbhash: Src.Thumbhash } : null
  const Style = { width: Width, height: Height, borderRadius: 8 }
  if (!IsAllowedImageUrl(Src.Url)) return <Image source={Placeholder} style={Style} />
  const Variant = PickWidth(Width)
  if (Src.Kind === "Public") {
    return <Image source={{ uri: Src.Url }} placeholder={Placeholder} cachePolicy="memory-disk" recyclingKey={RecycleId} transition={150} contentFit="cover" style={Style} />
  }
  return (
    <Image
      source={{ uri: Src.Url, cacheKey: `file:${Src.FileId}:${Variant}` }}
      placeholder={Placeholder}
      cachePolicy={Src.Sensitive ? "memory" : "disk"}
      recyclingKey={RecycleId}
      onError={(_: ImageErrorEventData) => OnExpired?.()}
      contentFit="cover"
      style={Style}
    />
  )
}

export async function ClearImageCaches() {
  await Promise.all([Image.clearMemoryCache(), Image.clearDiskCache()])
}
```

The screen asks the API for the URL of variant `PickWidth(Width)` (`/files/:Id/url?Width=640` for private files, the versioned public path for catalogue images) and passes it as `Src.Url`. `OnExpired` invalidates the screen's query once; the screen tracks the retry so a permanently forbidden file shows the placeholder instead of looping. `ClearImageCaches` is called from the sign-out cleanup (`WipeUserData` in `mobile/token-storage-auth.md`). Typechecked with `tsc --strict` against `expo-image` 58.0 (`cacheKey`, `cachePolicy`, `recyclingKey`, thumbhash placeholder, `clearDiskCache`); `Config.ImageHosts` is the app's validated config.

Other stacks: Flutter `cached_network_image` with a `cacheKey` per file id and `DefaultCacheManager().emptyCache()` on sign-out.

## Verify

- [ ] `[M]` `grep -rn "from \"react-native\"" src/ | grep -w Image` finds nothing outside `AppImage`.
- [ ] `[M]` Sign out and sign in as another user in airplane mode: none of the previous user's private images appear.
- [ ] `[S]` Change a product photo in the admin: the app shows the new one on the next list refresh.
- [ ] `[S]` Wait past the signed URL lifetime and reopen a cached screen: images show without a `403` loop.
- [ ] `[A]` After viewing a national ID and killing the app, the app's cache directory holds no copy of it.

## Pitfalls

- **Signed URL as the cache key** → every re-sign downloads again and fills the disk → stable `cacheKey` per file and width.
- **Same URL for a changed photo** → users see the old photo for days → versioned URLs.
- **Rendering any URL from content** → tracking, internal-network requests and offensive images → host allow-list.
- **Keeping the disk cache across accounts** → the next user sees private photos → clear on sign-out.

## Related

`quality/performance/image-optimization.md` · `backend/files/signed-urls-storage.md` · `quality/performance/mobile-app-performance.md` · `mobile/list-performance.md` · `mobile/file-upload-mobile.md` · `mobile/token-storage-auth.md`
