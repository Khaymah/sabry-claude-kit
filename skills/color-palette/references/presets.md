# Presets: six 60/30/10 palettes

Starting points taken from reference designs the owner collected. The 60 and 30 values were sampled from the rendered pages; the 10 values are the published ones. Every number below came from `scripts/palette.py`. Use a preset as a base, then adapt it to the product (`SKILL.md` step 3). Never ship one unchanged to two clients.

How to read a row:
- **Label on** is the text colour that passes 4.5:1 on that colour (from `on_color`).
- **10 lives on** is the surface where the accent reaches 3:1. Put the CTA, badges and the highlighted word there. On the other surface, give the accent a frame or keep it off.
- **Highlight** is the colour of the one emphasised word in a headline.

## 1. Charcoal · Teal · Gold (dark, calm, premium)

| Role | Hex | Label on |
|---|---|---|
| 60 | `#0A090E` | `#FFFFFF` (19.8:1) |
| 30 | `#11B8A5` | `#111111` (7.6:1) |
| 10 | `#F5B942` | `#111111` (10.7:1) |

- **Fits:** productivity apps, AI tools, note-taking, finance dashboards. It suits anything that should feel focused at night.
- **10 lives on:** 60 (11.2:1). Gold on teal is 1.4:1, so never put the CTA inside a teal block.
- **Highlight:** gold. The reference used teal for the headline's key word ("بتفكر"), which is 8.0:1 on charcoal and fine as an alternative.

## 2. Navy · Grey · Phosphor green (dark, technical, energetic)

| Role | Hex | Label on |
|---|---|---|
| 60 | `#1B2435` | `#FFFFFF` (15.6:1) |
| 30 | `#9BA4B3` | `#111111` (7.5:1) |
| 10 | `#3DFF8B` | `#111111` (14.3:1) |

- **Fits:** gaming gear, developer tools, hardware, esports, security products.
- **10 lives on:** 60 (11.8:1). On grey it is 1.9:1, so the feature strip on grey uses dark text and keeps green out of it.
- **Highlight:** phosphor green. It also works for glowing details on product renders.

## 3. Vanilla · Navy · Bright red (light, warm, appetite)

| Role | Hex | Label on |
|---|---|---|
| 60 | `#F2EAD7` | `#111111` (15.8:1) |
| 30 | `#212B46` | `#FFFFFF` (14.0:1) |
| 10 | `#FF3B3B` | `#111111` (5.3:1) |

- **Fits:** food and drink, cafés, FMCG and packaged products, and bold retail.
- **10 lives on:** 30 (4.0:1). On vanilla it is 2.95:1, just under the line.
- **Watch:** the reference put a white label on the red button, which is 3.5:1 and fails AA for normal text. Either use a dark label (5.3:1), or darken the button to `#E62B2B` (white 4.4:1, still short) and set the label at 18.66px bold or more, which counts as large text (3:1).
- **Highlight:** navy by default. A red headline word needs `#E8282E` (3.7:1 on vanilla) or darker.

## 4. Emerald · Cream · Canary yellow (bold brand, confident)

| Role | Hex | Label on |
|---|---|---|
| 60 | `#0D5A48` | `#FFFFFF` (8.2:1) |
| 30 | `#F1EAD7` | `#111111` (15.7:1) |
| 10 | `#FFD60A` | `#111111` (13.4:1) |

- **Fits:** consumer electronics, audio, eco and outdoor brands, and launches that need one strong brand colour.
- **10 lives on:** 60 (5.8:1). It never goes on cream (1.2:1).
- **Note:** here the 60 is a saturated brand colour, not a neutral. That works when the page is mostly hero and product. A long-form page or a dashboard needs a neutral 60 instead (swap to cream-as-60, emerald-as-30).

## 5. Warm beige · Olive · Light orange (light, natural, friendly)

| Role | Hex | Label on |
|---|---|---|
| 60 | `#E3D6C5` | `#111111` (13.2:1) |
| 30 | `#4A583C` | `#FFFFFF` (7.6:1) |
| 10 | `#FF8F3A` | `#111111` (8.3:1) |

- **Fits:** outdoor gear, home goods, lifestyle, handmade or natural products.
- **10 lives on:** 30 (3.4:1). On beige it is 1.6:1, so an orange button on beige must have a dark label and a visible shape (its fill alone does not separate it). White on orange is 2.3:1: never.
- **Highlight:** olive. Orange text on beige is unreadable.

## 6. Violet · White · Lemon yellow (loud, young, events)

| Role | Hex | Label on |
|---|---|---|
| 60 | `#5D2DFF` | `#FFFFFF` (6.4:1) |
| 30 | `#FFFFFF` | `#111111` (18.9:1) |
| 10 | `#E4F23A` | `#111111` (15.3:1) |

- **Fits:** festivals, ticketing, campaigns, youth brands, limited-time offers.
- **10 lives on:** 60 (5.2:1). On white it is 1.2:1, so cards on white carry no lemon.
- **Note:** a saturated 60, as in preset 4. Use it for event and campaign pages, not for an app people use all day.

## Patterns across the six

| Pattern | What it means for a new palette |
|---|---|
| 60 and 30 sit at opposite ends of lightness (dark/light or light/dark) | The page reads in two clear layers. A 30 close in lightness to 60 fails "30 separates from 60" |
| 10 is the most saturated colour and is far in hue from 60 | Usually complementary or split-complementary (green/yellow, navy/red, violet/lemon) |
| 10 always carries a dark label | Bright accents are light colours. White labels on them fail |
| 10 pops on one surface and disappears on the other | Decide which surface hosts the CTA before placing anything |
| A saturated 60 is for hero, product and event pages | Daily-use apps take a neutral or near-black 60 |
