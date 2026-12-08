# E-signature envelopes (several signers)

- **Situation:** sending a contract, offer letter, NDA or quotation for electronic signature by several people (us and the client, two directors, a witness), in a set order or in parallel, by link without an account, OTP to the signer's phone, reminders, a signer declines, the document changed after sending, the final signed PDF with an audit trail, "can we prove he signed?", DocuSign or a local licensed provider.
- **Skip when:** one person drawing a signature on a screen in front of us (`frontend/signature-pad.md` covers the pad, the PNG checks and the `Signatures` row); patient consent with guardians (`domains/healthcare/consent-forms.md`).
- **Decision:** an envelope binds one frozen document version and its SHA-256 to an ordered list of signers; each signer gets a single-purpose link token (stored hashed), proves identity by an OTP sent to the phone or email the sender entered (never one the signer types), and signs that exact hash; every step is an append-only, hash-chained `EnvelopeEvents` row with time, IP and user agent; when the last signer signs, a job renders the final PDF with an audit page and stores its hash, and any change to the document voids the envelope. Ordering, OTP channel, expiry and codes are defaults when the project has none and the owner's rules win; hash binding, identity evidence, immutability and the tenant filter are absolute. Which documents a drawn or OTP signature is legally enough for, and which need a certified signature from a licensed provider, is decided by the owner's lawyer and stored as dated rows, never assumed in code.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One or two signers by link, OTP, hash-bound signatures, final PDF |
| Standard | Signing order, decline and void, reminders and expiry, audit certificate, verification page, external provider adapter |
| Advanced | Certified signatures through a licensed provider, ID document and selfie checks, PAdES seal with the company certificate, bulk sending |

## Rules

### Minimum — always, never cut

- `SignatureEnvelopes(Id, TenantId, DocumentId, DocumentVersionNo, DocumentHash, Status, Ordering, ExpiresAt, NextReminderAt, FinalFileId, FinalSha256)`, statuses `Draft → Sent → Completed | Declined | Voided | Expired`; sending freezes the version (`backend/files/document-versions.md`).
- `EnvelopeSigners(Id, TenantId, EnvelopeId, SignOrder, Name, Email, Phone, Role, TokenHash, Status, IdentityMethod, OtpDestinationMasked, OtpVerifiedAt, SignedAt, SignatureId, Ip, UserAgent)`; tokens are 32 random bytes, stored as SHA-256, valid only for that signer and envelope until it ends (`backend/auth/magic-links.md`).
- The OTP goes only to the destination the sender entered; attempts and resend limits follow `backend/auth/otp.md`; signing requires `OtpVerifiedAt` within the last 15 minutes → else `401 OTP_REQUIRED`.
- The sign request carries the `DocumentHash` the signer was shown; a different envelope hash → `409 DOCUMENT_CHANGED`. The signature image or typed name is stored as in `signature-pad.md`, with the envelope id.
- A signer row moves `Pending → Signed | Declined` by a guarded update; a decline needs a reason and ends the envelope as `Declined` for everyone.
- `EnvelopeEvents(TenantId, EnvelopeId, SignerId, Kind, At, Ip, UserAgent, Data, PrevHash, Hash)` is insert-only for the app role (`security/tamper-evident-audit.md`); it records sent, viewed, OTP sent (masked), OTP verified, consent text version, signed, declined, completed.
- Tokens, OTP codes and full phone numbers never appear in logs or URLs other than the signing link itself; another tenant's or an unknown envelope → `404`, a finished or expired link → `410 LINK_EXPIRED`.

### Standard — adds

