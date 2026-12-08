# Video streaming with HLS

- **Situation:** a video section, lessons, shows or match highlights longer than a few minutes, "the video buffers on mobile data", adaptive quality (240p to 1080p), members-only videos on a CDN, subtitles in Arabic and English, "continue watching", portrait phone videos, re-encoding the whole library after changing quality settings, view counts that bots inflate.
- **Skip when:** short clips under ~10 minutes are fine as one progressive MP4 (`backend/files/video-audio-uploads.md`, which also owns upload, probing and the `ffmpeg` safety rules); paid course videos that need encryption keys, device limits and watermarks (`domains/education/video-content-protection.md`); a video platform (Mux, Cloudflare Stream, Bunny Stream) already does packaging and playback, then store its asset id and use its signed playback.
- **Decision:** after the safe transcode of `video-audio-uploads.md`, a media job packages VOD HLS with fMP4 segments of 6 seconds, keyframes every 2 seconds aligned across renditions, and a ladder that never upscales (240p to 1080p by the source's short side), written under a versioned prefix `videos/<TenantId>/<VideoId>/v<N>/`; the `Videos` row switches to the new version only after every rendition and the master playlist exist; segments and playlists are served by the CDN, immutable for public videos, and for members-only videos through a CDN token scoped to the version prefix and issued only after the access check; views count after 30 seconds of real playback. Ladder, lengths, expiries and codes are defaults when the project has none; the owner's provider and rules win. Tenant prefix, access check before any token, the `ffmpeg` allow-lists and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few long public videos: HLS ladder, CDN, poster, captions |
| Standard | Members-only videos, watch progress, view counting, versioned re-encodes, data-saver mode |
| Advanced | Large library or live streaming: provider or dedicated media servers, per-tenant fairness, QoE metrics |

## Rules

### Minimum — always, never cut

- Only probed, allow-listed sources reach packaging (`video-audio-uploads.md`); an uploaded `.m3u8`, `.txt` playlist or anything `ffprobe` names `hls`, `concat` or `image2` is refused, so `ffmpeg` never fetches URLs or local files named inside an upload.
- Ladder: 240p 400k, 360p 800k, 480p 1,400k, 720p 2,800k, 1080p 5,000k video, AAC 128k stereo; renditions above the source's short side are dropped; portrait sources scale by width so a 1080×1920 phone video gets a 1080-wide top rung, not a squeezed one.
- Every rendition: H.264 Main, `-force_key_frames "expr:gte(t,n_forced*2)"`, `-sc_threshold 0`, `-hls_time 6`, `-hls_playlist_type vod`, `-hls_segment_type fmp4`; same keyframe timing on all rungs so players switch quality without stalls.
- Output paths are built by the server from ids; packaging writes to a fresh `v<N>` prefix and never overwrites a live version.
- `Videos.Status`: `Uploaded → Processing → Ready | Failed`; the API exposes `MasterUrl` only for `Ready`, other states return the status and progress.
- Captions are WebVTT files per language (`ar`, `en`) referenced from the master playlist as `SUBTITLES` groups; uploaded caption text is plain text, length-capped, and never rendered as HTML.

### Standard — adds

- Re-encode (new ladder, fixed audio): a new `v<N+1>`, then one guarded update `SET "Version" = N+1 WHERE "Version" = N`; the old prefix is deleted 7 days later by a job, so players already streaming it finish.
- Public videos: playlists and segments under a versioned prefix are `public, max-age=31536000, immutable` (`quality/performance/cdn-static-assets.md`).
- Members-only videos: `GET /videos/:Id/playback` checks access (tenant, membership or entitlement, `domains/content/paywall-content.md`) and returns the master URL with a CDN token scoped to `videos/<TenantId>/<VideoId>/v<N>/` and expiring at video duration plus 1 hour (at most 6 hours); the CDN's token authentication (Cloudflare, Bunny, CloudFront signed cookies) checks it on every playlist and segment. Tokens are never stored, logged or cached past their life.
- Player: `hls.js` where Media Source Extensions exist, native HLS on Safari and iOS; start at 360p; a "data saver" setting caps at 480p, the default on cellular when the device reports it.
- Watch progress: `WatchProgress(TenantId, UserId, VideoId, PositionSeconds, UpdatedAt)` upserted at most every 15 seconds with server time; a position below 0 or above `Duration + 5` s → `400 VALIDATION_FAILED`, one within the last 5 s is stored as `Duration`; "continue watching" lists keyset-paged by `UpdatedAt`.
- Views count after 30 seconds of playback or the whole video if shorter, reported by a heartbeat and deduped per viewer per hour into the buffered counter of `domains/content/reactions-counters.md`; autoplay muted previews never count.
- Packaging runs on the media queue (concurrency 1 per 2 vCPU, `nice`) with `SingletonKey = Video:<Id>:Package` on a queue whose policy dedupes it (`backend/reliability/background-jobs.md`), so two packagers never write the same prefix at once, with progress written every 5 seconds and a hard timeout of 4× the video's duration.

### Advanced — adds

- Live streaming goes to a provider (RTMP/SRT ingest, LL-HLS out); our side keeps the event row, access check and token issuance.
- Player QoE beacons (startup time, rebuffer ratio, bitrate) sampled to measure the ladder per country and network.
- Per-tenant fairness on the media queue (`backend/reliability/tenant-fairness-noisy-neighbour.md`) and a separate media server.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 480p source | Ladder 240p, 360p, 480p; no 720p or 1080p rung invented |
| Portrait 1080×1920 phone video | Rungs sized by width (e.g. 720×1280 for the 720 rung), aspect kept, no black bars burned in |
| Source with no audio track | Video-only renditions; master playlist without an audio codec; the player shows no volume error |
| Upload is an `.m3u8` pointing at `http://169.254.169.254/` | Refused at probe (`400 MEDIA_TYPE_NOT_ALLOWED`); `ffmpeg` never opens it |
| Ladder changed while 300 users watch | They finish on `v1`; new sessions get `v2` after the switch; `v1` deleted after 7 days |
| Members-only token copied to a public forum | Works only on that video's version prefix until it expires (at most 6 hours); the next playback request re-checks access |
| Membership refunded mid-video | Current token runs out at its expiry; the next `playback` call returns `403 SUBSCRIPTION_REQUIRED` |
| Attacker calls `/videos/<other tenant's id>/playback` | `404 VIDEO_NOT_FOUND`; no token issued |
| Progress report of `PositionSeconds = 999999` or `-5` | `400 VALIDATION_FAILED` above duration + 5 s or below 0 |
| Bot replays the view heartbeat 1,000 times | Deduped per viewer per hour; per-IP rate limit; counts at most once |
| Data at 100×: 20k concurrent viewers of one match highlight at 2.8 Mbps | ~56 Gbps served by the CDN at ≥ 98% hit ratio (immutable segments); origin sees one fetch per segment per edge |
| Twice / parallel: the packaging job is delivered twice | The singleton key keeps one active; a redelivery after a crash rewrites the same `v<N+1>` keys from scratch; the guarded version switch applies once and a late duplicate finds `Version` already moved and exits |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TRung = { Height: number; VideoKbps: number }
const LADDER: TRung[] = [{ Height: 240, VideoKbps: 400 }, { Height: 360, VideoKbps: 800 }, { Height: 480, VideoKbps: 1_400 }, { Height: 720, VideoKbps: 2_800 }, { Height: 1080, VideoKbps: 5_000 }]

export function Ladder(Width: number, Height: number) {
  const Short = Math.min(Width, Height)
  const Rungs = LADDER.filter((R) => R.Height <= Short)
  return Rungs.length ? Rungs : [{ Height: Short - (Short % 2), VideoKbps: LADDER[0].VideoKbps }]
}

export function RenditionArgs(Input: string, Demuxer: string, OutDir: string, R: TRung, HasAudio: boolean) {
  const Short = R.Height
  return [
    "-nostdin", "-hide_banner", "-f", Demuxer, "-i", Input, "-map", "0:v:0", ...(HasAudio ? ["-map", "0:a:0"] : []),
    "-vf", `scale=w='if(gt(iw,ih),-2,${Short})':h='if(gt(iw,ih),${Short},-2)'`,
    "-c:v", "libx264", "-profile:v", "main", "-preset", "veryfast", "-pix_fmt", "yuv420p",
    "-b:v", `${R.VideoKbps}k`, "-maxrate", `${Math.round(R.VideoKbps * 1.07)}k`, "-bufsize", `${R.VideoKbps * 2}k`,
    "-force_key_frames", "expr:gte(t,n_forced*2)", "-sc_threshold", "0",
    ...(HasAudio ? ["-c:a", "aac", "-b:a", "128k", "-ac", "2"] : []), "-map_metadata", "-1",
    "-f", "hls", "-hls_time", "6", "-hls_playlist_type", "vod", "-hls_segment_type", "fmp4",
    "-hls_fmp4_init_filename", "init.mp4", "-hls_segment_filename", `${OutDir}/${R.Height}/seg_%05d.m4s`, `${OutDir}/${R.Height}/index.m3u8`,
  ]
}

export function MasterPlaylist(Outputs: { Rung: TRung; Width: number; Height: number }[], HasAudio: boolean) {
  const Codecs = HasAudio ? "avc1.4d4028,mp4a.40.2" : "avc1.4d4028"
  return ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-INDEPENDENT-SEGMENTS", ...Outputs.flatMap((O) => [
    `#EXT-X-STREAM-INF:BANDWIDTH=${Math.round((O.Rung.VideoKbps * 1.07 + (HasAudio ? 128 : 0)) * 1000)},RESOLUTION=${O.Width}x${O.Height},CODECS="${Codecs}"`,
    `${O.Rung.Height}/index.m3u8`,
  ])].join("\n") + "\n"
}

