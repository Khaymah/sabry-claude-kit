# Podcasts and audio shows

- **Situation:** hosting a podcast or audio series: episodes, the RSS feed that Apple Podcasts, Spotify and other apps read, cover art, download stats for sponsors, private or paid feeds for subscribers, scheduled episodes, moving the show from another host; "every episode showed up twice in Apple Podcasts", "the feed broke because of an & in the title", "a private feed link is on a public forum", "downloads look inflated".
- **Skip when:** short voice notes or audio attachments (`backend/files/video-audio-uploads.md`); audio inside a paid course with device limits (`domains/education/video-content-protection.md`); the show is hosted on a podcast platform (Spotify for Creators, Buzzsprout) and we only link to it.
- **Decision:** each episode has a `Guid` generated once and never changed, and the feed is RSS 2.0 with the iTunes namespace built by a serializer that escapes every value, cached and regenerated on publish; enclosure URLs point at our counting route `/e/<EpisodeId>.mp3`, which counts a download at most once per IP and user agent per Cairo day for requests that start at byte 0 and ask for more than a minute of audio, skips known bots, then redirects to the CDN file; private feeds are per-subscriber tokens stored as hashes, revocable, whose episode links re-check the subscription before redirecting to a short-lived signed URL. Formats, limits and codes are defaults when the project has none; the owner's host and rules win. Tenant filter, stable GUIDs, escaped XML and hashed tokens stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One public show: episodes, valid feed, stable GUIDs, CDN audio |
| Standard | Several shows, download stats, scheduling, private feeds, feed migration |
| Advanced | Paid shows at scale, dynamic ad insertion, transcripts and chapters, leak detection |

## Rules

### Minimum — always, never cut

- `Episodes(Id, TenantId, ShowId, Guid, Title, DescriptionHtml, AudioFileId, PublicKey, BitrateKbps, DurationSeconds, SizeBytes, MimeType, Explicit, IsPrivate, Status, PublishedAt)`; `Guid` = a UUID set at creation, `isPermaLink="false"`, unchanged by edits, re-uploads, slug changes or a host move.
- Audio is encoded once by a job (`video-audio-uploads.md` safety rules): MP3 128 kbps CBR (or 96 kbps mono for speech), loudness normalised to about −16 LUFS, metadata replaced with the show's own; the enclosure `length` is the exact byte size and `type` the stored MIME type.
- The feed serializer escapes `& < > " '` in every text value; descriptions are the sanitised HTML (`security/xss-user-content.md`) inside CDATA with `]]>` split; dates are RFC 2822 (`toUTCString()`, GMT); strings are UTF-8 and Arabic text is never transliterated.
- The feed contains only `Published` episodes with `PublishedAt <= now()` of that tenant's show; a draft never appears, even for a minute.
- Cover art 1400–3000 px square, JPEG or PNG, RGB, under 512 KB → else `400 VALIDATION_FAILED`; title at most 255 characters.

### Standard — adds