- Sequential envelopes notify the next signer only after the previous one signs; a signer whose turn has not come gets `409 NOT_YOUR_TURN`. Parallel envelopes notify all at send.
- Editing or replacing the document of a `Sent` envelope voids it (`Voided` with reason) and notifies signers; a new envelope is needed for the new version, earlier signatures are not carried over.
- Reminders every N days and expiry at `ExpiresAt` by scheduled jobs (`backend/workflows/reminders-escalations.md`); expiry is a guarded `Sent → Expired`.
- Completion: the signer update that leaves no pending signer moves the envelope to `Completed` in the same transaction and enqueues `SealEnvelope`; the job renders the original plus an audit page (signers, methods, masked destinations, times, IPs, document hash) (`backend/files/pdf-generation.md`), stores the file and `FinalSha256`, and sends copies after commit.
- A verification page accepts a PDF upload and answers whether its SHA-256 equals a completed envelope's final hash for that tenant, showing only signer names and dates.
- Provider adapter (DocuSign, Adobe Sign or a local licensed provider): the envelope is created through the outbox after commit; status webhooks are verified and deduplicated in `ProcessedWebhooks` (`security/incoming-webhook-verification.md`), and completion is confirmed by fetching the signed file and comparing its hash, never by the webhook body alone.

### Advanced — adds

