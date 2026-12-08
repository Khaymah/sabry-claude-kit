# Monorepo structure

- **Situation:** "one repo or several", backend, web, admin and mobile app in one repository, Bun workspaces, Turborepo or Nx, sharing types between the API and the frontend, CI that builds everything on every change.
- **Skip when:** a single deployable (one backend, or a backend that serves its own pages): one package, no workspaces. What goes into a shared package: `architecture/shared-packages.md`.
- **Decision:** one repository with Bun workspaces: `apps/*` for deployables (`api`, `web`, `admin`, `mobile`), `packages/*` for code that two or more apps import (`contracts`, `ui`, `config`); one root `bun.lock` installed with `--frozen-lockfile`, one TypeScript version, internal packages referenced as `workspace:*` and consumed as TypeScript source. Apps never import each other, and a client bundle never imports a server-only package. A build orchestrator (Turborepo, Nx) is added only when CI time is measured above ~10 minutes. The project's existing layout and tools win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | API plus one frontend: two apps, one `contracts` package, one lockfile |
| Standard | Three or more apps: boundary lint, per-app CI path filters, shared versions through `catalog:` |
| Advanced | Many apps and teams: Turborepo or Nx with a cache, `CODEOWNERS`, independent release trains |

## Rules

### Minimum — always, never cut

- One lockfile at the root, committed; CI runs `bun install --frozen-lockfile` (`practices/dependency-management.md`).
- Apps import only from `packages/*`, never from another app; packages never import from apps.
- A package used by a browser or mobile bundle contains no database client, settings reader, secret or Bun-only API; server-only code lives in its own package that client apps cannot import.
- Each app has its own environment and secrets; no root `.env` shared into a frontend build, and no secret behind a public prefix (`VITE_`, `NEXT_PUBLIC_`, `EXPO_PUBLIC_`).
- Workspace folder names are lowercase like npm package names (`apps/api`, `packages/contracts`), an exception to the kit's PascalCase folders for these two levels only; PascalCase applies inside each package's `Src/`. Checked with Bun 1.4.4: `bun run --filter` matched nothing with `Apps/*`, and failed with `FileNotFound` for `apps/Api` (it looks up the path lowercased).

### Standard — adds

- Internal packages expose one entry (`"exports": { ".": "./Src/index.ts" }`) and are consumed as source, with no build step, while every consumer is Bun or a bundler that compiles TypeScript.
- Shared third-party versions (React, Zod, TypeScript) come from the root `catalog` (`"zod": "catalog:"`), so two apps cannot drift onto different majors silently.
- `dependency-cruiser` (or `eslint-plugin-boundaries`) enforces app → package direction and server-only packages.
- CI runs each app's job on changes to its folder or to any package it depends on; a change in `packages/contracts` typechecks and tests every consumer.
- The mobile app follows the contract's compatibility rules (`architecture/contract-first.md`): living in the same repo does not make it deploy with the API.

### Advanced — adds

- Turborepo or Nx task graph with a remote cache when CI is measured slow; tasks declare their inputs so the cache key is correct.
- `CODEOWNERS` per app and package.
- Each app deploys on its own; a release records the commit of every app it ships.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Web build accidentally imports `packages/db` | Boundary lint fails the PR; a CI step greps the built bundle for `DATABASE_URL` and `postgres` and fails if found |
| Change to `packages/contracts` breaks the admin app | The admin job runs because a dependency changed; the PR is red until admin is fixed in the same PR |
| Two apps need different majors of one library during an upgrade | Allowed in that app's `package.json` with a `shortcut:` note in the plan and a removal date; the catalog keeps the default |
| A contractor may see only the web app | GitHub permissions are per repository: the contractor works in a separate repo that consumes a published `contracts` package |
| Attacker: a secret placed behind `NEXT_PUBLIC_` or `VITE_` | CI secret scan of the built assets fails the build; the key is rotated (`security/secrets.md`) |
| Two PRs both change `bun.lock` | Conflict resolved by rebasing and running `bun install`, never by hand-merging the lockfile |
| Data at 100×: 15 apps, 40 packages, 40-minute CI | Path filters, dependency install cache, then Turborepo with a remote cache; target under 10 minutes for a typical PR |
| Twice / parallel: two teams change the same package in parallel | `CODEOWNERS` requires the package owner's review; both PRs run every dependent app's checks |
| `bun run --filter '*'` says "No workspace packages matched" or `FileNotFound` | A workspace folder has capitals (`Apps/`, `apps/Api`): rename every workspace folder to lowercase; root scripts list apps explicitly until then |

## Example — Standard, Bun workspaces

```txt
apps/
  api/        package.json  Src/Modules/...
  web/        package.json  Src/...
  admin/      package.json  Src/...
packages/
  contracts/  package.json  Src/index.ts  Src/Orders.ts
  ui/         package.json  Src/index.ts
  config/     tsconfig.base.json  eslint.config.js
package.json
bun.lock
```

```json
{
  "name": "acme",
  "private": true,
  "workspaces": {
    "packages": ["apps/*", "packages/*"],
    "catalog": { "zod": "3.24.1", "typescript": "5.7.3" }
  },
  "scripts": {
    "typecheck": "bun run --filter '*' typecheck",
    "test": "bun run --filter '*' test"
  }
}
```

```json
{
  "name": "@acme/contracts",
  "private": true,
  "type": "module",
  "exports": { ".": "./Src/index.ts" },
  "sideEffects": false,
  "dependencies": { "zod": "catalog:" },
  "scripts": { "typecheck": "tsc --noEmit", "test": "bun test" }
}
```

```json
{
  "name": "@acme/api",
  "private": true,
  "dependencies": { "@acme/contracts": "workspace:*", "zod": "catalog:", "hono": "4.6.14" },
  "scripts": { "typecheck": "tsc --noEmit", "test": "bun test", "start": "bun Src/Server.ts" }
}
```

The version numbers are placeholders; pin the versions the project installs. In a check with Bun 1.4.4 this layout installed with isolated per-package links (an app importing `zod` without declaring it failed with "Cannot find package"), `catalog:` resolved from `workspaces.catalog`, and `bun run --filter '*'` at the root ran every workspace.

Other stacks: pnpm workspaces with `catalog:` work the same; a .NET solution with projects or a Go workspace follows the same app/package direction.

## Verify

- [ ] `[M]` `bun install --frozen-lockfile` succeeds in CI with no lockfile change.
- [ ] `[M]` `grep -rn "from \"@acme/api\|from \"../../apps" apps packages` finds nothing.
- [ ] `[M]` The built web bundle contains no `DATABASE_URL`, `postgres` or secret pattern.
- [ ] `[S]` `bun run --filter '*' typecheck` runs every workspace (none silently skipped).
- [ ] `[S]` Editing a file in `packages/contracts` triggers the CI jobs of every consuming app.
- [ ] `[A]` A second CI run with no changes hits the task cache for every task.

## Pitfalls

- **Apps importing each other's files** → hidden coupling and broken deploys → move the shared part to a package.
- **Server code in a shared package** → database code and keys in the browser bundle → server-only packages and a bundle check.
- **Building every package before every test** → slow CI for no gain → source-consumed packages, then a cached orchestrator.
- **Turborepo on day one** → config to maintain for a 2-minute CI → add it when CI is measured slow.

## Related

`architecture/shared-packages.md` · `architecture/contract-first.md` · `practices/dependency-management.md` · `devops/ci-cd.md` · `security/dependency-supply-chain.md` · `quality/maintainability/module-boundaries.md`
