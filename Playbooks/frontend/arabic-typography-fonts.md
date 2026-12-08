# Arabic typography

- **Situation:** Arabic text that looks wrong after the font loads: "the dots and tashkeel are cut off", "the Arabic looks tiny next to the English", "bold looks smeared", underlines crossing the dots, italic Arabic, letters disconnected by letter spacing, justified paragraphs with huge gaps, two-line clamps that cut the descenders, "the table numbers don't line up", choosing a font family for Arabic and English together.
- **Skip when:** how font files are subset, loaded, preloaded and cached: `quality/performance/font-loading.md`; direction, mirroring and `Intl` formatting: `frontend/rtl-i18n.md`; which digits to show: `frontend/arabic-latin-numerals.md`; the token file itself: `frontend/design-tokens-tailwind.md`.
- **Decision:** one family that covers Arabic and Latin (IBM Plex Sans Arabic, Noto Sans Arabic, Cairo, Tajawal) in at most two real weights, a type scale whose Arabic sizes start at 16 px for body with line height about 1.75 for body and 1.4 for headings, typography rules keyed by `:lang(ar)` rather than by component, and no effect that breaks Arabic shaping: no letter spacing, no italic, no uppercase transform, no synthetic bold, no `break-all`, no full justification on narrow columns. Families, sizes and line heights are defaults when the project has none; the designer's tokens win if they keep the shaping rules, which are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any Arabic interface |
| Standard | Arabic and English side by side, tables of numbers, long-form content, design tokens |
| Advanced | Editorial content with tashkeel (Quran verses, poetry, children's learning), several brand fonts per tenant |

## Rules

### Minimum — always, never cut

- Never `letter-spacing` (Tailwind `tracking-*`) on Arabic: it disconnects the letters. Headings that use tracking for Latin reset it under `:lang(ar)`.
- No italic and no `uppercase` for Arabic: Arabic has neither; emphasis is weight or colour, so `<em>` and `<i>` render bold under `:lang(ar)`.
- `font-synthesis: none` on `html`, and only weights that exist as files: a missing 600 makes the browser smear a fake bold over the 400 file.
- Never `word-break: break-all` or a JS cut by character count on Arabic text: it splits inside a word and breaks joining. Long unbroken strings (URLs, codes) wrap with `overflow-wrap: break-word`; `anywhere` only on the URL or code element inside a table or flex cell, because on Arabic text it lets the column shrink and split words.
- Never `font-variant-ligatures: none` or `font-feature-settings: "liga" 0` on Arabic: some fonts build lam-alef (`لا`) from them.
- Arabic body text at least 16 px and captions at least 14 px; Arabic glyphs are visually smaller than Latin at the same size (`frontend/accessibility.md` contrast rules still apply).

### Standard — adds

- Line height: body 1.75, short UI labels 1.5, headings 1.4; anything lower clips the dots, hamza and tashkeel above and below. Values live in the type-scale tokens (`text-body`, `text-caption`, `text-title` with their `--line-height`), never per component.
- Any element with `overflow: hidden` around Arabic text (single-line `truncate`, `line-clamp-*`, avatars with initials, badges) keeps `padding-block` of about 0.15em so marks above and below are not cut.
- Links under `:lang(ar)` get `text-underline-offset: 0.3em` and a 1 px thickness so the underline passes below the dots instead of through them.
- Paragraphs are `text-start`, not `text-justify`: browsers justify Arabic by stretching spaces (no kashida), which leaves rivers in narrow columns. Justify only wide editorial columns and only after the owner sees it.
- Mixed scripts: Latin words inside Arabic text use the same family when it has both scripts; with two families, the Latin face gets `size-adjust` so its x-height matches the Arabic, otherwise brand names look shouted or tiny.
- Tables and totals use `tabular-nums` so columns align; check the chosen Arabic font ships tabular forms for Arabic-Indic digits (some do not, and then digits shift).
- Arabic punctuation in catalog strings: `،` `؛` `؟` and `«»`, never Latin `,` `;` `?` inside Arabic sentences; codes and numbers keep their own punctuation.
- Headings may use `text-wrap: balance`; long paragraphs use `text-wrap: pretty` only where supported, with no fallback needed.
- Do not set `text-rendering: optimizeLegibility` on body text: shaping already runs, and on long pages it slows layout on low-end Android.

### Advanced — adds

- Text with full tashkeel (Quran, poetry, learning apps) uses a font designed for it (Amiri, Noto Naskh Arabic) with line height at least 2 and is tested at the smallest size used; the UI font stays a sans family.
- Quranic text is rendered from a verified Unicode source and never re-typed, re-shaped or line-broken by our code (confirm the source and licence with the owner).
- Tenant brand fonts go through the validation in `quality/performance/font-loading.md`; the typography tokens stay the same.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Heading with `tracking-wide` copied from the English design | The unlayered `:lang(ar)` reset beats the utility; letter spacing 0; letters stay joined |
| Arabic name in a single-line `truncate` cell with line height 1.2 | `padding-block: 0.15em` keeps the dots under `ي` and the hamza visible; ellipsis at the logical end |
| `line-clamp-2` on an Arabic product description | Two full lines with descenders intact, ellipsis at the end of line two on the left in RTL |
| Design asks for weight 600, only 400 and 700 files loaded | 700 is used (token maps 600 → 700); no synthetic bold because `font-synthesis: none` |
| Attacker submits a name with 200 stacked combining marks (tashkeel flood) | Server rejects more than 3 consecutive combining marks (U+064B–U+065F, U+0670) with `400 VALIDATION_FAILED`; old rows render inside containers with `overflow: clip`, so marks cannot paint over neighbouring rows |
| 3,000-character URL pasted in an Arabic comment | Wraps with `overflow-wrap: break-word`; no horizontal scroll; Arabic words around it unbroken |
| English brand name inside an Arabic sentence with two families | The Latin face has `size-adjust`; the brand matches the Arabic x-height |
| Amounts column with Arabic-Indic digits | `tabular-nums` aligns them; if the font lacks tabular Arabic digits, the column switches to the policy's Latin digits or another font after the owner agrees |
| Data at 100×: 20,000-word article on a mid-range Android | No `optimizeLegibility`, no per-span font changes; layout stays under 100 ms per scroll frame in the Performance panel |
| Twice / parallel: language switched twice quickly | Typography follows `lang` on the server-rendered `<html>`; the last choice wins; no client class toggling, no flash of the other language's metrics |

## Example — Standard, Tailwind v4 CSS

```css
@import "tailwindcss";

@theme {
  --font-sans: var(--font-app), Tahoma, Arial, sans-serif;
  --text-body: 1rem;
  --text-body--line-height: 1.75;
  --text-caption: 0.875rem;
  --text-caption--line-height: 1.6;
  --text-title: 1.5rem;
  --text-title--line-height: 1.4;
}

@layer base {
  html { font-synthesis: none; overflow-wrap: break-word; }
  :lang(ar) a { text-underline-offset: 0.3em; text-decoration-thickness: 1px; }
}

:lang(ar) { letter-spacing: 0; font-style: normal; text-transform: none; word-break: normal; }
:lang(ar) :is(em, i, cite) { font-style: normal; font-weight: 700; }

@utility truncate-ar {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding-block: 0.15em;
}
```

```tsx
export function CustomerCell({ Name, BalanceText }: { Name: string; BalanceText: string }) {
  return (
    <td className="text-body">
      <bdi className="block truncate-ar">{Name}</bdi>
      <span className="text-caption tabular-nums">{BalanceText}</span>
    </td>
  )
}
```

`--font-app` comes from the `next/font` setup in `quality/performance/font-loading.md`. Compiled with Tailwind CSS 4.3: `text-body` emits the size and its line height, `truncate-ar` and `tabular-nums` emit as written. The `:lang(ar)` resets stay outside `@layer`: Tailwind v4 utilities live in a cascade layer, so a reset inside `@layer base` loses to `tracking-wide`, `italic` or `uppercase` on the same element, while unlayered rules beat every layer. Combining-mark cap on the server: `/[\u064B-\u065F\u0670]{4,}/u` fails validation (a literal range from U+064B to U+0670 would also catch the Arabic-Indic digits U+0660–U+0669). Other stacks: plain CSS uses the same `:lang(ar)` block; Tailwind v3 puts the scale in `fontSize` with `[size, lineHeight]` pairs.

## Verify

- [ ] `[M]` `grep -rn "tracking-\|italic\|uppercase\|break-all" src` hits nothing applied to Arabic text (or each hit is reset under `:lang(ar)`).
- [ ] `[M]` The fixture `إِنَّ الْإِنْسَانَ لَفِي خُسْرٍ — لا بيت ١٢٣` renders joined, marks intact, in a `truncate-ar` cell.
- [ ] `[S]` A 600-weight element shows the real 700 file (DevTools Rendered Fonts: no synthetic style).
- [ ] `[S]` An amounts column aligns at the decimal point in both digit policies.
- [ ] `[S]` Underlined Arabic links do not cross the dots at 100% and 200% zoom.
- [ ] `[A]` Text with full tashkeel at the smallest used size shows every mark without overlap.

## Pitfalls

- **Latin line heights (1.2–1.4) for Arabic body** → clipped marks, cramped lines → 1.75 tokens.
- **Tracking and uppercase from the Latin design system** → broken joining → reset under `:lang(ar)`.
- **Loading a 600 weight that does not exist** → smeared synthetic bold → map to real weights, `font-synthesis: none`.
- **`text-justify` on mobile cards** → rivers of white space → `text-start`.

## Related

`quality/performance/font-loading.md` · `frontend/rtl-i18n.md` · `frontend/design-tokens-tailwind.md` · `frontend/arabic-latin-numerals.md` · `frontend/accessibility.md` · `frontend/print-pages-web.md`
