# Ports and adapters (Clean / Hexagonal)

- **Situation:** "use Clean Architecture", "hexagonal", "onion", "DDD layers", "the domain must not depend on the framework", use-case classes per endpoint, entity classes mapped from ORM rows, repository interfaces, "how do I fake the SMS provider in tests".
- **Skip when:** the project already has its own structure (Clean, NestJS modules, use cases); keep it and apply only the Minimum rules to new code. Provider adapter details: `architecture/design-patterns.md`; when an interface pays: `quality/maintainability/solid-pragmatic.md`.
- **Decision:** ports exist only at edges that vary or must be faked: each external system (payments, SMS, email, storage, LLM, clock, randomness) is a port declared by the core in its own words, with one adapter per provider and an in-memory fake. The database stays a direct Drizzle dependency of each module's service (no repository interface, no entity-to-row mappers), and every inbound adapter (HTTP route, job handler, webhook, CLI) only parses input and calls the same service function. A full Clean Architecture stack is built only when the owner asks for it after the costs are stated; the owner's structure and the project's existing one win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Ports for external providers only; services use Drizzle directly |
| Standard | Fakes and a shared contract suite per port, clock as a parameter, all inbound adapters call services |
| Advanced | Adapters chosen per tenant, a strictly pure domain core for heavy rule sets |

## Rules

### Minimum — always, never cut

- The core declares the port in its own terms (`ISmsSender.Send({ PhoneE164, Text, IdempotencyKey })`); only the adapter imports the provider SDK or calls its URL.
- The adapter converts units, statuses and errors to ours (`PROVIDER_DECLINED`, `PROVIDER_UNAVAILABLE`); the provider's raw body, keys and card or phone data never reach our errors or logs.
- No port over the database: services query through Drizzle, and tests run against real Postgres (`Stacks/Database.md` §9).
- Business logic lives in the service, never in a route, job handler or webhook handler, so an import job and the API apply the same rules, tenant filter included.
- Every port call that changes something outside carries an idempotency key, because the caller can be retried after the call succeeded.
- Composition happens in one place (a registry `Map` read from `SystemSettings`), no DI container in Bun/Hono.

### Standard — adds

- Each port has an in-memory fake that records calls; one contract test suite runs against the fake and every real adapter's sandbox.
- Time and randomness are parameters with defaults (`Now = () => new Date()`), so tests need no global mocks.
- Rule-heavy logic (pricing, eligibility, payroll formulas) is a pure function of loaded data; the service loads, calls it, then writes.
- Inbound adapters take the tenant from their own trusted source: the session for HTTP, the job payload written by our code for jobs, the verified connection for webhooks.

### Advanced — adds