export async function SwitchVersion(TenantId: string, VideoId: string, From: number) {
  return Db.transaction(async (Tx) => {
    const [Row] = await Tx.update(Videos).set({ Version: From + 1, Status: "Ready" })
      .where(and(eq(Videos.TenantId, TenantId), eq(Videos.Id, VideoId), eq(Videos.Version, From)))
      .returning({ Version: Videos.Version })
    if (!Row) return null
    await EnqueueMany(Tx, TenantId, [{ Name: "Storage.DeletePrefix", Data: { Prefix: `videos/${TenantId}/${VideoId}/v${From}/` }, StartAfterSeconds: 7 * 86_400 }])
    return Row.Version
  })
}
```

`RenditionArgs` is passed to `execFile("ffmpeg", Args)` with the demuxer from the probe, a timeout and an output size cap (`video-audio-uploads.md`); no shell, so the single quotes protect the commas inside the scale expression for `ffmpeg`'s filter parser only. Each rung's width and height for `RESOLUTION` come from `ffprobe` of its `init.mp4`, not from arithmetic. `avc1.4d4028` declares Main profile level 4.0, enough for every rung up to 1080p30. The job runs `SwitchVersion` only after every rung's playlist and the master are uploaded; the old prefix's delete job is written in the same transaction as the switch and starts 7 days later. A source smaller than 240p gets one rung at its own even height, never an upscale.

Other stacks: Shaka Packager or Bento4 for DASH plus HLS from the same CMAF segments; Mux, Cloudflare Stream or Bunny Stream when encoding volume or live streaming makes our own workers the bottleneck.

## Verify

- [ ] `[M]` A 480p upload produces exactly three renditions; `ffprobe` shows a keyframe every 2 s in each.
- [ ] `[M]` An uploaded `.m3u8` or `concat` file is refused before `ffmpeg` runs.
- [ ] `[S]` A members-only segment URL without a token, with an expired one, or with another video's token returns `403` at the CDN.
- [ ] `[S]` Re-encoding a video while it plays does not interrupt the player; the old prefix is gone after 7 days.
- [ ] `[S]` A heartbeat replayed 100 times adds one view.
- [ ] `[A]` QoE dashboard shows rebuffer ratio per rendition for Egyptian mobile networks.

## Pitfalls

- **Keyframes left to the encoder** → misaligned segments and stalls on every quality switch → forced 2 s keyframes, scene cut off.
- **Overwriting playlists in place on re-encode** → players mid-stream get mismatched segments, CDN serves stale ones → versioned prefixes.
- **Signing every segment URL in the playlist** → huge playlists that expire mid-video → prefix-scoped CDN token.
- **Upscaling to a 1080p rung from a 480p source** → bigger files, same picture → ladder capped at the source.

## Related

`backend/files/video-audio-uploads.md` · `domains/education/video-content-protection.md` · `domains/content/media-library.md` · `domains/content/paywall-content.md` · `domains/content/reactions-counters.md` · `quality/performance/cdn-static-assets.md` · `backend/files/signed-urls-storage.md` · `backend/api/long-running-operations.md`
