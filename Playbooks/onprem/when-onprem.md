# When to accept on-prem

- **Situation:** "the client wants it on their own server", "our data cannot leave the building", a bank, ministry or hospital tender with a hosting clause, "no internet on that network", "can you give us the source and the installer", a client asking for a discount to host it themselves.
- **Skip when:** the client only wants their data in a given country (`architecture/data-residency-multi-region.md`) or their own cloud account (`devops/client-cloud-aws-basics.md`); the project is already on-prem and the question is how to install (`onprem/release-bundle-installer.md`).
- **Decision:** SaaS is the default and the price list starts there. On-prem is sold only as a separately priced edition built from the same codebase (`onprem/single-codebase-deploy-modes.md`), and only when the client's data class, law or network makes SaaS impossible. Where the client needs their data at home but we need to keep operating the product, we offer hybrid: opt-in by contract and the `Hybrid.Enabled` setting, data plane on their server, an optional control plane in our cloud (release check, opt-in diagnostics). The default install makes no outbound call, and licence, upgrades and support all work fully offline. Prices, thresholds and numbers below are defaults when the project has none.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A first on-prem client, one install, no promise of more: answer with a quote and the checklist below |
| Standard | Two or more on-prem clients or a repeatable offer: a priced edition, supported-environments matrix, fixed support terms |
| Advanced | A bank, government or air-gapped client, or five or more installs: air-gapped bundle, fleet tracking, SLA tiers |

## Rules

### Minimum — always, never cut

- Accept on-prem only for one of: regulated data that may not leave the client (banking, health, government), a contract or tender clause, a network with no internet. "We prefer our own server" alone is a SaaS sale.
- Never ship source code or a per-client fork to make a deal work. The client receives the signed release (`onprem/release-bundle-installer.md`) and a licence, nothing else.
- Quote the on-prem edition at no less than 3 times the annual SaaS price for the same users, plus a one-time installation fee of at least 5 working days. Below that floor the deal loses money (see Edge cases).
- The contract states the supported environments (`onprem/supported-environments.md`), the update obligation (client installs a release within 90 days of availability), and that patches go to the last two minor lines only (no LTS), so support ends for older versions.
- Expiry or non-payment never deletes the client's data or blocks backup and export (`onprem/license-enforcement.md`).

### Standard — adds

- The licence `Edition` is `Standard` or `Enterprise`; `DeployMode` (`Saas|OnPrem`) is a separate boot value and is not in the licence. Features differ only by licence fields (`Edition`, `Modules[]`, `Seats`) and `DeployMode`, never by code branches per client.
- Each install costs a yearly support reserve in the price: count 4 days per install per year (updates, one incident, one question stream) and refuse a price that does not cover it.
- Offer hybrid only when the client allows an outbound HTTPS call and signs the contract clause; then `Hybrid.Enabled` turns on the release check and opt-in diagnostics, and their data never reaches our cloud. There is no standing vendor access: support access stays time-boxed and granted by the client (`onprem/remote-support-access.md`), and licence renewal, upgrades and support still work offline.
- Maximum 2 supported minor lines at a time (the last two, no LTS); a client on an older one pays a migration fee before any support.
- An install checklist is signed at the start: server specs, OS, firewall rules, a named client admin, backup target, the person who may approve upgrades.

### Advanced — adds

- Air-gapped clients get quarterly bundles only and a longer update window (180 days), priced higher (`onprem/air-gapped-offline.md`).
- Track every install's version and licence in a private fleet table (`onprem/fleet-version-tracking.md`) and refuse new on-prem deals when the solo-support load exceeds 10 live installs without a second engineer.
- Offer an escrow-style continuity clause instead of source delivery: a sealed signed release plus the right to run it if we stop trading.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Client demands source code to host it | Refuse; offer the signed release, a licence and the continuity clause. Source delivery is a different, much larger contract |
| Client asks "just give us the Docker image" | Allowed only if they run a container platform (`devops/docker-when-client-asks.md`, `onprem/client-container-platforms.md`); same signed release inside |
| Small client wants on-prem for the same price as SaaS | Decline; the support reserve alone exceeds the margin. Offer SaaS with a data-residency clause |
| Client has no internet at all | Air-gapped bundle only; no online check, no remote support (`onprem/air-gapped-offline.md`) |
| Client wants custom fields and one custom report | Settings and our own modules, not a fork (`onprem/client-customizations.md`) |
| Data at 100× (client grows from 50 to 5,000 users) | Edition tier re-priced by user band; the matrix row for 5,000 users requires a larger server and is a re-sizing project, not a free upgrade |
| Twice / in parallel: two on-prem clients ask for conflicting features in the same month | One backlog, one release; each feature ships behind a licence module to both, or neither. Never two branches |

## Example — Standard, edition price table

| Edition | `DeployMode` | Min seats | Support days / year | Price multiplier on the annual SaaS price |
|---|---|---|---|---|
| Standard | `OnPrem` | 25 | 4 | 3x |
| Enterprise | `OnPrem` | 100 | 10 | 4x |

Below the minimum seats the deal is declined or repriced. The multiplier is a floor: apply it to the same-users SaaS price, then add the 5-day setup fee. `Saas` is not an edition; it is the default `DeployMode` and its own price list.

A decision record per deal (why SaaS was impossible) goes in `Plan/ADR/` through the `architecture-decision` skill.

## Verify

- [ ] `[M]` The quote names the reason SaaS is impossible, the supported environments and the update obligation.
- [ ] `[M]` The contract has no source delivery and no per-client branch.
- [ ] `[S]` The yearly price covers 4 support days per install at the owner's day rate.
- [ ] `[S]` `grep -rn "OnPrem" Src/` shows `DeployMode` read in one place only, and the licence payload has no `DeployMode` field.
- [ ] `[A]` The fleet table lists every install; the live count is at or below 10 for one engineer.

## Pitfalls

- **Pricing on-prem like SaaS** → every install is a permanent support burden → multiplier floor plus setup fee.
- **Saying yes to "just this one client" with a branch** → version drift, no upgrades → licence modules and settings.
- **Letting clients stay on old releases forever** → unpatched, unsupportable fleet → 2-release support window, 90-day update clause.
- **Treating hybrid as free** → an always-on control plane you must keep running → price it as a service line.
- **Making hybrid the default or a licence dependency** → breaks the no-phone-home promise and offline renewal → opt-in by contract and `Hybrid.Enabled`.

## Related

`onprem/single-codebase-deploy-modes.md` · `onprem/supported-environments.md` · `onprem/pricing-contracts-sla.md` · `onprem/air-gapped-offline.md` · `onprem/fleet-version-tracking.md` · `onprem/license-file-activation.md` · `architecture/build-vs-buy.md` · `practices/maintenance-contracts-sla.md`