- Adapters chosen per tenant (a tenant's own SMS provider) with that tenant's encrypted credentials; resolved once per request or job.
- Tenant-supplied endpoints for an adapter go through `SafeFetch` on save and on every call (`security/ssrf.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Owner asks for "full Clean Architecture" on a 10-table MVP | State the cost (entity, mapper, use case and repository files per feature, mapping bugs); propose ports at external edges; follow the owner's recorded choice |
| Entity classes with behaviour mapped from Drizzle rows | Plain row and DTO types plus pure functions; a mapper only where the API shape really differs (response schema) |
| Replacing the SMS provider | One new adapter and one registry entry; services and tests unchanged |
| Order flow test | Real Postgres plus the fake payment port; no mocked repositories |
| The same "create order" from the API and from a CSV import job | Both call `OrdersService.Create(TenantId, Input)`; the job takes `TenantId` from its payload |
| Provider error body echoes the phone number or API key | The adapter maps it to `PROVIDER_DECLINED` with the provider's code only; the body is not logged |
| Attacker: tenant sets its SMS provider URL to `http://169.254.169.254/` | Rejected at save and again at call time by `SafeFetch` (`security/ssrf.md`) |
| Data at 100×: 300 SMS/s through the port | Adapter reuses one keep-alive client with a timeout; the queue's concurrency setting caps the rate; no port call inside a DB transaction |
| Twice / parallel: job retried after the provider accepted the message but before the job completed | The same `MessageId`, created once when the job was enqueued, is sent as the idempotency key; an outbox redelivery that created a second queue job carries it too, so the provider or our `SentAt` guard drops the second send |

## Example — Standard, Bun + Hono + Drizzle

```ts
export interface ISmsSender {
  Send(Input: { PhoneE164: string; Text: string; IdempotencyKey: string }): Promise<{ ProviderRef: string }>
}

export function FakeSmsSender() {
  const Sent: { PhoneE164: string; Text: string; IdempotencyKey: string }[] = []
  const Sender: ISmsSender = {
    async Send(Input) {
      const Earlier = Sent.findIndex((S) => S.IdempotencyKey === Input.IdempotencyKey)
      if (Earlier === -1) Sent.push(Input)
      return { ProviderRef: `fake-${Earlier === -1 ? Sent.length - 1 : Earlier}` }
    },
  }
  return { Sender, Sent }
}

export const SmsSenders = new Map<string, ISmsSender>([["Twilio", TwilioSmsAdapter], ["Local", LocalSmsAdapter]])

export function ActiveSmsSender(): ISmsSender {
  const Sender = SmsSenders.get(GetSetting("Sms.ActiveProvider"))
  if (!Sender) throw new AppError("SMS_PROVIDER_UNKNOWN", 500)
  return Sender
}

export async function SendWelcomeSms(TenantId: string, UserId: string, MessageId: string, Sms: ISmsSender = ActiveSmsSender()) {
  const User = await UsersService.GetContact(TenantId, UserId)
  if (!User?.PhoneE164) return
  await Sms.Send({ PhoneE164: User.PhoneE164, Text: WelcomeText(User.Locale), IdempotencyKey: MessageId })
}
```

```ts
Users.post("/", zValidator("json", CreateUserInput), async (C) => {
  const TenantId = C.get("TenantId")
  const User = await db.transaction(async (Tx) => {
    const Created = await UsersService.Create(Tx, TenantId, C.req.valid("json"))
    await Enqueue(Tx, TenantId, "Users.SendWelcomeSms", { UserId: Created.Id, MessageId: crypto.randomUUID() })
    return Created
  })
  return C.json({ Success: true, Data: User, Message: "users.created" }, 201)
})

await Boss.work("Users.SendWelcomeSms", async ([Job]) => SendWelcomeSms(Job.data.TenantId, Job.data.UserId, Job.data.MessageId))
```

The route and the job are thin inbound adapters (the route's permission check is middleware); `SendWelcomeSms` is the core and takes the port as a parameter, so a test passes `FakeSmsSender().Sender` and asserts on `Sent`. `GetContact` filters by `TenantId`, so a job for another tenant's user sends nothing. `MessageId` is fixed when the work is enqueued, not the queue's job id, because an outbox redelivery can create a second job for the same message. The handler receives a batch array in pg-boss v10+.

Other stacks: NestJS and .NET register adapters under the port token in their container; Laravel binds the port in a service provider. Keep the database direct there too.

## Verify

- [ ] `[M]` `grep -rln "twilio\|paymob\|@aws-sdk" Src/` lists adapter files only.
- [ ] `[M]` No `interface I…Repository` wraps Drizzle calls one to one.
- [ ] `[M]` Route and job handlers contain no query or business branch (review of each `*.Routes.ts` and worker file).
- [ ] `[S]` The port's contract suite passes for the fake and for each adapter in sandbox mode.
- [ ] `[A]` A tenant-specific adapter with a private-IP URL is rejected on save.

## Pitfalls

- **Repository interface plus mapper per table** → twice the code, mocked tests that miss SQL and tenant bugs → Drizzle in services, real Postgres in tests.
- **Logic in the job handler** → the import path skips rules the API enforces → one service function for every inbound adapter.
- **Port shaped like the provider's API** → a second provider cannot fit → name it after what the core needs.
- **Use-case class per endpoint with one method** → ceremony with no second caller → a service function.

## Related

`architecture/layering.md` · `architecture/design-patterns.md` · `quality/maintainability/solid-pragmatic.md` · `backend/reliability/outbound-calls.md` · `architecture/anti-corruption-layer.md` · `backend/reliability/background-jobs.md`
