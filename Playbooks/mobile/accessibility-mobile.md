# Accessibility in the mobile app

- **Situation:** TalkBack or VoiceOver reads "button, button, image" or nothing, icons without labels, tiny tap targets, text cut off when the user enlarges the font, Arabic labels read with an English voice, form errors nobody hears, animations that make users dizzy, a client or tender asking for WCAG on the mobile app.
- **Skip when:** never fully; at least Minimum applies to every screen. Web screens: `frontend/accessibility.md`.
- **Decision:** target WCAG 2.2 AA through the platform's own accessibility tree: every touchable has a role, a label in the active language and its state; rows read as one element; touch targets are at least 48×48 dp; text scales with the system font size up to a cap that keeps layouts usable; errors and async results are announced; and reduce-motion is honoured. A client's stricter standard wins; labels never contain secrets.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Every app: labels and roles, 48 dp targets, font scaling not disabled, contrast 4.5:1 |
| Standard | Production app: rows as one element, announced errors and results, reduce motion, screen-reader pass per release |
| Advanced | Government, health, banking or tender requirement: audited flows, automated checks in CI, documented conformance |

## Rules

### Minimum — always, never cut

- Every `Pressable` / touchable has `accessibilityRole` and an `accessibilityLabel` from the catalog in the active language; icon-only buttons are never unlabelled. Labels say what it does ("حذف المنتج"), not what it looks like ("أيقونة سلة").
- State is exposed, not drawn only: `accessibilityState={{ disabled, selected, checked, busy, expanded }}`.
- Touch targets are at least 48×48 dp (Android) / 44×44 pt (iOS): `minHeight` / `minWidth` on the touchable, or `hitSlop` for small visual icons.
- Never set `allowFontScaling={false}` on body text; cap with `maxFontSizeMultiplier` (default 2 for body, 1.6 for buttons and tab labels) and let containers grow (no fixed heights on text).
- Text and icons meet 4.5:1 contrast (3:1 for large text and essential icons), in light and dark themes; colour is never the only signal (a failed status also has text or an icon).
- Decorative images are hidden (`accessible={false}`, `importantForAccessibility="no"`); meaningful images have a label.
- Password, PIN and OTP fields use `secureTextEntry` (OTP may stay visible but never in a label); labels, hints and `accessibilityValue` never include tokens, full card numbers or national ids, because accessibility services and screen recordings can read them.
- Server-side validation and permissions do not depend on any of this: the API re-checks every action whatever the UI did.

### Standard — adds

