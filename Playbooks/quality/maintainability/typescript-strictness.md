# TypeScript strictness

- **Situation:** setting up `tsconfig` for a new project, `any` spreading through the code, `Cannot read properties of undefined` in production on code that "type-checked", turning on `strict` or `noUncheckedIndexedAccess` in an old codebase with hundreds of errors, `@ts-ignore` everywhere, `as` casts on request bodies, lint rules for types.
- **Skip when:** plain JavaScript projects with no plan to adopt TypeScript. Naming and structure: `quality/maintainability/naming-structure.md`. Runtime validation design: `backend/api/request-validation.md`.
- **Decision:** `strict` plus `noUncheckedIndexedAccess`, `noImplicitOverride` and `noFallthroughCasesInSwitch` in every project, `tsc --noEmit` in CI because Bun runs code without type-checking it, no `any` (`unknown` and narrowing instead), every value crossing a trust boundary parsed by a schema rather than cast with `as`, and type-aware lint rules (`typescript-eslint` `strictTypeChecked`); an old codebase reaches this through a ratchet (new and touched folders strict, the error count never grows), not a big-bang switch. Flags beyond these and the lint preset are defaults when the project already decided; types never replace runtime validation at the edge.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Every TypeScript project: `strict`, typecheck in CI, no new `any`, no `@ts-ignore` |
| Standard | Production code: `noUncheckedIndexedAccess` and the other flags, type-aware lint, exhaustive switches, schemas at boundaries |
| Advanced | Large or long-lived codebase: branded ids, `exactOptionalPropertyTypes` in new projects, ratchet for legacy folders, generated types checked in CI |

## Rules

### Minimum — always, never cut

