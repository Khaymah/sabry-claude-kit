# UX design — TBD (project name)

> Template for `Plan/Project/04-design.md`. Closes gate G3. Sources: Roles/UI-UX.md.
> Write it in the owner's language, headings and labels too; ids, status words, `TBD`, `Open:` and `N/A:` stay as written. Replace every `TBD`. A part that does not apply says `N/A: <reason>` once, a table in one row. Keep the order of the headings.
> Delete this note when the document is written.

## Users and context

| User role | Goal | Device and conditions |
|---|---|---|
| TBD (who) | TBD (what they are trying to finish) | TBD (phone or desktop, network, language) |

## Screen list

| Screen | Where it is | Roles | SCOPE lines |
|---|---|---|---|
| TBD (screen name) | TBD (route or menu path) | TBD (who can open it) | TBD (ids from 01-scope.md) |

## Critical journeys

One block per journey that the product cannot fail at.

### Journey 1

- Name: TBD (the user's goal in a few words)
- Who and SCOPE lines: TBD (role and ids)
- Steps: TBD (screen to screen, in order)
- Success ends with: TBD (what the user sees and what was saved)
- Failure path: TBD (what goes wrong and how the user recovers)

## Screen states

One row for each screen in the screen list.

| Screen | Empty | Loading | Error | Success |
|---|---|---|---|---|
| TBD (screen name) | TBD (message and next action) | TBD (what shows while waiting) | TBD (message and retry) | TBD (confirmation or loaded view) |

## Design system

- System or palette: TBD (name of the system, or the chosen colours)
- Where it lives: TBD (repo path or design file link)
- Fonts: TBD (Arabic and Latin families)
- Shared components: TBD (where they are and which are new)
- Themes: TBD (light, dark or both)

Rules: Roles/UI-UX.md

## Responsive and RTL

- Smallest supported width: TBD (pixels)
- Layout on a phone: TBD (navigation, tables, forms)
- Layout on a desktop: TBD (what changes)
- Languages and direction: TBD (which are RTL, which is the default)
- Mixed text and numbers: TBD (digits, dates, currency, phone numbers)
- Directional icons: TBD (which mirror in RTL)

## Access and failure behaviour

| Situation | What the user sees | What they can do next |
|---|---|---|
| No permission | TBD (screen or message, hidden or disabled items) | TBD (way back or who to ask) |
| Failed request | TBD (message, whether typed input is kept) | TBD (retry or other path) |
| Expired session | TBD (message, what happens to unsaved work) | TBD (sign in and return to the same place) |

## Accessibility

- Target: TBD (standard and level)
- Keyboard and screen reader: TBD (which journeys are checked)
- Contrast and touch targets: TBD (how they are checked)

## Review

- Mockups or prototype: TBD (link or repo path, or how screens were rendered and checked)
- Approved by: TBD (name and date)
- Open questions: TBD (what is still undecided and who answers)
