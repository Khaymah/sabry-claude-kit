# Air-gapped and offline installs

- **Situation:** "the client's servers have no internet", a bank, ministry or factory network, installs and updates by USB, "the page hangs because it loads a Google font", maps not loading, emails not sending, certificates and clocks drifting, "how do we know the USB file is genuine?".
- **Skip when:** the client allows outbound HTTPS to a short list of hosts and wants online update checks (`onprem/update-delivery-signing.md` covers that opt-in path).
- **Decision:** the bundle is the whole product: everything the app needs at install and at run time is inside it or inside the client's network, so the baseline is "works with zero outbound connections"; features that need the internet degrade visibly or go through a client-owned relay; bundles travel by USB with the sha256 and Ed25519 signature checked on the target; OS packages are a separate list the client's admin installs from their own mirror. Absolute: no runtime fetch from a third-party host, and signature verification offline.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Client may block internet: no CDN assets, no npm at install, OS package list, checksum check |
| Standard | Air-gapped client: signature check on the USB bundle, local fonts and maps, internal NTP, degraded features, a CI check that fails on external URLs |
| Advanced | Classified or regulated network: a staging machine that scans media, two-person bundle import, license and update through printed or QR transfer, no USB on production |

## Rules

### Minimum — always, never cut

- Fonts, icons, scripts, styles and images are files in `assets/`; the CSP is `default-src 'self'` and breaks on any external origin (`security/headers-cors-csrf.md`). No `<link>` or `<script>` to a CDN, no Google Fonts, no analytics snippet.
- Install and run need no `npm`, `bun install`, `apt` or `curl`. Anything the app downloads at run time (models, fonts, geo data, certificates, timezone data) is in the bundle.
- `os-requirements.txt` ships beside the bundle (not inside it): the exact package names and minimum versions (`postgresql-16`, `nginx`, `chrony`, `openssl`), so the client's admin gets them from their own mirror before install day.
- The bundle ships a `SHA256SUMS` line for the tarball, sent through a second channel (email or printed in the handover), so a corrupted copy is caught.
- Map tiles, geocoding, address lookup, currency rates and other third-party APIs are optional features, off by default on air-gapped instances, and the UI says "unavailable offline", never a spinner.
- The app never fails to start or log in because an outbound call failed; every outbound call has a 5 s timeout and a visible degraded state.

### Standard — adds

- A `Reachability` setting (`Online`, `Relay`, `Offline`) in `SystemSettings` gates every outbound feature; `Offline` turns off update checks, telemetry, license phone-home and AI calls, and the Settings page shows the effect of each (`architecture/configuration-strategy.md`).
- The USB flow: copy tarball, `.sha256` and `manifest.json.sig` to the media; on the target `<product>ctl verify <file>` checks sha256 and the Ed25519 signature with the embedded public key, before extraction (`onprem/release-bundle-installer.md`).
- Time: the client's NTP server (their domain controller or `chrony` pointing at their internal source) is set at install; `<product>ctl doctor` fails when the clock offset is over 5 seconds or the clock is before the bundle's build time, because license expiry, TLS and tokens depend on it (`onprem/license-file-activation.md`).
- Email and SMS go through the client's internal SMTP relay or SMS gateway, configured in `SystemSettings`; with none configured, notifications stay in-app and the password reset flow uses an admin-generated link.
- AI features call only a client-provided endpoint (their gateway or a local model server) set in settings; unset means the feature is hidden, not broken (`ai/vendor-data-privacy.md`).
- Outbound HTTP goes through one client with optional proxy settings (`HttpsProxy`, `NoProxy`, a client CA file), so the client's inspecting proxy works without code changes.
- CI fails the build when `assets/` or the compiled output contains `https://` hosts other than an allowlist (our own docs links are shown as text, not fetched).
- Maps: bundled vector tiles for the client's country region, or the client's own tile server URL; fonts for Arabic and Latin bundled (`WOFF2`).
- Licenses and release notes travel the same way: signed files, verified offline.

