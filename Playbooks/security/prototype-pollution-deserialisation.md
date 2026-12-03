# Prototype pollution and unsafe deserialisation

- **Situation:** deep-merging request JSON into settings or defaults, `lodash.merge` or a hand-written `DeepMerge`, user-chosen keys (custom fields, translations, feature settings, filter maps), query strings like `a[__proto__][x]=1`, YAML config from users, `node-serialize` or `eval`-based "restore", Python pickle or PHP `unserialize` in another service, a pentest or `npm audit` finding about prototype pollution.
- **Skip when:** every input is parsed by a schema into declared keys and nothing merges or deserialises it further. Over-posting of server-owned fields: `security/mass-assignment.md`; JSON stored in Postgres: `backend/data/jsonb-columns.md`.
- **Decision:** user data becomes objects only through `JSON.parse` followed by a schema with declared keys; keys a user chooses live in a `Map`, a `Object.create(null)` object or a `jsonb` column, never as properties of an ordinary object that code later reads flags from; there is no recursive merge of untrusted data, and no deserialiser that can build classes or run code (`node-serialize`, YAML with custom tags, pickle, `unserialize`, `BinaryFormatter`) ever sees untrusted bytes. Names and codes are defaults when the project has none; the forbidden keys and the no-code deserialisers stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any API that accepts JSON, query strings or files from users |
| Standard | Settings and custom fields with user-chosen keys, YAML or other formats, dependency audit in CI |
| Advanced | Plugin or template systems, multi-service setups with Python, PHP, Java or .NET consumers |

## Rules

### Minimum — always, never cut

- Request bodies are parsed by Zod object schemas that build a new object from the declared keys only: unknown keys are stripped (or `400 VALIDATION_FAILED` where the project uses `.strict()`), so `__proto__`, `constructor` and `prototype` never pass as fields.
- User-chosen keys (custom field ids, translation keys, setting names) go through a key schema: `^[A-Za-z][A-Za-z0-9_.-]{0,63}$` and not one of `__proto__`, `constructor`, `prototype`; at most 200 keys per object.
- No recursive merge of request data: no `lodash.merge`, `_.defaultsDeep`, `deepmerge`, `Object.assign(Target, Parsed)` or hand-written deep merge on parsed input. Updates are an explicit list of fields; nested settings are replaced per known key.
- Lookups by a user-supplied key use `Map#get` or `Object.hasOwn(Obj, Key)` before reading; never `Obj[Key]` on a plain object (`Obj["constructor"]` returns a function).
- Spread (`{ ...Parsed }`) defines own properties and is safe; `Object.assign` and property assignment with a `__proto__` key change the prototype of the target, so they never take parsed input.
- Never deserialise untrusted bytes with formats that can build types or run code: `node-serialize`, `eval`/`new Function`, `js-yaml` 3.x `load` (use the `yaml` package or `js-yaml` 4.x default schema), Python `pickle`/`yaml.load`, PHP `unserialize`, Java `ObjectInputStream`, .NET `BinaryFormatter`. JSON plus a schema is the wire format between our services.
- Signed data (cookies, cursors, job payloads) is still parsed with a schema after the signature check; a signature proves origin, not shape.

### Standard — adds