- `"strict": true` written explicitly in `tsconfig.json` (TypeScript 6+ defaults to it, 5.x does not; explicit survives both).
- `tsc --noEmit` (or the project's typecheck script) runs in CI and blocks merge; `bun run` and `bun test` strip types without checking them.
- No `any` in new code: `unknown` plus narrowing, a generic, or a schema type. `catch (Err)` is `unknown`; narrow with `Err instanceof Error` before reading `.message`.
- No `@ts-ignore` or `@ts-nocheck`; `@ts-expect-error` only with a reason after it on the same line, so it fails once the error is gone.
- Request bodies, query strings, `JSON.parse`, provider responses, `jsonb` columns, environment variables and job payloads are parsed with a schema (Zod or the project's validator); `as TOrder` on outside data is forbidden. Types do not exist at runtime: they never replace validation (`backend/api/request-validation.md`).

### Standard — adds

- `noUncheckedIndexedAccess`: `const [Row] = await …select()` and `Items[0]` become `T | undefined`, forcing the `if (!Row) throw new AppError("ORDER_NOT_FOUND", 404)` the kit's examples already write.
- `noImplicitOverride`, `noFallthroughCasesInSwitch`, `verbatimModuleSyntax` (type-only imports stay type-only for Bun's transpiler).
- `typescript-eslint` `strictTypeChecked` with `projectService`: `no-explicit-any`, `no-unsafe-assignment` / `-member-access` / `-call` / `-return`, `no-floating-promises`, plus `switch-exhaustiveness-check` and `ban-ts-comment` allowing `ts-expect-error` with a description only.
- Status unions are exhaustive: a `switch` over `TOrderStatus` handles every member, so adding a status fails compilation where it is not handled.
- Money minor units are `bigint` end to end; `Number(Amount)` is a bug (`backend/data/money.md`).
- typescript-eslint 8.74 declares the peer range `typescript >=4.8.4 <6.1.0` (npm, checked December 2026) and does not run on the TypeScript 7 API: keep `typescript@6.0` as the package the linter resolves (TypeScript 7's release notes describe running both side by side) until its peer range includes 7; the CI typecheck may use 7. Re-check the peer range on each upgrade.

### Advanced — adds

- Branded ids (`TTenantId`, `TUserId`, `TOrderId`) for functions that take several ids, so swapping `TenantId` and `UserId` is a compile error.
- `exactOptionalPropertyTypes` and `noPropertyAccessFromIndexSignature` in new projects; in old ones only when the schema library's output types agree with it.
- Ratchet for a legacy codebase: a `tsconfig.strict.json` that includes the folders already migrated, run in CI alongside the main config; a folder joins it when touched; the main config's error count is recorded and may only go down.
- Generated types (Drizzle schema inference, OpenAPI clients) regenerate in CI and the diff must be empty.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `const [Order] = await db.select()…` finds no row and the code reads `Order.Total` | With `noUncheckedIndexedAccess` it does not compile until the missing case is handled with `404`; without it, production throws `TypeError` and answers `500` |
| `const Body: TOrderInput = await c.req.json()` | Hono's `json<T = any>()` infers `T` from the annotation, so this is an unchecked cast that passes `tsc` and even `no-unsafe-assignment` (checked on Hono 4.13, typescript-eslint 8.74); only the untyped `const Body = await c.req.json()` fails lint. The fix is `Schema.parse(await c.req.json())`, and review rejects any `c.req.json()` without it |
| Attacker sends `{"Quantity": "5"}` or `{"Quantity": 1e309}` to a handler typed `Quantity: number` | The type is gone at runtime; the schema at the edge rejects it with `400 VALIDATION_FAILED`, never a cast |
| Helper `GetOrder(UserId, TenantId)` called with the arguments swapped | Branded ids make it a compile error; without brands, the cross-tenant test (`404` for another tenant's id) is the safety net |
| A new status `PartiallyRefunded` is added to the union | Every exhaustive `switch` fails to compile until it handles it; nothing falls into a silent `default` |
| `@ts-expect-error` left after the underlying error was fixed | The directive itself becomes an error; it is removed |
| Turning on `noUncheckedIndexedAccess` gives 1,200 errors in a 400-file codebase | Ratchet: strict config for migrated folders, error count recorded; touched folders migrate; never a commit that casts 1,200 places with `!` |
| Data at 100×: monorepo of 3,000 files, typecheck takes 4 minutes | Project references with `tsc -b` (incremental), TypeScript 7's native compiler where the toolchain allows, CI cache of `.tsbuildinfo`; the check stays mandatory |
| Twice / parallel: two pull requests each pass, their merge breaks types | CI runs on the merge result (merge queue or a required check on `main`), and a broken `main` is fixed first |

## Example — Standard, tsconfig and lint

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "noImplicitOverride": true,
    "noFallthroughCasesInSwitch": true,
    "verbatimModuleSyntax": true,
    "skipLibCheck": true,
    "noEmit": true,
    "types": ["bun"]
  },
  "include": ["Src", "Scripts", "Tests"]
}
```

```js
import { defineConfig } from "eslint/config"
import tseslint from "typescript-eslint"

export default defineConfig(
  tseslint.configs.strictTypeChecked,
  { languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } } },
  {
    rules: {
      "@typescript-eslint/ban-ts-comment": ["error", { "ts-expect-error": "allow-with-description", "ts-ignore": true, "ts-nocheck": true }],
      "@typescript-eslint/switch-exhaustiveness-check": "error",
    },
  },
)
```

```ts
export type TTenantId = string & { readonly __Brand: "TenantId" }
export const TenantIdSchema = z.uuid().transform((V) => V as TTenantId)

export function StatusLabel(Status: TOrderStatus): string {
  switch (Status) {
    case "Pending": return "orders.status.pending"
    case "Paid": return "orders.status.paid"
    case "Cancelled": return "orders.status.cancelled"
  }
}
```

`types: ["bun"]` needs `@types/bun`. The brand is applied once, by the schema at the edge or the session loader, which is the only `as` allowed on ids. With every union member returning, the function needs no `default`; a new member makes the missing return a compile error. `z.uuid()` is Zod 4; Zod 3 writes `z.string().uuid()`.

Other stacks: Biome's `noExplicitAny` and `useExhaustiveSwitchCases` cover part of the lint set without type information; Deno uses the same compiler flags in `deno.json`.

## Verify

- [ ] `[M]` `tsconfig.json` contains `"strict": true`; CI fails on a deliberate type error.
- [ ] `[M]` `grep -rnE "@ts-ignore|@ts-nocheck|: any\b|as any\b" Src/` returns nothing new.
- [ ] `[M]` Every route handler parses its body and query with a schema (`grep -rn "c.req.json()" Src/` lines each end in a `.parse`).
- [ ] `[S]` Lint with `strictTypeChecked` passes in CI; a floating promise fails it.
- [ ] `[S]` Adding a member to a status union fails compilation in every switch over it.
- [ ] `[A]` The legacy error count recorded in CI is lower than or equal to last month's.

## Pitfalls

- **Relying on Bun to catch type errors** → it runs them happily → `tsc --noEmit` in CI.
- **`as` on request data** → the type says valid, the value is anything → schema parse.
- **`!` to silence `noUncheckedIndexedAccess`** → the same `undefined` crash, now hidden → handle the empty case.
- **Big-bang strict migration** → a week-long branch nobody can review → ratchet by folder.

## Related

`backend/api/request-validation.md` · `quality/maintainability/naming-structure.md` · `quality/maintainability/refactoring.md` · `backend/data/money.md` · `Stacks/Bun-Hono.md` · `quality/TRAPS.md`
