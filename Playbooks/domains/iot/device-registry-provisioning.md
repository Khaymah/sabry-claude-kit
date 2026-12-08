# Device registry and provisioning

- **Situation:** connected devices (sensors, trackers, smart meters, gateways, controllers on ESP32 or Linux) that talk to our platform over MQTT or HTTPS: flashing them in the factory, a customer claiming a device by scanning its QR code, which tenant owns which device, device passwords, a stolen or resold device, "all devices share one password in the firmware", rotating credentials, broker authentication and topic permissions.
- **Skip when:** fingerprint attendance devices speaking their vendor protocol (`integrations/zkteco-attendance-devices.md`); a managed IoT platform (AWS IoT Core, Azure IoT Hub) already holds identities and we only read its registry; phones of our own staff (`mobile/background-location.md`).
- **Decision:** every device has its own credential, created at flashing and stored by us only as a hash (`dk_` + 32 random bytes, or an X.509 client certificate from our CA on devices that can keep a private key), revocable per device and checked by the broker on every connect; the serial number and MAC are identifiers, never secrets, and no secret is shared across devices or compiled into firmware. A device belongs to no tenant until a user claims it with the printed claim code (stored as a keyed hash) through one conditional `UPDATE … WHERE "Status" = 'Unclaimed'`; topic permissions are derived from the device id. Formats, statuses and codes are defaults when the project has none; per-device revocable credentials, hashed secrets, broker-side checks and the tenant filter on every device query are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Tens of devices added by our staff; per-device tokens; broker auth through our API |
| Standard | Customers claim devices; factory provisioning; revocation and rotation; topic ACLs per device |
| Advanced | Tens of thousands of devices, X.509 with our own CA, reconnect storms, transfers between owners, a security team asking for an audit |

## Rules

### Minimum — always, never cut

- One credential per device: `DeviceCredentials (Id, DeviceId, SecretHash, NotAfter, RevokedAt)`, SHA-256 of a 256-bit random token (high entropy, so no slow hash and no pepper needed), shown once to the flashing tool and never stored or logged in plain text (`backend/auth/api-keys.md`).
- A shared password, API key or signing key inside the firmware image is forbidden: one dumped image would open every device. A firmware image is public by assumption.
- Serial number, MAC and IMEI identify a device; they never authenticate it.
- The broker (EMQX, Mosquitto with an auth plugin, VerneMQ) asks our auth endpoint on connect; `ClientId` must equal the device id, the credential must be unrevoked, unexpired and belong to an `Active` device; anything malformed or failing gets `200` with `deny`, never a `4xx`/`5xx` (EMQX treats those as `ignore` and moves on to the next authenticator).
- Topic ACL by device id only: a device publishes to `d/{DeviceId}/up/#` and subscribes to `d/{DeviceId}/down/#`; the tenant and device of every message come from the authenticated client, never from the payload.
- Every API query on devices filters `TenantId`; another tenant's device id is `404 DEVICE_NOT_FOUND` (`backend/data/multi-tenancy.md`).
- TLS on every connection (MQTT on 8883, HTTPS); plain MQTT on 1883 is closed on public interfaces.

### Standard — adds

