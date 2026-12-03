# Licences in client deliverables

- **Situation:** "who owns the code we deliver?", the client's lawyer asks for a licence list, an AGPL package in a SaaS product, a GPL library inside a mobile app, the client sends a font file they found online, Font Awesome Pro or a paid Arabic font, stock photos, code copied from Stack Overflow or a gist, your own reusable starter kit inside client projects, the client wants to open-source the system.
- **Skip when:** the decision to add a package and its update flow (`practices/dependency-management.md`, which owns the one-line licence allowlist at add time); this file covers what the delivered product owes and who owns what.
- **Decision:** every client deliverable ships with a licence inventory of dependencies (generated in CI from the lockfile) and of non-code assets (fonts, icons, images, sounds, listed by hand with proof of licence in the client's name); permissive licences (MIT, BSD, ISC, Apache-2.0, OFL for fonts) are used with their notices kept, copyleft and non-commercial licences go to the owner before use, unlicensed code is never used, and the contract states that custom code passes to the client on full payment while your pre-existing tools stay yours under a perpetual licence to the client. The allowlist and contract wording are defaults when the owner has none; the owner's lawyer confirms the wording, and the client contract wins.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any delivered project: allowlist check in CI, asset list with sources, IP clause in the contract |
| Standard | Paying client or app-store release: notices file shipped, paid assets licensed in the client's name, inventory delivered at handover |
| Advanced | Enterprise, tender or open-sourcing: SBOM per release, legal review of the inventory, licence compatibility check before publishing the code |

## Rules

### Minimum — always, never cut

- CI fails on a production dependency whose licence is not on the allowlist (default: MIT, ISC, BSD-2-Clause, BSD-3-Clause, Apache-2.0, 0BSD, CC0-1.0, Unlicense). "X OR Y" passes when one side is allowed; "X AND Y", "WITH", unknown and guessed (`*`) licences go to a person.
- GPL, LGPL, AGPL, MPL, SSPL, BUSL, "source available" and non-commercial licences need the owner's written decision per package before merge, with the reason recorded.
- AGPL or SSPL code in a server the client runs as a service is not used without the owner's and the client's lawyer's approval: network use can oblige publishing the source.
- No code from a repo, gist or snippet without a licence; "no licence" means no rights. Stack Overflow snippets (CC BY-SA) are rewritten, not pasted.
- Non-code assets have a recorded source and licence: fonts, icon sets, images, illustrations, sounds, map tiles. Assets "found online" are not used.
- Paid assets (commercial Arabic fonts, Font Awesome Pro, stock photos) are bought in the client's name for the client's domains and apps, or included in your price with the licence transferred; never your personal licence reused across clients.
- The contract names ownership: custom code and deliverables assigned to the client on full payment; your pre-existing libraries and templates listed and licensed to the client perpetually and non-exclusively.

### Standard — adds

- `THIRD_PARTY_NOTICES` file generated from the lockfile ships with every build; mobile apps show it on a "licences" screen; Apache-2.0 `NOTICE` texts are kept.
- The licence inventory (dependencies plus assets, with proof of purchase) is delivered at handover (`practices/client-handover.md`).
- GPL libraries are not bundled into apps distributed through Apple's App Store unless the owner's lawyer approves (its terms are widely held to conflict with GPL); LGPL in a bundled JavaScript or mobile build goes to the owner.
- Web font licences are checked for their limits (domains, page views, apps); a font licensed for desktop only is not embedded on the web.
- Code an AI agent produced is checked like copied code when it looks lifted (long verbatim blocks, foreign naming, licence headers) (`practices/working-with-ai-agents.md`).

### Advanced — adds

- CycloneDX SBOM attached to each release (`practices/dependency-management.md`); the inventory reviewed by the client's lawyer before go-live.
- Before open-sourcing a client project: every dependency's licence compatible with the chosen licence, secrets purged from history, the client's written decision.

## Edge cases

| Case | Expected behaviour |
|---|---|
| A transitive dependency is AGPL-3.0 inside a SaaS backend | CI fails; the owner decides: replace it, isolate it as a separate unmodified service, or accept with the lawyer's approval recorded |
| Client sends a commercial Arabic font file "we downloaded it" | Not used until a licence in the client's name covering web and app use is shown; until then an OFL font with similar metrics |
| Mobile app uses a GPL-licensed charting library | Replaced before the store release unless the owner's lawyer approves in writing |
| Package is "MIT OR GPL-3.0" | Allowed under MIT; the inventory records the chosen licence |
| Package is "(MIT AND GPL-3.0)" or "MIT + Commons Clause" (reported as `MIT*`) | Fails the gate: both terms apply, or the licence is not valid SPDX; the owner decides |
| Package has no licence field and no LICENSE file | Treated as no rights; replaced or the author asked for a licence in writing |
| Your own starter kit (auth, admin layout) is in every client project | Listed in the contract as pre-existing; the client gets a perpetual, non-exclusive licence; you keep the right to reuse it |
| Attacker: a typo-squatted package declares MIT | The licence check passes, which proves nothing about safety; the supply-chain checks still decide (`security/dependency-supply-chain.md`) |
| Data at 100×: a monorepo with 1,400 transitive packages | Checked automatically in CI from the installed tree in seconds; only packages outside the allowlist reach a person |
| Twice / parallel: the same library appears at two versions, one relicensed in its new major | Each installed version is checked separately; the relicensed version fails and the tree is pinned to the last allowed one |
| Client wants to publish the project as open source | Their decision as owner; the inventory is checked for compatibility, paid assets removed or replaced, history scanned for secrets first |

## Example — Standard, CI licence gate and notices

```bash
set -euo pipefail
bun install --frozen-lockfile
bunx license-checker@25.0.1 --production --excludePrivatePackages --json > licences.json
bun scripts/licence-gate.ts < licences.json
bunx license-checker@25.0.1 --production --excludePrivatePackages --plainVertical > THIRD_PARTY_NOTICES.txt
bunx license-checker@25.0.1 --production --excludePrivatePackages --files third-party-licences
```

```ts
const Allowed = new Set(["MIT", "ISC", "BSD-2-Clause", "BSD-3-Clause", "Apache-2.0", "0BSD", "CC0-1.0", "Unlicense"]);
const ApprovalText = await Bun.file("licence-approvals.txt").text().catch(() => "");
const Approved = new Set(ApprovalText.split("\n").map((L) => L.trim()).filter(Boolean));
const Tree: Record<string, { licenses?: string | string[] }> = await Bun.stdin.json();
const Bad = Object.entries(Tree).filter(([Pkg, Info]) => {
  if (Approved.has(Pkg)) return false;
  const Expr = [Info.licenses ?? "UNKNOWN"].flat().join(" OR ").replace(/[()]/g, "").trim();
  if (/\s(AND|WITH)\s|\+/i.test(Expr)) return true;
  return !Expr.split(/\s+OR\s+/i).some((L) => Allowed.has(L.trim()));
});
for (const [Pkg, Info] of Bad) console.error(`licence not allowed: ${Pkg} ${Info.licenses}`);
process.exit(Bad.length > 0 ? 1 : 0);
```

```markdown
| Asset | Source | Licence | Licensed to | Proof |
|---|---|---|---|---|
| Font "Cairo" | Google Fonts | OFL-1.1 | — | licence file in /assets/fonts |
| Font "<commercial Arabic font>" | foundry site | Web + app, 2 domains | <Client> | invoice 2026-02-03 |
| Icons | Lucide | ISC | — | package licence |
| Hero photos (12) | stock site | Standard licence | <Client> | order 88412 |
```

`license-checker` reads the installed `node_modules`, so it runs after the frozen install. Its own `--onlyAllow` is a substring test (in 25.0.1 `(MIT AND GPL-3.0)` passes), so `scripts/licence-gate.ts` decides instead. A package the owner approved despite its licence goes into `licence-approvals.txt` as `name@version`, with the decision recorded in `Plan/`. `--files` copies each package's licence text, which MIT and BSD notices require. Other stacks: `pip-licenses` for Python, `go-licenses` for Go, `composer licenses` for PHP.

## Verify

- [ ] `[M]` CI fails when a test branch adds a `GPL-3.0` package and one licensed `(MIT AND GPL-3.0)`.
- [ ] `[M]` Every font, icon set and image in the repo appears in the asset table with a source and licence.
- [ ] `[M]` The contract names custom-code ownership and the list of pre-existing components.
- [ ] `[S]` The built web app and the mobile app ship `THIRD_PARTY_NOTICES`; the app shows a licences screen.
- [ ] `[A]` The release has an SBOM and the client's lawyer reviewed the inventory.

## Pitfalls

- **Trusting `--onlyAllow`** → AND-licences and non-SPDX strings slip through → parse the expression in the gate script.
- **Only checking direct dependencies** → an AGPL package three levels down → check the installed tree.
- **Forgetting fonts and images** → takedown letters after launch → asset table with proof.
- **Your personal licence on a client site** → licence breach when the client grows or you part ways → licences in the client's name.
- **No IP clause** → arguments over who owns your reusable code → pre-existing components listed in the contract.

## Related

`practices/dependency-management.md` · `security/dependency-supply-chain.md` · `practices/client-handover.md` · `practices/working-with-ai-agents.md` · `quality/performance/font-loading.md`