### Advanced — adds

- Bundles are imported on a staging machine that scans the media, and the verified bundle is then moved to production by an approved path; the import is logged in `tamper-evident-audit` (`security/tamper-evident-audit.md`).
- When USB is forbidden: the manifest and signature are text, so they can be compared by hand against the printed hash; bundle sizes are kept small enough for the client's approved transfer system.

## Edge cases

| Case | Expected behaviour |
|---|---|
| A page references `fonts.googleapis.com` after a design change | CI fails on the external host; the browser would also block it under the CSP |
| USB file copied with a bit flipped | `sha256sum -c` fails before extraction; the admin re-copies |
| Genuine hash but a modified bundle (attacker swapped both) | The Ed25519 signature fails: the attacker has no private key |
| Server clock one year ahead | `doctor` fails the clock check; license logic never treats a jump as expiry without the grace rules |
| Password reset needs email, no SMTP | The admin creates a one-time reset link in the console; the instance stays usable |
| Client's proxy replaces TLS certificates | Their CA file in settings is trusted for outbound calls only; nothing else changes |
| Data at 100×: a 2 GB bundle with maps and models | Fonts and maps are static files served by Nginx; the signature covers the manifest, which hashes the big files streamed, not loaded in memory |
| Twice / parallel: the same bundle imported by two admins | `verify` is read-only; install takes the lock (`INSTALL_IN_PROGRESS`) |
| Client later allows internet | The admin sets `Reachability` to `Relay` or `Online`; nothing is reinstalled |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { z } from "zod"

export const ReachabilitySchema = z.enum(["Online", "Relay", "Offline"])

export const OutboundFetch = async (Url: string, Init: RequestInit = {}) => {
  const Mode = await GetSetting("Reachability", ReachabilitySchema)
  if (Mode === "Offline") throw new AppError(503, "OFFLINE_MODE", "Outbound calls are disabled on this instance")
  const Proxy = Mode === "Relay" ? await GetSetting("HttpsProxy", z.string().url().optional()) : undefined
  return fetch(Url, { ...Init, proxy: Proxy, signal: AbortSignal.timeout(5000) })
}
```

```bash
grep -rEho 'https?://[a-zA-Z0-9.-]+' dist/assets | sort -u | grep -vxFf scripts/allowed-hosts.txt && exit 1 || exit 0
```

Other stacks: none; the rules are about assets, settings and the verify step.

## Verify

- [ ] `[M]` block all outbound traffic with `iptables` on a test VM: install, login and every page load; no request to another origin in the browser network tab.
- [ ] `[M]` truncate the tarball by one byte: the checksum step names the failure.
- [ ] `[S]` change one byte inside the manifest: `<product>ctl verify` fails with `SIGNATURE_INVALID`.
- [ ] `[S]` set `Reachability` to `Offline`: no outbound connection is attempted (`ss -tnp`), and the AI and map features show the unavailable state.
- [ ] `[S]` set the clock two minutes wrong: `doctor` reports the offset.
- [ ] `[A]` import on the staging machine and confirm the audit entry for the bundle hash.

## Pitfalls

- **A CDN link left in one layout** → the page waits for a timeout on every load → the CI host check and the strict CSP.
- **Install guide says "apt install postgresql"** → the client has no mirror access that day → `os-requirements.txt` sent a week before.
- **Checksum and bundle sent in the same email** → an attacker who swaps one swaps both → send the hash through a second channel and rely on the signature.
- **A feature's call without a timeout** → login hangs when the network is cut → 5 s timeout and a degraded state everywhere.
- **Assuming the clock is right** → license and certificates misbehave silently → internal NTP at install and the `doctor` check.

## Related

`onprem/release-bundle-installer.md` · `onprem/update-delivery-signing.md` · `onprem/license-file-activation.md` · `onprem/supported-environments.md` · `onprem/diagnostics-support-bundle.md` · `devops/os-patching.md` · `security/dependency-supply-chain.md`
