# Protecting paid course videos

- **Situation:** paid recorded lessons (فيديوهات الكورس المدفوعة) leaking to Telegram or WhatsApp groups, one account shared by several students, download extensions grabbing the video, "can we stop screen recording?", watermarks with the student's code, limiting devices per student, DRM providers.
- **Skip when:** the videos are free or public marketing material; signed URLs from `backend/files/signed-urls-storage.md` are enough.
- **Decision:** treat protection as cost and traceability, not prevention: videos are encrypted HLS whose keys are served only by our key endpoint to an active playback session of an enrolled student, one active session per account (the newest wins), at most two registered devices, and a visible moving watermark with the student's code so a leaked copy names its source; DRM through a provider is added only when the content's value justifies its cost. No web feature stops screen recording, and the playbook never claims it does. Device limits, session rules, watermark content and codes the owner or the project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Private storage, short-lived signed URLs per enrolled student, no public links |
| Standard | Encrypted HLS with our key endpoint, playback sessions and device limits, visible watermark, sharing signals |
| Advanced | DRM (Widevine, FairPlay) through a provider, native apps that block screen capture, offline downloads with licences, forensic watermarking |

## Rules

### Minimum — always, never cut

- Who can play: students with an active enrollment or entitlement in the course (`domains/education/lms-courses-lessons.md`), the course's teachers, and staff with `Media.View`. Another course's video id, or another platform tenant's, is `404`. A refund or drop revokes the enrollment's playback sessions in the same transaction.
- Originals and renditions live in private storage (`backend/files/video-audio-uploads.md`); playlists and segments are reached only through signed CDN URLs scoped to that video's path and living minutes; no bucket listing, no permanent link.
- HLS keys (AES-128, one per video rendition, or rotating every N segments) are stored encrypted, served only by `GET /media/keys/:VideoId/:KeyNo`, never by the CDN, never logged, with `Cache-Control: no-store`.
- The key endpoint requires the user's session plus an `X-Playback-Token` (HMAC-signed, 5-minute life, bound to user, video and playback session); a token for another video or user → `404 NOT_FOUND`; a revoked or expired playback session → `409 PLAYBACK_SESSION_REVOKED`.
- Watermark: the student's code, never full name, phone or email (students are often minors), drawn over the player at a position that moves every 10–30 seconds.

### Standard — adds

- `PlaybackSessions(UserId, VideoId, DeviceId, Status: Active | Revoked | Ended, StartedAt, LastSeenAt)` with partial unique `(TenantId, UserId) WHERE "Status" = 'Active'`; starting playback revokes the user's other active session in the same transaction (default: newest wins; the owner may choose "refuse the second" → `409 TOO_MANY_STREAMS`). The old player gets 409 on its next key request or heartbeat and shows "playing on another device".
- Devices: `UserDevices(UserId, DeviceId, Name, Status)` at most 2 active per student (default); a third → `409 DEVICE_LIMIT_REACHED`. Support resets devices with a reason, audited, at most a few times a year per student.
- Heartbeat every 60 seconds updates `LastSeenAt` of an `Active` session and returns a fresh playback token (the token lives 5 minutes); a session silent for 3 minutes is `Ended` by the key endpoint's check, not by a job.
- Sharing signals: many distinct devices, networks or cities per account per day are flagged for review; never an automatic ban, which hits families sharing one home connection.
- Leak handling: a leaked copy's watermark code maps to the account; playback sessions for that video are the evidence; suspension follows the platform's terms, by a person.
- Rate limit the key endpoint per playback session (`backend/reliability/rate-limit.md`); a download tool that replays requests runs out of tokens and sessions.

### Advanced — adds

