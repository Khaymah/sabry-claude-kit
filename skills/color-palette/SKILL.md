---
name: color-palette
description: "Picks UI colours with the 60/30/10 rule (60 base, 30 structure, 10 one accent for the CTA), checks contrast with a script, writes semantic tokens and renders a preview. Use when UI work starts on a project with no colours yet, or when the owner asks \"اختارلي ألوان\", \"palette\", \"ألوان البراند\", \"60/30/10\", \"color scheme\". Not when a palette, brand guide or design system exists."
---

# Colour palette, 60/30/10

A screen looks designed when one colour carries most of it, a second gives it structure, and a third appears only where the user should act. This skill picks those three colours for the product, proves they are readable, and hands the frontend semantic tokens instead of hex values.

## When to skip

- The project already has colour tokens, a design system or a client brand guide. Use those. If the owner asks to check them, run step 4 on their colours and report. Do not replace them.
- The owner or project names a house system (`aurora-dark-ui`): that skill owns the colours. So does `ops-dashboard-ui`: it ships its own palette, and only a project with a brand colour changes the accent slots.
- Charts and data series: categorical palettes are a different problem (the `dataviz` skill when present).

## The rule, mapped to UI roles

| Share | Role | Where it goes | Never |
|---|---|---|---|
| **60** | Base | Page background, main surfaces, large sections | A competing second background of similar weight |
| **30** | Structure | Header, footer, alternating bands, cards on the base, navigation, secondary buttons, the brand mark | Body text colour on the 60 unless it passes 4.5:1 |
| **10** | Accent | The primary CTA, "new" badges, the one highlighted word in a headline, active and selected state, focus ring, price tag | Body text, large areas, every button, error states |

The 10 is a budget, not a colour. One CTA style per screen. If a second element wants the accent, it gets the 30 or an outline. Status colours (success, warning, danger) are separate tokens and never reuse the accent. If the accent is red, danger shifts in hue or always carries an icon and text.

## Workflow

1. **Read the product.** Get the product type, the audience, the mood in two or three words, light or dark, what the user mainly does (reads, buys, works all day, books once), and any colour that is already decided (logo, packaging, the client's preference). Take this from the brief, the codebase and the conversation. Ask with `AskUserQuestion` only for what is missing and changes the choice: usually mood and light or dark.

2. **Pick a base.** Open `references/presets.md` and choose the preset whose mood and fit match, or derive one with the method below. Choose by mood and task, not taste:
   - Work all day (dashboards, tools) → a neutral or near-black 60, a calm 30, and one accent.
   - Buy or book once (product, landing, event) → the 60 may be a saturated brand colour.
   - A colour already decided (logo) → it becomes the 30 or the 10, rarely the 60.

   **Deriving when no preset fits:**
   - Set 60 and 30 at opposite ends of lightness. One goes dark (luminance under 0.1), the other light (over 0.6).
   - Make 10 the most saturated colour, with its hue far from the 60 (complementary or split-complementary).
   - Make 10 light enough to carry a dark label.
   - Tint the neutrals toward the 60's hue instead of using pure grey.

3. **Adapt.** Adjust the preset to the product: shift a hue toward the logo, warm or cool the 60, darken an accent that fails. Never copy a preset unchanged for two clients.

4. **Check.** Run:

   ```bash
   python3 "<this skill folder>/scripts/palette.py" "#60hex" "#30hex" "#10hex" --name "<name>"
   ```

   - **Required.** These rows must pass or the palette goes back to step 3: text on 60 and on 30 at 4.5:1, the CTA label on 10 at 4.5:1, 30 separating from 60, and 10 popping on at least one surface (3:1). The script exits 1 when one fails.
   - **Placement.** `USE` marks the surface where the CTA and badges go. `AVOID` means that surface needs a framed shape or no accent.
   - **Advisory.** `NO-TEXT` means the accent can't be small text on that surface. A headline word at 24px, or 18.66px bold, needs only 3:1.

5. **Write tokens.** Add `--css <path>` to emit the variables and the Tailwind v4 `@theme inline` block. They use the semantic names from `Playbooks/frontend/design-tokens-tailwind.md`:
   - `surface`, `surface-raised`, `fg`, `muted`, `border` for the 60
   - `secondary`, `secondary-fg` for the 30
   - `primary`, `primary-fg`, `ring` for the 10
   - `highlight`

   Merge them into the project's one token file following that playbook. The project's token names win when they exist. Add `danger`, `success` and `warning` with their `-fg` pairs, checked the same way. Components use only the semantic utilities, never hex.

6. **Preview and confirm.** Add `--preview <file>.html --template "<this skill folder>/assets/preview.html"`. It renders the three stacked 60/30/10 cards and a sample page using only the tokens: nav, badge, headline with the highlighted word, primary and ghost buttons, and a feature band on the 30. Below them is the check table. Render it to PNG (Playwright) and look at it. Show the owner the swatches with hex values and the preview. Use `AskUserQuestion` to approve, adjust (name what) or try the next candidate. Apply the tokens to components only after approval.

7. **Dark mode, when asked for.** Build it as a second palette, not an inversion:
   - The 60 becomes near-black tinted toward the old 60's hue.
   - The 30 drops in lightness.
   - The 10 usually stays.

   Run step 4 again on it and emit it under `.dark`.

## Report

End with:
- the three colours with their roles
- the checks: every required row and the `USE` surface
- the token file you changed
- where the accent appears on the first screen
- anything left for the owner to decide

## Pitfalls

- **Accent on every button** makes nothing stand out → one primary CTA per screen; the rest are secondary (30) or ghost.
- **White label on a bright accent** (red, orange, yellow, lime) fails AA → use a dark label, or darken the accent and enlarge the label.
- **CTA placed on the surface where the accent disappears** (gold on teal, yellow on cream) makes the button vanish → put it on the `USE` surface, or give it a frame.
- **A saturated 60 on an app used all day** tires the eyes → a neutral 60, with the brand colour moved to the 30.
- **Reusing the accent for errors** makes the user unable to tell "act here" from "something broke" → a separate `danger` token.
- **Hex values in components** mean a palette change touches every file → semantic tokens only.