- A list row is one focusable element with a combined label ("طلب رقم ١٢٣، قيد التوصيل، ٤٥٠ جنيه") and its children hidden from the reader; actions inside the row (call, delete) are exposed as `accessibilityActions` or separate buttons.
- Form errors are announced once when they appear (`accessibilityLiveRegion` on Android, `AccessibilityInfo.announceForAccessibility` on iOS; both on Android reads it twice) and focus moves to the first invalid field on submit; async results ("تم الحفظ", "فشل الإرسال") are announced, not only toasted.
- After navigation, focus starts at the screen title; modals and bottom sheets trap focus and return it on close (use the navigation and sheet library's accessible modes).
- Reduce motion: when `isReduceMotionEnabled()` is true, replace slides, parallax and auto-playing animations with fades or none; carousels never auto-advance.
- Arabic labels read with the Arabic voice: the app language is set before render (`mobile/rtl-localisation-mobile.md`); mixed Latin terms inside a label keep their isolates; on iOS `accessibilityLanguage` is set when a label's language differs from the app's.
- Time limits (OTP countdown, session timeout) warn before expiry and can be extended (`AccessibilityInfo.getRecommendedTimeoutMillis` for auto-dismissed messages).
- One screen-reader pass per release on the main flows (sign-in, search, checkout, the app's core job) with TalkBack and VoiceOver, in Arabic.

### Advanced — adds

- `eslint-plugin-react-native-a11y` in CI; component tests query by role and label (`getByRole("button", { name })`), which fails when a label is missing.
- Android Accessibility Scanner and Xcode Accessibility Inspector reports attached to the release; a written conformance statement per WCAG criterion for tenders.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Icon-only "delete" button | Read as "حذف المنتج، زر"; never "button" or the icon file name |
| System font at 200% on a 5-inch Android | Body text scales to its cap; rows grow in height; nothing overlaps or is cut; buttons wrap to two lines |
| Order list of 2,000 rows with TalkBack | Each visible row is one element with a combined label in a virtualised list; swiping moves row by row, not through every child text |
| Submit with three invalid fields | First invalid field gets focus; error text announced; nothing is only red |
| Tapping "pay" twice with a screen reader's double-tap | Button `disabled` and `busy` while pending; the server's idempotency key makes a second request a replay (`backend/reliability/idempotency.md`) |
| Reduce motion on | Onboarding slides cross-fade; no parallax; the carousel waits for the user |
| Malicious app with an Accessibility Service reads the screen | Password and PIN fields are `secureTextEntry`; labels hold no tokens or full card numbers; server checks every action regardless of the UI |
| Hidden admin button reachable by a screen reader (rendered but transparent) | Not rendered for users without the permission; the API returns `403` / `404` anyway (`backend/auth/rbac.md`) |
| Dark mode with brand colour `#7A7A7A` text on `#1C1C1E` | Fails 4.5:1 → a lighter token is used for text in dark mode |
| Data at 100×: 300 screens across the app | Lint and role-based component tests catch missing labels in CI; manual passes stay on the 5–10 main flows |
| Twice / parallel: an announcement fires while another is speaking | `announceForAccessibilityWithOptions(Text, { queue: true })` on iOS, so the earlier message is not cut off |

## Example — Standard, React Native + TypeScript

```tsx
import React, { useEffect, useState } from "react"
import { AccessibilityInfo, ActivityIndicator, I18nManager, Platform, Pressable, Text, TextInput, View } from "react-native"

export function OrderRow({ Order, OnOpen }: { Order: TOrder; OnOpen: (Id: string) => void }) {
  return (
    <Pressable
      onPress={() => OnOpen(Order.Id)}
      accessibilityRole="button"
      accessibilityLabel={T("Orders.RowLabel", { Number: Order.Number, Status: T(`Status.${Order.Status}`), Total: FormatMoney(Order.TotalMinor) })}
      accessibilityHint={T("Orders.OpenHint")}
      style={{ minHeight: 56, paddingHorizontal: 16, flexDirection: "row", alignItems: "center" }}
    >
      <View style={{ flex: 1 }} importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
        <Text maxFontSizeMultiplier={2}>{Order.Number}</Text>
        <Text maxFontSizeMultiplier={2}>{FormatMoney(Order.TotalMinor)}</Text>
      </View>
      <View style={{ transform: [{ scaleX: I18nManager.isRTL ? -1 : 1 }] }}><Chevron /></View>
    </Pressable>
  )
}

export function SubmitButton({ Label, Pending, OnPress }: { Label: string; Pending: boolean; OnPress: () => void }) {
  return (
    <Pressable
      onPress={OnPress}
      disabled={Pending}
      accessibilityRole="button"
      accessibilityLabel={Label}
      accessibilityState={{ disabled: Pending, busy: Pending }}
      hitSlop={8}
      style={{ minHeight: 48, minWidth: 48, justifyContent: "center", alignItems: "center" }}
    >
      {Pending ? <ActivityIndicator accessibilityLabel={T("Common.Sending")} /> : <Text maxFontSizeMultiplier={1.6}>{Label}</Text>}
    </Pressable>
  )
}

export function PhoneField({ Error, Value, OnChange }: { Error: string | null; Value: string; OnChange: (V: string) => void }) {
  useEffect(() => { if (Error && Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(Error) }, [Error])
  return (
    <View>
      <Text nativeID="PhoneLabel">{T("Customer.Phone")}</Text>
      <TextInput value={Value} onChangeText={OnChange} accessibilityLabel={T("Customer.Phone")} accessibilityLabelledBy="PhoneLabel" keyboardType="phone-pad" autoComplete="tel" style={{ minHeight: 48 }} />
      {Error ? <Text accessibilityLiveRegion="polite">{Error}</Text> : null}
    </View>
  )
}

export function UseReduceMotion() {
  const [Reduce, SetReduce] = useState(false)
  useEffect(() => {
    void AccessibilityInfo.isReduceMotionEnabled().then(SetReduce)
    const Sub = AccessibilityInfo.addEventListener("reduceMotionChanged", SetReduce)
    return () => Sub.remove()
  }, [])
  return Reduce
}
```

Typechecked against React Native 0.81 types (`T`, `FormatMoney`, `Chevron` and `TOrder` are the app's own). `accessibilityLabelledBy` is Android; iOS reads `accessibilityLabel`. `accessibilityLiveRegion` announces the error on Android; the `announceForAccessibility` call runs on iOS only, so TalkBack does not read it twice.

Other stacks: Flutter uses `Semantics(label:, button: true)`, `MergeSemantics` for rows, `MediaQuery.textScalerOf` with a clamp, and `MediaQuery.disableAnimationsOf` for reduce motion.

## Verify

- [ ] `[M]` With TalkBack on, every control on the main screens announces a role and an Arabic label.
- [ ] `[M]` At the largest system font size, the main screens show no clipped or overlapping text.
- [ ] `[M]` Contrast of text tokens checked in light and dark themes (≥ 4.5:1).
- [ ] `[S]` Submitting an invalid form announces the error and focuses the first invalid field.
- [ ] `[S]` With reduce motion on, no slide or parallax animation plays.
- [ ] `[A]` CI fails on a touchable without a label (lint or a role-based test).

## Pitfalls

- **`allowFontScaling={false}` everywhere** → unreadable for low-vision users → cap with `maxFontSizeMultiplier`.
- **Every text in a row focusable** → 6 swipes per row → one element with a combined label.
- **Toast-only feedback** → screen-reader users never learn the result → announce it.
- **English labels in an Arabic app** → read with the wrong voice → catalog labels in the active language.

## Related

`frontend/accessibility.md` · `mobile/rtl-localisation-mobile.md` · `quality/testability/accessibility-tests.md` · `quality/performance/mobile-app-performance.md` · `backend/reliability/idempotency.md`