- DRM through a provider when a course's revenue justifies the per-play cost: Widevine for Chrome and Android, FairPlay for Safari and iOS; our server issues the provider's licence token only after the same enrollment and session checks.
- Native apps: Android `FLAG_SECURE` on the player screen; iOS detects capture and hides the video while it runs; offline downloads encrypted per device with a licence that expires and is refused after the enrollment ends.
- Forensic (invisible) watermarking from the provider for high-value content, mapping a leaked file to a session even after cropping.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Student starts on the phone, then on the laptop | The laptop's start revokes the phone's session; the phone's next key request gets `409 PLAYBACK_SESSION_REVOKED` |
| Account shared with three friends watching at once | Only one session is active at any time; each new start kicks the previous one; the account is flagged for review |
| A browser extension saves the playlist and all segments | Segments are encrypted; the key needs a live playback token, so the saved files do not play later |
| Playback token for video A sent to the key route of video B, or by another user | `404 NOT_FOUND`; nothing returned |
| Third device registration | `409 DEVICE_LIMIT_REACHED`; support can reset with a reason |
| Enrollment refunded while the video is playing | The refund transaction revokes the sessions; the next key request gets 409 and the player stops at the next key rotation |
| Leaked copy on Telegram shows code `K7Q-4471` | Staff map it to the student, review that account's sessions for the video, and act under the terms |
| Old videos uploaded as plain MP4 before encryption | Re-packaged to encrypted HLS by a job; MP4 links are removed once the HLS version exists |
| Data at 100×: 20,000 students watching the night before an exam | Segments come from the CDN; our server sees one session start, one key request per key rotation and one heartbeat a minute per viewer (about 330 writes/s), all by primary key |
| Twice / parallel: two devices press play at the same instant | Both revoke and insert; the partial unique index fails one insert, which retries once and revokes the other: one active session |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function StartPlayback(Tx: TTx, Ctx: TCtx, VideoId: string, DeviceId: string) {
  const [Device] = await Tx.select({ Id: UserDevices.Id }).from(UserDevices)
    .where(and(eq(UserDevices.TenantId, Ctx.TenantId), eq(UserDevices.UserId, Ctx.UserId), eq(UserDevices.DeviceId, DeviceId), eq(UserDevices.Status, "Active")))
  if (!Device) throw new AppError("DEVICE_NOT_REGISTERED", 409)
  await Tx.update(PlaybackSessions).set({ Status: "Revoked" })
    .where(and(eq(PlaybackSessions.TenantId, Ctx.TenantId), eq(PlaybackSessions.UserId, Ctx.UserId), eq(PlaybackSessions.Status, "Active")))
  const [S] = await Tx.insert(PlaybackSessions).values({ TenantId: Ctx.TenantId, UserId: Ctx.UserId, VideoId, DeviceId, Status: "Active", StartedAt: Ctx.Now, LastSeenAt: Ctx.Now })
    .returning({ Id: PlaybackSessions.Id })
  return { SessionId: S.Id, Token: await SignPlaybackToken({ UserId: Ctx.UserId, VideoId, SessionId: S.Id }, 300) }
}

App.get("/media/keys/:VideoId/:KeyNo", async (C) => {
  const Ctx = C.get("Ctx")
  const VideoId = C.req.param("VideoId")
  const KeyNo = Number(C.req.param("KeyNo"))
  const Claims = await VerifyPlaybackToken(C.req.header("X-Playback-Token") ?? "")
  if (!Claims || Claims.VideoId !== VideoId || Claims.UserId !== Ctx.UserId || !Number.isInteger(KeyNo) || KeyNo < 0 || KeyNo > 100_000) throw new AppError("NOT_FOUND", 404)
  const [Row] = await db.select({ KeyEnc: VideoKeys.KeyEnc }).from(PlaybackSessions)
    .innerJoin(VideoKeys, and(eq(VideoKeys.TenantId, PlaybackSessions.TenantId), eq(VideoKeys.VideoId, PlaybackSessions.VideoId), eq(VideoKeys.KeyNo, KeyNo)))
    .where(and(eq(PlaybackSessions.TenantId, Ctx.TenantId), eq(PlaybackSessions.Id, Claims.SessionId), eq(PlaybackSessions.UserId, Ctx.UserId),
      eq(PlaybackSessions.VideoId, VideoId), eq(PlaybackSessions.Status, "Active"), gt(PlaybackSessions.LastSeenAt, sql`now() - interval '3 minutes'`)))
  if (!Row) throw new AppError("PLAYBACK_SESSION_REVOKED", 409)
  C.header("Cache-Control", "no-store")
  C.header("Content-Type", "application/octet-stream")
  return C.body(await DecryptKey(Row.KeyEnc))
})
```

`StartPlayback` runs inside the transaction that has already checked the enrollment through the lesson (`domains/education/lms-courses-lessons.md`); a `23505` from the partial unique index (read with `PgCode` (`backend/data/advisory-locks.md`)) retries that whole transaction once, which then revokes the winner's session. The playlist is generated per session with key URIs pointing at this route, and the player (hls.js `xhrSetup`, or the native app's loader) adds the token header; for Safari's native HLS, which cannot add headers, use DRM or the session cookie on a key subdomain. Typechecked against drizzle-orm 0.45 and hono 4.

Other stacks: a hosted video platform with signed playback and DRM can replace all of this; keep the enrollment check and the one-active-session rule on our side.

## Verify

- [ ] `[M]` A student not enrolled, or with another video's token, gets 404 from the key route; no key bytes in any log.
- [ ] `[M]` Segment URLs expire within minutes and do not open other videos' paths.
- [ ] `[S]` Starting playback on a second device makes the first one's next key request return 409.
- [ ] `[S]` A third device registration is refused until support resets one.
- [ ] `[S]` The watermark shows the student code and moves; it never shows phone or name.
- [ ] `[A]` A refunded enrollment cannot obtain a DRM licence.

## Pitfalls

- **Disabling right-click or hiding the URL as "protection"** → copied by any download extension → encrypted segments and a guarded key endpoint.
- **Keys served from the same public CDN as segments** → encryption is decoration → keys only from our authenticated route.
- **Phone number in the watermark** → minors' numbers published in every leak → student code.
- **Automatic bans on many IPs** → families and mobile networks locked out → flag for review.

## Related

`domains/education/lms-courses-lessons.md` · `backend/files/video-audio-uploads.md` · `backend/files/signed-urls-storage.md` · `backend/reliability/rate-limit.md` · `backend/auth/trusted-devices.md` · `domains/education/instructor-payouts-course-marketplace.md` · `security/personal-data.md`