- `SignatureRequirements(TenantId, DocumentType, MinMethod, ConfirmedBy, ConfirmedOn)` set from the lawyer's advice (Egypt: Law 15 of 2004 and its executive regulations give certified signatures from ITIDA-licensed providers the strongest standing); sending a document type below its minimum method → `409 SIGNATURE_METHOD_INSUFFICIENT`.
- Identity by national ID photo plus selfie through the KYC provider (`domains/fintech/kyc-onboarding.md`), stored encrypted with the evidence, access-logged.
- The final PDF is sealed with the company's certificate (PAdES) so any later edit breaks the seal in any PDF reader.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Signer 2 of a sequential envelope opens the link before signer 1 signs | Can view; signing → `409 NOT_YOUR_TURN` |
| Sender edits the contract after signer 1 signed | Envelope `Voided`; signer 2 gets `409 DOCUMENT_CHANGED`; a new envelope must be sent, signer 1 signs again |
| Signer types a different phone number for the OTP | Not possible: the OTP goes only to the sender's entry; changing it is a sender action, audited, and re-sends the link |
| OTP verified 20 minutes before pressing Sign | `401 OTP_REQUIRED`; a new code is sent to the same destination |
| Link forwarded to someone else | They still need the OTP on the signer's phone; without it nothing is signed |
| Signer declines | Envelope `Declined` with the reason; other signers' pending links → `410 LINK_EXPIRED` |
| Provider webhook says "completed" but the downloaded PDF's hash cannot be fetched | Envelope stays `Sent`; the job retries the fetch; never marked completed from the webhook body |
| Someone uploads an edited copy to the verification page | "No match"; nothing about other envelopes revealed |
| Envelope id of another tenant, or a used token | `404` / `410 LINK_EXPIRED` |
| Data at 100×: 20k envelopes a day, 3 signers each | Token lookup by unique index on `TokenHash`; pending reminders by `("TenantId", "Status", "NextReminderAt")`; sealing in a queue, never in the request |
| Twice / parallel: the last two parallel signers sign at the same second | Envelope row lock: both signatures saved, exactly one transition to `Completed`, one `SealEnvelope` job (dedupe key per envelope) |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SignEnvelope(Token: string, Input: { SeenHash: string; SignatureId: string }, Meta: { Ip: string; UserAgent: string }) {
  const TokenHash = new Bun.CryptoHasher("sha256").update(Token).digest("hex")
  return db.transaction(async (Tx) => {
    const [Signer] = await Tx.select().from(EnvelopeSigners).where(eq(EnvelopeSigners.TokenHash, TokenHash))
    if (!Signer) throw new AppError("ENVELOPE_NOT_FOUND", 404)
    const [Env] = await Tx.select().from(SignatureEnvelopes)
      .where(and(eq(SignatureEnvelopes.TenantId, Signer.TenantId), eq(SignatureEnvelopes.Id, Signer.EnvelopeId))).for("update")
    if (!Env || Env.Status !== "Sent" || Env.ExpiresAt <= new Date() || Signer.Status !== "Pending") throw new AppError("LINK_EXPIRED", 410)
    if (Env.DocumentHash !== Input.SeenHash) throw new AppError("DOCUMENT_CHANGED", 409)
    if (!Signer.OtpVerifiedAt || Date.now() - Signer.OtpVerifiedAt.getTime() > 15 * 60_000) throw new AppError("OTP_REQUIRED", 401)
    const Ahead = await Tx.select({ Id: EnvelopeSigners.Id }).from(EnvelopeSigners)
      .where(and(eq(EnvelopeSigners.TenantId, Env.TenantId), eq(EnvelopeSigners.EnvelopeId, Env.Id), eq(EnvelopeSigners.Status, "Pending"), lt(EnvelopeSigners.SignOrder, Signer.SignOrder)))
    if (Env.Ordering === "Sequential" && Ahead.length > 0) throw new AppError("NOT_YOUR_TURN", 409)
    const [Signed] = await Tx.update(EnvelopeSigners).set({ Status: "Signed", SignedAt: sql`now()`, SignatureId: Input.SignatureId, Ip: Meta.Ip, UserAgent: Meta.UserAgent.slice(0, 300) })
      .where(and(eq(EnvelopeSigners.TenantId, Env.TenantId), eq(EnvelopeSigners.Id, Signer.Id), eq(EnvelopeSigners.Status, "Pending"))).returning({ Id: EnvelopeSigners.Id })
    if (!Signed) throw new AppError("LINK_EXPIRED", 410)
    await AppendEvent(Tx, Env.TenantId, Env.Id, Signer.Id, "Signed", { DocumentHash: Env.DocumentHash, Method: Signer.IdentityMethod }, Meta)
    const [Left] = await Tx.select({ N: sql<number>`count(*)::int` }).from(EnvelopeSigners)
      .where(and(eq(EnvelopeSigners.TenantId, Env.TenantId), eq(EnvelopeSigners.EnvelopeId, Env.Id), eq(EnvelopeSigners.Status, "Pending")))
    if (Left.N === 0) {
      await Tx.update(SignatureEnvelopes).set({ Status: "Completed" })
        .where(and(eq(SignatureEnvelopes.TenantId, Env.TenantId), eq(SignatureEnvelopes.Id, Env.Id), eq(SignatureEnvelopes.Status, "Sent")))
      await EnqueueMany(Tx, Env.TenantId, [{ Name: "SealEnvelope", Data: { EnvelopeId: Env.Id }, DedupeKey: `SealEnvelope:${Env.Id}` }])
    } else if (Env.Ordering === "Sequential") {
      await Enqueue(Tx, Env.TenantId, "NotifyNextSigner", { EnvelopeId: Env.Id })
    }
    return { Completed: Left.N === 0 }
  })
}
```

The signature file was uploaded and checked first (`signature-pad.md`) and must belong to this signer's upload session; the route verifies that before calling. The envelope row lock serialises signers, so the "no one left" count is exact and only one call completes the envelope. `AppendEvent` writes the hash-chained event with the previous event's hash read under the same lock. The token is looked up by its unique hash index (global on `TokenHash`, because the tenant is not known before the lookup; 256-bit random tokens do not collide); the tenant comes from the signer row, never from the request. The signer row is read before the envelope lock, so a double click passes the first checks twice; the guarded `Pending → Signed` update with `RETURNING` lets only one through, and the other gets `410` with no second event.

## Verify

- [ ] `[M]` Signing with a hash other than the envelope's returns 409; editing the document voids the envelope.
- [ ] `[M]` Without a verified OTP in the last 15 minutes, signing returns 401.
- [ ] `[M]` The app role cannot update or delete `EnvelopeEvents`; the chain verifies.
- [ ] `[S]` Two last signers in parallel: one `Completed` transition and one sealing job.
- [ ] `[S]` The final PDF's hash matches `FinalSha256`, and the verification page confirms it.
- [ ] `[A]` A document type that the lawyer marked "certified only" cannot be sent with OTP signing.

## Pitfalls

- **Signer chooses where the OTP goes** → anyone with the link signs → sender-entered destination only.
- **Signing "the contract" rather than its hash** → a signature appears under edited terms → bind the hash, void on change.
- **Provider webhook trusted as proof** → forged or replayed completion → verify, dedupe, fetch the file and hash it.

## Related

`frontend/signature-pad.md` · `backend/files/document-versions.md` · `backend/auth/otp.md` · `security/tamper-evident-audit.md` · `security/incoming-webhook-verification.md` · `domains/procurement/contract-lifecycle.md`