- Query strings are parsed flat (`URLSearchParams`, Hono's `c.req.query()`); a nested parser (`qs`) keeps `allowPrototypes: false` and a `depth` of 2 at most.
- Freeze the global prototypes in tests (`Object.freeze(Object.prototype)` in the test setup) so any pollution path throws in CI.
- `npm audit` / `bun audit` findings for prototype pollution in a package that touches request data are fixed before release (`security/dependency-supply-chain.md`).
- User JSON for display or storage only (form designer layouts) is stored in `jsonb` and read back through its schema, never merged into app config.

### Advanced — adds

- Template and rule engines run on parsed data with null-prototype objects and no access to `constructor` (`security/injection.md`).
- Services in other languages accept only JSON from us and from users; any legacy binary format is behind an HMAC-verified envelope and an allowlist of types.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Body `{ "Name": "x", "__proto__": { "IsAdmin": true } }` | The key is stripped by the schema (`400 VALIDATION_FAILED` in `.strict()` projects); nothing merged; `({}).IsAdmin` stays `undefined` |
| Settings patch `{ "Theme": { "constructor": { "prototype": { "IsAdmin": true } } } }` | `400 VALIDATION_FAILED`: the settings schemas are `.strict()` on purpose, so a typo in a setting is an error rather than a silent no-op |
| Custom field key `constructor` or `prototype` in a tenant's form definition | `400 VALIDATION_FAILED` with `Details` on the key; a `__proto__` key is skipped by Zod's `z.record` (checked on Zod 4.6) and never stored, so the result's prototype is untouched |
| `GET /search?filter[__proto__][polluted]=1` | Flat parse: the key is the literal string `filter[__proto__][polluted]`, which no route reads |
| A lookup `Labels[Key]` with `Key = "toString"` | `Map#get` returns `undefined`; the label shows the fallback |
| YAML upload with `!!js/function` | The `yaml` package does not construct functions; unknown tags error, `400 VALIDATION_FAILED` |
| Old rows: `jsonb` settings saved before key validation, containing `__proto__` | Read through the schema, which drops the key and logs it; a one-off migration removes it with `"Settings" - '__proto__'` |
| Cross-tenant: tenant A's form definition referencing tenant B's custom field id | Resolved through the tenant (`security/idor-object-access.md`); `404` |
| Data at 100×: a custom-field object with 50,000 keys | The 100 KB body limit (`413`) stops most; a smaller one is `400 VALIDATION_FAILED` by the 200-key count check, which runs before the per-key schemas |
| Twice / parallel: two settings patches to different keys at once | Each patch updates its own `jsonb` path in one statement (`jsonb_set`), so neither overwrites the other; no read-merge-write in JS |

## Example — Standard, Bun + Hono + Drizzle

```ts
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])
export const UserKey = z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/).refine((K) => !FORBIDDEN_KEYS.has(K))

export const CustomValues = z.custom<Record<string, unknown>>((V) => typeof V === "object" && V !== null && !Array.isArray(V) && Object.keys(V).length <= 200)
  .pipe(z.record(UserKey, z.string().max(2000)))

const ThemeSettings = z.strictObject({ Primary: z.string().regex(/^#[0-9a-f]{6}$/i), Dark: z.boolean() })
const SettingsPatch = z.strictObject({ Theme: ThemeSettings.optional(), Locale: z.enum(["ar", "en"]).optional() })

export async function PatchSettings(TenantId: string, Body: unknown) {
  const Patch = SettingsPatch.parse(Body)
  let Expr = sql`coalesce(${Tenants.Settings}, '{}'::jsonb)`
  for (const [Key, Value] of Object.entries(Patch)) {
    if (Value !== undefined) Expr = sql`jsonb_set(${Expr}, ${`{${Key}}`}::text[], ${JSON.stringify(Value)}::jsonb, true)`
  }
  await db.update(Tenants).set({ Settings: Expr }).where(eq(Tenants.Id, TenantId))
}

export function LabelFor(Labels: Map<string, string>, Key: string, Fallback: string) {
  return Labels.get(Key) ?? Fallback
}
```

`coalesce` matters: `jsonb_set` on a `NULL` column returns `NULL` and would wipe the settings. `Key` comes only from `SettingsPatch`'s declared fields, so the `jsonb` path is never user text; values are bound parameters. Each key is replaced whole, which is the intended semantics for these small settings groups. A Zod parse failure becomes `400 VALIDATION_FAILED` through the error handler (`backend/api/error-format.md`).

Other stacks: Python with Pydantic `extra="forbid"` and `yaml.safe_load`; PHP uses `json_decode` with arrays, never `unserialize` on input; Java Jackson with default typing off.

## Verify

- [ ] `[M]` `grep -rnE "lodash\.merge|defaultsDeep|deepmerge|node-serialize|unserialize|pickle\.loads|yaml\.load\(" src/` finds nothing on request data.
- [ ] `[M]` A body with `__proto__` is stripped, a settings patch with `constructor.prototype` returns 400, and `({}).IsAdmin` is still `undefined` afterwards.
- [ ] `[S]` The test suite runs with `Object.prototype` frozen.
- [ ] `[S]` Two parallel settings patches to different keys both persist.
- [ ] `[A]` A cross-service message with an unexpected type field is rejected by the consumer's schema.

## Pitfalls

- **`Object.assign(Settings, JSON.parse(Body))`** → `__proto__` key replaces the prototype; `Settings.IsAdmin` reads true → schema with declared keys and explicit fields.
- **`Config[Req.query.key]`** → `constructor` and `toString` resolve to functions → `Map` or `Object.hasOwn`.
- **`yaml.load` from js-yaml 3.x on uploads** → arbitrary constructors → the `yaml` package or js-yaml 4.

## Related

`security/mass-assignment.md` · `backend/data/jsonb-columns.md` · `backend/api/request-validation.md` · `security/dependency-supply-chain.md` · `security/injection.md`
