# Arabic RTL and localisation in the mobile app

- **Situation:** Arabic-first React Native / Expo app, the layout does not flip, "the app stays LTR after switching to Arabic", back arrows pointing the wrong way, phone numbers and order codes scrambled inside Arabic sentences, Arabic-Indic vs Latin digits, plurals ("٣ طلبات" / "١١ طلبًا"), push notifications in the wrong language, per-app language in Android 13 / iOS settings.
- **Skip when:** web screens (`frontend/rtl-i18n.md`); a single-language LTR app that will stay so. Translated catalog content (product names per language) is `backend/data/i18n-content.md`.
- **Decision:** the app supports RTL natively (`I18nManager` with the `expo-localization` plugin's `supportsRTL`), keeps the chosen language in storage and on the server, applies direction at start-up and reloads the app when a switch changes direction; layouts use start/end styles only, every number and date is formatted with `Intl` for the active locale, mixed-direction values are wrapped in Unicode isolates, and text comes from message catalogs with Arabic plural forms. Arabic is the default when the device language is unsupported, unless the owner says otherwise; the project's i18n library and digit style win.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Arabic-only app: `forcesRTL`, start/end styles, Arabic font, isolates around numbers and codes |
| Standard | Arabic and English: in-app switch with reload, language saved on the server, plurals, localised push and errors |
| Advanced | More languages, per-tenant wording, OS per-app language settings, screenshot tests per language |

## Rules

### Minimum — always, never cut

- `app.json` plugins: `["expo-localization", { "supportsRTL": true }]` (add `"forcesRTL": true` for an Arabic-only app); bare apps keep `android:supportsRtl="true"`.
- Styles use `marginStart`/`marginEnd`, `paddingStart`/`paddingEnd`, `start`/`end`, `borderStartWidth`; never `left`/`right` for layout. `flexDirection: "row"` already flips in RTL; do not flip it again by hand.
- Directional icons (back, chevrons, progress arrows, "send") flip with `transform: [{ scaleX: I18nManager.isRTL ? -1 : 1 }]`; logos, media controls, clocks and checkmarks do not.
- Phone numbers, order codes, plate numbers, emails and Latin brand names inside Arabic text are wrapped in First Strong Isolate / Pop Directional Isolate (`⁨ … ⁩`), so `+20 101 234 5678` and `ORD-2026-000123` never reorder.
- Numbers, amounts and dates are formatted with `Intl` for the active locale at display time; the wire keeps integers, minor units and ISO UTC timestamps (`backend/data/money.md`, `backend/data/time-zones.md`). Digit style (Arabic-Indic `١٢٣` or Latin `123` via `ar-EG-u-nu-latn`) is one setting, used everywhere, and checked in a release build on both platforms.
- Input accepts both digit styles: Arabic-Indic and Persian digits, the Arabic decimal separator `٫` and thousands separator `٬` are normalised at the edge before validation (amounts per `backend/data/money.md`, phones with `NormalizePhone` from `domains/egypt/phone-numbers.md`).
- An Arabic font (bundled with `expo-font`) with each weight registered as its own family; Arabic text gets a larger `lineHeight` than Latin (default 1.5× font size) so diacritics and descenders are not clipped.
- No user-facing string in components: everything goes through the catalog, keys in English, Arabic and English files kept in sync by a CI check.

### Standard — adds

- Switching language: save it locally and in `PATCH /me/preferences`, call `I18nManager.forceRTL`, then reload (`Updates.reloadAsync()`; `DevSettings.reload()` in development). Warn first if a form has unsaved input.
- On start, the saved language wins; first launch uses the device locale if supported, else Arabic, and saves the result.
- Plurals use ICU / `Intl.PluralRules` with all six Arabic forms (zero, one, two, few, many, other). Check `Intl.PluralRules` exists on the target Hermes build and add the `intl-pluralrules` polyfill if it does not.
- Requests send `Accept-Language`; the server validates it against its allow-list, returns error messages in that language (`frontend/validation-messages-arabic.md`), and renders push and SMS text in the user's saved language at send time, never the device's language at an earlier moment.
- Native pickers (date, time) follow the app language where the library allows it; otherwise use a JS picker so the calendar is not English inside an Arabic app.
- Text containers allow two lines or shrink: Arabic and English lengths differ by up to 40% either way; no fixed-width buttons with one-line labels.

### Advanced — adds

- Per-app language in Android 13+ and iOS settings (`supportedLocales` in the plugin config); a change there may restart the app or only recreate the screen (check your Expo version and `allowDynamicLocaleChangesAndroid`), so the locale is re-read on start and on resume.
- Screenshot or visual tests per language and direction for the main screens (`quality/testability/visual-regression.md`).
- Per-tenant overrides of wording live on the server, cached with the catalog version; the bundled catalog is the fallback.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User switches from English to Arabic in settings | Choice saved locally and on the server; `forceRTL(true)`; app reloads once and opens fully RTL on the same screen stack root |
| Switch tapped twice quickly | One save, one reload; the second tap is ignored while switching |
| Device language is French | App opens in Arabic (default) and saves it; the user can switch |
| Customer phone `+20 101 234 5678` inside "اتصل بالعميل على …" | Rendered in order because of the isolate characters; tapping it dials the normalised number |
| User types `١٥٠٫٥٠` in an amount field | Normalised to `150.50` before validation; stored as `15050` minor units |
| "11 orders" in Arabic | `Intl.PluralRules("ar").select(11)` is `many` → "١١ طلبًا", not the `few` form |
| Push for an order update sent while the phone is in English but the account language is Arabic | Push text in Arabic, rendered by the server from the saved preference |
| Attacker sends `Accept-Language` of 5 KB or `../../etc` | Server reads only an allow-listed tag (`ar`, `en`), otherwise the default; never builds a file path or SQL from it; no `500` |
| Old rows: users created before language was stored | Treated as Arabic for server-rendered messages until the app saves the device-derived choice on next launch |
| Data at 100×: catalog grows to 3,000 keys per language | Each language is one JSON loaded at start (about 150 KB); only the active language is parsed; a CI check fails on missing keys instead of showing raw keys |
| Twice / parallel: language changed on the phone while the web app changes it too | Last write to `/me/preferences` wins (server time); the app re-reads the preference on resume and reloads only if direction changes |

## Example — Standard, Expo + TypeScript

```ts
import { DevSettings, I18nManager } from "react-native"
import AsyncStorage from "@react-native-async-storage/async-storage"
import * as Localization from "expo-localization"
import * as Updates from "expo-updates"

export type TLang = "ar" | "en"
const SUPPORTED: readonly TLang[] = ["ar", "en"]

export async function ResolveLanguage(): Promise<TLang> {
  const Saved = await AsyncStorage.getItem("Language")
  if (Saved === "ar" || Saved === "en") return Saved
  const Device = Localization.getLocales()[0]?.languageCode
  return SUPPORTED.find((L) => L === Device) ?? "ar"
}

export async function ApplyDirection(Lang: TLang) {
  const WantRtl = Lang === "ar"
  I18nManager.allowRTL(true)
  if (I18nManager.isRTL === WantRtl) return false
  I18nManager.forceRTL(WantRtl)
  return true
}

let Switching = false
export async function SwitchLanguage(Lang: TLang) {
  if (Switching) return
  Switching = true
  try {
    await AsyncStorage.setItem("Language", Lang)
    await Api.Patch("/me/preferences", { Language: Lang }).catch(() => undefined)
    if (!(await ApplyDirection(Lang))) return
    if (__DEV__) DevSettings.reload()
    else await Updates.reloadAsync()
  } finally {
    Switching = false
  }
}

export const Isolate = (Text: string) => `⁨${Text}⁩`

export function NumberLocale(Lang: TLang, LatinDigits: boolean) {
  return Lang === "ar" ? (LatinDigits ? "ar-EG-u-nu-latn" : "ar-EG") : "en-EG"
}
```

Typechecked with Expo SDK 54 (`expo-localization` 17, `expo-updates` 29, React Native 0.81); `Api` is the project's client. `ResolveLanguage` and `ApplyDirection` run before the first render (while the splash screen is held), so the first frame already has the right direction. A failed preference save is retried on the next start from the local value.

Other stacks: Flutter sets `locale` and `supportedLocales` on `MaterialApp` (direction follows the locale without a restart), uses `EdgeInsetsDirectional` and `intl` / ARB files for plurals.

## Verify

- [ ] `[M]` `grep -rnE "marginLeft|marginRight|paddingLeft|paddingRight|left:|right:" src/` returns only reviewed exceptions.
- [ ] `[M]` A phone number and an order code inside an Arabic sentence display in the right order on Android and iOS release builds.
- [ ] `[M]` An amount typed with Arabic-Indic digits is accepted and stored in minor units.
- [ ] `[S]` Switching language flips the whole app after one reload and survives a cold start.
- [ ] `[S]` A push for an Arabic-account user arrives in Arabic on an English-language phone.
- [ ] `[A]` Screenshot tests pass for the main screens in both directions.

## Pitfalls

- **`forceRTL` without a reload** → half the app flipped until the next cold start → reload right after.
- **`left`/`right` styles and hand-flipped rows** → double flips and broken layouts → start/end only.
- **Formatting money with `toFixed` and string concatenation** → wrong digits and currency placement → `Intl.NumberFormat` for the locale.
- **Device language decides push text** → users get English pushes on a borrowed phone → saved account language.

## Related

`frontend/rtl-i18n.md` · `frontend/validation-messages-arabic.md` · `backend/data/i18n-content.md` · `backend/data/money.md` · `domains/egypt/phone-numbers.md` · `domains/messaging/push.md` · `mobile/accessibility-mobile.md`