- `Devices (Id, TenantId NULL, Model, SerialNo, ClaimCodeHash, Status, ClaimedAt, ClaimedBy)`, unique `(Model, SerialNo)`, `Status` in `Manufactured`, `Unclaimed`, `Active`, `Suspended`, `Retired`, with `CHECK` that `TenantId` is null exactly while `Manufactured` or `Unclaimed`. The unclaimed registry is platform data; the claim is the one lookup without a tenant, and it is by serial plus claim-code hash.
- Factory provisioning: the flashing station authenticates with a factory credential that can only create `Manufactured` devices of its model, within a batch quota, from the factory's IP; leaking it cannot read data or control claimed devices.
- Claim codes: 10 characters from a 31-letter alphabet (about 50 bits), printed on the label and the box as a QR with the serial; stored as HMAC-SHA256 with a pepper (`security/secrets.md`); claim attempts are rate limited per user and IP (`backend/reliability/rate-limit.md`).
- Claim: `UPDATE "Devices" SET "TenantId" = $t, "Status" = 'Active' … WHERE "Model" = $m AND "SerialNo" = $s AND "ClaimCodeHash" = $h AND "Status" = 'Unclaimed' RETURNING`; the same tenant claiming again gets the device back; another tenant gets `409 DEVICE_ALREADY_CLAIMED`; a wrong code `404 DEVICE_NOT_FOUND`.
- After a claim, the credential is rotated through a command (`domains/iot/device-commands-ota.md`): the device receives a new token over its authenticated channel, both are valid until the device connects with the new one, then the old is revoked.
- Revocation sets `RevokedAt`, then calls the broker's management API to kick the live session (EMQX: disconnect client by id; check your version); any authorization cache the broker keeps is set to at most 60 s.
- Release (owner removes the device) revokes credentials, wipes the tenant's config by command, and returns it to `Unclaimed`; data already received stays with the old tenant under its retention policy.
- `LastSeenAt` is updated from broker connect and disconnect hooks in batches (once a minute), never on every message.

### Advanced — adds

- X.509: the device generates its key pair in its secure element, the factory signs its CSR with an intermediate CA kept offline; the broker verifies the chain and maps the certificate fingerprint to the device; revocation is our database check, not a CRL the broker may not read.
- Firmware backs off reconnects exponentially with jitter (1 s to 5 min); the auth endpoint has its own capacity limit and answers `deny` with a log line rather than timing out under a storm.
- Duplicate sessions (one credential connected from two places) are kicked by the broker's client-id takeover and alerted as a cloned device.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two customers scan the same box (a reseller sold it twice) at the same moment | Conditional update: one claim succeeds; the other gets `409 DEVICE_ALREADY_CLAIMED`; support resolves with the invoice |
| Same customer taps "Add device" twice | Second call finds it claimed by the same tenant: `200` with the device |
| Wrong claim code, or a serial that does not exist | `404 DEVICE_NOT_FOUND`, same body; counted toward the claim rate limit |
| Device stolen from a site | Owner suspends it: credential revoked, broker session kicked within 60 s, later connects denied; history kept |
| Device resold second hand | New owner's claim fails until the old owner releases it (or support verifies the sale); then credentials are rotated |
| Attacker dumps the flash of one device | Gets that device's token only; revoking it ends the damage; no fleet-wide secret exists |
| Device connects with its token but `ClientId` of another device | `deny` before any lookup; cannot publish to that device's topics |
| Device publishes to `d/{OtherDeviceId}/up/telemetry` | Broker ACL refuses the publish; nothing reaches ingest |
| Factory station retries provisioning of serial SN-1 after a timeout | Same `(Model, SerialNo)`, never connected: a fresh token is issued and the earlier one revoked; a token is never shown twice |
| Admin of tenant B opens tenant A's device by id | `404 DEVICE_NOT_FOUND` |
| Data at 100×: power returns to a city and 200,000 devices reconnect within a minute | Jittered backoff spreads it over minutes; auth is one indexed lookup on unique `SecretHash` plus a 60 s cache; `LastSeenAt` written in batches |
| Twice / parallel: revoke and rotate run together | Revoke first sets the device `Suspended` (row lock), then `RevokedAt` on all its credentials in the same transaction; rotation locks the device row `FOR UPDATE` and inserts only while `Active`, so it either finishes first (and its token is revoked too) or sees `Suspended` and stops |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Sha256 = (V: string) => new Bun.CryptoHasher("sha256").update(V).digest("hex")
const ClaimHash = (Code: string) => new Bun.CryptoHasher("sha256", Env.ClaimPepper).update(Code.toUpperCase().replace(/[\s-]/g, "")).digest("hex")

const BrokerAuth = z.object({ ClientId: z.string().uuid(), Username: z.string().uuid(), Password: z.string().regex(/^dk_[0-9A-Za-z_-]{43}$/) })