- Feed cached at the CDN for 5 minutes with an `ETag`, purged on publish, edit and unpublish (`backend/api/conditional-requests.md`); the feed lists the newest 300 episodes.
- Scheduled episodes store a UTC `PublishAt` from the editor's Cairo time and go live by the minute job of `domains/content/cms-publishing.md`.
- Downloads: the counting route dedupes by `(EpisodeId, sha256(IP + UserAgent), Cairo day)` in Redis, counts only requests without `Range` or with a range starting at 0 that covers at least one minute of audio (Apple's `bytes=0-1` probe is not a download), skips bot user agents from a maintained list, buffers counts like views (`quality/performance/hot-rows-contention.md`) into `EpisodeDownloadsDaily(TenantId, EpisodeId, Day, Downloads)`; raw IPs are never stored.
- Stats shown to sponsors are the daily rows summed over a range of at most 366 days, labelled with the counting method.
- Private feeds: `FeedTokens(Id, TenantId, ShowId, UserId, TokenHash, CreatedAt, RevokedAt)`; the URL holds 32 random bytes, the table its SHA-256 (as `domains/content/file-sharing.md` links); invalid or revoked → `404`; a subscription that ends revokes the token in the same transaction.
- Private episode links carry the feed token; the route re-checks the token and the subscription, then answers `302` to a signed URL of 10 minutes (`backend/files/signed-urls-storage.md`); private feeds send `<itunes:block>Yes</itunes:block>` so directories never list them.
- Moving to our host: import keeps every `Guid` exactly; the old host 301-redirects its feed to ours and our feed carries `<itunes:new-feed-url>` until the apps have moved.
- Replacing an episode's audio keeps the `Guid` and changes the enclosure URL and length, so apps re-download without showing a new episode.

### Advanced — adds

- Leak detection: a private token used from more than 20 distinct IP prefixes in a day is flagged; the owner rotates it and the subscriber gets a new link.
- Dynamic ad insertion stitches ads at request time from cached segments; counts are per stitched file; the `Guid` stays the same.
- Transcripts (`podcast:transcript`, WebVTT) and chapters (`podcast:chapters` JSON) from the editor, served from the CDN.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Editor fixes a typo in episode 12's title | Same `Guid`; apps update the title, no duplicate episode |
| Episode audio re-uploaded with better sound | Same `Guid`, new enclosure URL and length; apps replace the download |
| Title "Q&A <Live> مع ضيف" | Escaped to `Q&amp;A &lt;Live&gt; مع ضيف`; feed validates |
| Description containing `]]>` | Split into two CDATA sections; feed stays well-formed |
| Apple sends `Range: bytes=0-1`, then `bytes=0-` | The probe is not counted; the full request counts once |
| Same listener downloads on Wi-Fi at 23:50 and on 4G at 00:10 Cairo | Two days, two different IPs: two downloads, as the method states |
| Bot or a podcast directory crawler fetches every episode | User agent on the bot list: not counted; still redirected |
| Private feed URL posted on a forum | Downloads from many networks flag the token; rotation makes the old URL `404` |
| Subscriber cancels | Token revoked with the subscription change; the feed returns `404`; already downloaded files stay on the device |
| Attacker requests `/e/<id>.mp3` for another tenant's draft episode | `404`; no count, no redirect |
| Data at 100×: 50 shows, 5,000 episodes, 2M downloads a day | Feed served from the CDN cache; counting route is one Redis `SET NX` plus `HINCRBY` per request; stats read from daily rows by `(TenantId, EpisodeId, Day)` |
| Twice / parallel: publish job and an editor publish the same episode | Guarded status update (`cms-publishing.md`): one publish, one feed purge |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Xml = (S: string) => S.replace(/[&<>"']/g, (C) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[C]!)
const Cdata = (S: string) => `<![CDATA[${S.replaceAll("]]>", "]]]]><![CDATA[>")}]]>`

export function EpisodeItem(E: TEpisode, BaseUrl: string) {
  return `<item><title>${Xml(E.Title)}</title><guid isPermaLink="false">${E.Guid}</guid>`
    + `<pubDate>${E.PublishedAt.toUTCString()}</pubDate><description>${Cdata(E.DescriptionHtml)}</description>`
    + `<enclosure url="${Xml(`${BaseUrl}/e/${E.Id}.mp3`)}" length="${E.SizeBytes}" type="${Xml(E.MimeType)}"/>`
    + `<itunes:duration>${E.DurationSeconds}</itunes:duration><itunes:explicit>${E.Explicit ? "true" : "false"}</itunes:explicit></item>`
}

export function CountsAsDownload(Range: string | undefined, BytesPerMinute: number) {
  if (!Range) return true
  const M = /^bytes=(\d+)-(\d*)$/.exec(Range.trim())
  if (!M || M[1] !== "0") return false
  return M[2] === "" || Number(M[2]) + 1 >= BytesPerMinute
}

DownloadRoutes.get("/e/:File", async (C) => {
  const M = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.mp3$/.exec(C.req.param("File"))
  if (!M) return C.notFound()
  const TenantId = C.get("TenantId")
  const [E] = await Db.select({ Id: Episodes.Id, FileKey: Episodes.PublicKey, Bitrate: Episodes.BitrateKbps }).from(Episodes)
    .where(and(eq(Episodes.TenantId, TenantId), eq(Episodes.Id, M[1]), eq(Episodes.Status, "Published"), lte(Episodes.PublishedAt, sql`now()`), eq(Episodes.IsPrivate, false)))
  if (!E) return C.notFound()
  const Ua = (C.req.header("user-agent") ?? "").slice(0, 300)
  if (!IsBotAgent(Ua) && CountsAsDownload(C.req.header("range"), E.Bitrate * 7_500)) {
    const Day = new Intl.DateTimeFormat("en-CA", { timeZone: C.get("Zone") }).format(new Date())
    const Who = new Bun.CryptoHasher("sha256").update(`${ClientIp(C)}|${Ua}`).digest("hex")
    if (await Redis.set(`v1:dl:${E.Id}:${Who}:${Day}`, "1", "EX", 90_000, "NX")) await Redis.hincrby("v1:downloads:pending", `${TenantId}:${E.Id}:${Day}`, 1)
  }
  C.header("Cache-Control", "no-store")
  return C.redirect(`${CdnBase}/${E.FileKey}`, 302)
})
```

`BytesPerMinute` is the bitrate in kbps × 1,000 ÷ 8 × 60 = kbps × 7,500. `ClientIp` reads the address set by our trusted Nginx, never a raw `X-Forwarded-For` from the client. The redirect itself is `no-store` so the CDN never caches it and skips the count; the MP3 behind it is immutable under a hashed key. The flush job writes `EpisodeDownloadsDaily` with one `INSERT … ON CONFLICT DO UPDATE` joined to `Episodes` on tenant, like the views flush of the hot-rows playbook. The private route is the same shape plus the feed-token and subscription check, ending in a 10-minute signed URL.

Other stacks: Podcast hosts (Transistor, Buzzsprout) give IAB-certified stats; if sponsors require certification, host there and import the numbers.

## Verify

- [ ] `[M]` The feed passes a podcast feed validator; an episode edit keeps the same `<guid>`.
- [ ] `[M]` A title with `&`, `<` and Arabic text produces well-formed XML.
- [ ] `[S]` `CountsAsDownload("bytes=0-1", 960000)` is false; `"bytes=0-"` and no header are true.
- [ ] `[S]` 100 requests from one IP and user agent in a day add one download.
- [ ] `[S]` A revoked private token returns `404` for the feed and every episode link.
- [ ] `[A]` A token used from 25 IP prefixes in a day is flagged.

## Pitfalls

- **GUID derived from the URL or title** → every edit or host move duplicates episodes in every app → stored UUID.
- **XML built with string templates and no escaping** → one `&` breaks the feed for all listeners → escape every value.
- **Counting every request to the MP3** → probes, range chunks and bots inflate numbers → start-at-zero, one minute, daily dedupe.
- **Private feed with plain-text tokens in the database** → a leak exposes every subscriber's feed → hashed tokens.

## Related

`backend/files/video-audio-uploads.md` · `domains/content/cms-publishing.md` · `domains/content/paywall-content.md` · `domains/content/file-sharing.md` · `quality/performance/hot-rows-contention.md` · `backend/files/signed-urls-storage.md` · `backend/api/conditional-requests.md` · `security/xss-user-content.md`
