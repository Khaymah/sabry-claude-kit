# Client customizations

- **Situation:** "this client wants it to work differently", "add a field only for them", "they want their own approval flow", "just patch it for this client".
- **Skip when:** one client owns the product and the code (change it directly); the request is a general feature every client will get (build it in core or a normal module).
- **Decision:** climb a fixed ladder and stop at the first rung that works: settings, then custom fields, then rule rows choosing one of our registered strategies, then a client-specific module `mod_client_<code>` in a separate package built into that client's release only. Never patch core, never keep a client branch. A customization must survive upgrades through contract tests against `CoreApi`, and is sold as change requests. Codes and prices are defaults when the project has none.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Clients differ only by settings and custom fields |
| Standard | At least one client needs behaviour that settings, fields and rules cannot express |
| Advanced | Several clients have their own modules; automated per-client builds and test gates |

## Rules

### Minimum — always, never cut

- Walk the ladder in order and write down why each lower rung failed before going up: 1 `SystemSettings` key, 2 custom field (`backend/data/jsonb-columns.md`), 3 rule row picking a registered strategy (`architecture/design-patterns.md`), 4 client module.
- No `if (Customer === "acme")` and no client branch of the core repository; a request that needs one becomes a setting, a rule or a module.
- Core and standard modules contain no client code, names or constants.
- Anything built for one client that a second client asks for is promoted to a setting or a standard module, and removed from the client package.

### Standard — adds

- A client module is named `client_<code>`, where `<code>` is lowercase letters, digits and underscores only (never a hyphen) so the whole name matches `^[a-z][a-z0-9_]{1,40}$` and the schema `mod_client_<code>` is valid. It lives in its own package `clients/<code>/` (own `package.json`, own `mod_client_<code>` schema, own migrations), declares `Requires` and `DependsOn` like any module (`onprem/module-compatibility.md`), and is included only by that client's build: `bun run build --client=<code>` writes `src/clients.generated.ts` (the only file in `src/` that names the client; the Registry imports `ClientManifests` from it, an empty array when no client is built) and lists the module in the release `manifest.json` for that client; other releases never contain it. The per-client bundle is versioned with build metadata (`4.2.1+acme.1`) and signed and verified like any bundle.
- It uses only `CoreApi` and exported module services and events; no core internals, no core tables.
- Each client package has contract tests against `CoreApi` and the services it uses, run in CI on every core change; a failing client contract blocks the core release until fixed or the client is moved to a newer range.
- The license lists the module (`Modules: ["inventory", "client_acme"]`) so it is gated like the others (`onprem/license-file-activation.md`).
- The client module has its own semver and a `CHANGELOG`; the release notes for that client list it.
- Pricing: every customization is a signed change request with a fixed scope, a one-time build price, and a yearly maintenance line (about 15-20% of the build price) covering compatibility work on each core upgrade (`onprem/pricing-contracts-sla.md`).

### Advanced — adds

- CI builds one release per active client code and runs that client's contract suite and smoke test on each core merge.
- A client module needs an owner and a retirement date reviewed yearly; unused ones are removed.

## Edge cases

| Case | Expected behaviour |
|---|---|
| "Add a tax card number to customers, only for us" | Custom field definition; no code, no migration |
| "Approve invoices over 50,000 by two people" | Rule row picking the `ApprovalChain` strategy with `{ MinAmountMinor, Approvers }`; no client module |
| "Export to our ERP in our format" | Client module `mod_client_acme` consuming `Invoices.Issued` events and writing the file |
| Core renames a `CoreApi` function the client module uses | Contract test fails in CI; core keeps the deprecated function until the next major |
| Second client wants the same ERP export | Promote to a standard `erp_export` module with settings; delete the client copy |
| Client asks for a hotfix directly in the install | Refused; fix in the repo, ship through the release (`practices/hotfix-process.md`) |
| Data at 100×: client module has 5 M rows of its own data | Own schema and indexes; core queries never wait on it because there are no joins into `mod_client_<code>` |
| Twice / parallel: the same change request is built for two clients in two copies | One implementation, promoted to a standard module with per-client settings; copies diverge otherwise |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const AcmeManifest: TModuleManifest = {
  Name: "client_acme",
  Version: "1.4.0",
  Requires: ">=3.2 <4",
  DependsOn: { sales: ">=2.0 <3" },
  Permissions: ["client_acme.export.run"],
  AlwaysAllowed: [],
  Jobs: [],
  ReferencedBy: [],
  Menu: [{ Label: "ERP export", Path: "/admin/client_acme/export", Permission: "client_acme.export.run" }],
  SettingsSchema: z.object({ ErpDirectory: z.string().min(1), Format: z.enum(["csv", "xml"]) }),
  Routes: () => AcmeRoutes,
}
```

```ts
import { CoreApi } from "@product/core-api"
import { describe, expect, test } from "bun:test"

describe("CoreApi contract used by client_acme", () => {
  test("Users.GetByIds returns Id and Name", async () => {
    const Users = await CoreApi.Users.GetByIds(["00000000-0000-0000-0000-000000000001"])
    const U = Users[0] ?? {}
    expect(Object.keys(U).sort()).toEqual(["Id", "Name"])
  })
})
```

```bash
#!/usr/bin/env bash
set -euo pipefail
CLIENT="${1:?client code}"
bun run build --client="$CLIENT"
bun test clients/"$CLIENT"
```

Other stacks: Laravel packages per client in a private Composer repo; the same ladder and contract tests.

## Verify

- [ ] `[M]` `grep -rn "acme" src/ --exclude=clients.generated.ts` finds nothing (the generated file is the only exception).
- [ ] `[M]` The change request records which lower rungs were tried.
- [ ] `[S]` The release for client B has no `client_acme` in its `manifest.json`.
- [ ] `[S]` The client bundle version is `<core>+<code>.<n>` and its `manifest.json` signature verifies.
- [ ] `[S]` Removing a `CoreApi` function makes the client contract test fail in CI.
- [ ] `[A]` A core merge builds and tests one release per active client.

## Pitfalls

- **A client branch "just for now"** → merges rot and security fixes skip it → one codebase, client module.
- **Hand-editing `clients.generated.ts`** → a client import lands in another client's build → it is written only by `build --client=<code>`.
- **Client module reads core tables** → core migration breaks it silently → `CoreApi` only.
- **Free customizations** → unpaid maintenance on every upgrade → change request plus a yearly maintenance line.
- **Climbing the ladder first** → code for what a setting solves → check each rung in order.
- **Never promoting** → ten copies of the same export → promote at the second client.

## Related

`architecture/extension-points-plugins.md` · `onprem/module-system.md` · `onprem/module-compatibility.md` · `onprem/license-file-activation.md` · `onprem/pricing-contracts-sla.md` · `practices/hotfix-process.md` · `practices/maintenance-contracts-sla.md`