BrokerHooks.post("/broker/auth", zValidator("json", BrokerAuth, (R, c) => { if (!R.success) return c.json({ result: "deny" }) }), async (c) => {
  const { ClientId, Username, Password } = c.req.valid("json")
  if (ClientId !== Username) return c.json({ result: "deny" })
  const [Row] = await db.select({ TenantId: Devices.TenantId }).from(DeviceCredentials)
    .innerJoin(Devices, eq(Devices.Id, DeviceCredentials.DeviceId))
    .where(and(eq(DeviceCredentials.SecretHash, Sha256(Password)), eq(DeviceCredentials.DeviceId, Username), isNull(DeviceCredentials.RevokedAt),
      gt(DeviceCredentials.NotAfter, sql`now()`), eq(Devices.Status, "Active")))
  return c.json({ result: Row ? "allow" : "deny", is_superuser: false })
})

export async function ClaimDevice(TenantId: string, UserId: string, Model: string, SerialNo: string, ClaimCode: string) {
  const Hash = ClaimHash(ClaimCode)
  const [D] = await db.update(Devices).set({ TenantId, Status: "Active", ClaimedAt: sql`now()`, ClaimedBy: UserId })
    .where(and(eq(Devices.Model, Model), eq(Devices.SerialNo, SerialNo), eq(Devices.ClaimCodeHash, Hash), eq(Devices.Status, "Unclaimed")))
    .returning({ Id: Devices.Id })
  if (D) return D
  const [Known] = await db.select({ Id: Devices.Id, TenantId: Devices.TenantId }).from(Devices)
    .where(and(eq(Devices.Model, Model), eq(Devices.SerialNo, SerialNo), eq(Devices.ClaimCodeHash, Hash)))
  if (!Known?.TenantId) throw new AppError("DEVICE_NOT_FOUND", 404)
  if (Known.TenantId === TenantId) return { Id: Known.Id }
  throw new AppError("DEVICE_ALREADY_CLAIMED", 409)
}
```

Run against Postgres 16: an unclaimed device is denied, two parallel claims give one owner and one `409`, a wrong code is `404`, and after revocation the broker gets `deny`. A `Manufactured` device with a correct code is `404` too. The response shape is EMQX 5 HTTP authentication (status `200`, JSON `result` of `allow`/`deny`/`ignore`, optional `is_superuser`), with the request body template mapping `${clientid}`, `${username}` and `${password}` to our field names; the hook route itself is reachable only from the broker's private address with its own secret header. `BrokerHooks` is the `Hono` router for broker callbacks. ACLs use the broker's client-id placeholder (EMQX `${clientid}`, Mosquitto `pattern … %c`).

Other stacks: Mosquitto `mosquitto-go-auth` with its HTTP backend calling the same endpoint; AWS IoT Core uses one certificate per thing with a policy using `${iot:Connection.Thing.ThingName}`.

## Verify

- [ ] `[M]` `strings` on a release firmware image finds no password, key or token shared by devices.
- [ ] `[M]` A revoked device is disconnected within 60 s and cannot reconnect.
- [ ] `[M]` A device cannot publish or subscribe outside `d/{its id}/…` (test with a second device's id).
- [ ] `[S]` Parallel claims of one serial by two tenants: one owner.
- [ ] `[S]` Rotation leaves the device connected and the old token denied afterwards.
- [ ] `[A]` A reconnect test of 10,000 simulated clients keeps auth p95 under 50 ms with jittered backoff.

## Pitfalls

- **One MQTT username and password for the whole fleet** → one teardown compromises all devices → per-device credentials.
- **Serial number as the claim secret** → anyone reading the label of a neighbour's device claims it → separate claim code, hashed.
- **Tenant id in the MQTT payload** → a device writes into another tenant → tenant from the authenticated client id.
- **Revocation only in the database** → the live session keeps running → kick the session through the broker API.

## Related

`backend/auth/api-keys.md` · `backend/auth/service-accounts.md` · `domains/iot/telemetry-ingest.md` · `domains/iot/device-commands-ota.md` · `security/secrets.md` · `integrations/zkteco-attendance-devices.md` · `backend/reliability/rate-limit.md`
