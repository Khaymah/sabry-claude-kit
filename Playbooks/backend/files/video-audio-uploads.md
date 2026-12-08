# Video and audio uploads

- **Situation:** users upload videos (property tours, product videos, lesson recordings, proof-of-work clips) or voice notes, "the video won't play on iPhone", a 2 GB upload over mobile data, recordings from the browser's microphone, "the server froze while converting a video", videos that start only after fully downloading, location data inside phone videos.
- **Skip when:** a video platform handles it end to end (Mux, Cloudflare Stream, Bunny Stream, YouTube unlisted); store their asset id and use their signed playback. Upload basics (presigned URLs, `Files` row, type by bytes): `backend/files/uploads.md`; poster images: `backend/files/image-thumbnails.md`.
- **Decision:** media goes straight to private object storage (multipart presigned parts for large files), then a job probes it with `ffprobe`, rejects anything outside the allow-lists (container, codec, duration, resolution, size), and transcodes with `ffmpeg` (demuxer forced from the allow-list, metadata stripped, time and size capped) into one playback format: H.264/AAC MP4 with `+faststart` for video, AAC `.m4a` for audio; playback is a signed URL served by storage with range requests, never streamed through the app. Limits and formats are defaults when the project has none; the owner's limits and an existing media service win. Allow-listed demuxers, capped processing and private tenant-scoped storage are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Short clips and voice notes: probe, transcode to one format, signed playback |
| Standard | Real users on phones: multipart upload, poster frame, progress, limits per plan, cleanup |
| Advanced | Long videos or many viewers: HLS renditions, CDN with signed tokens, dedicated media workers |

## Rules

### Minimum — always, never cut

- Bytes never pass through the app process: the client uploads to storage with presigned URLs; the app signs and records.
- Allow-lists checked by `ffprobe -format_whitelist mov,matroska,mp3,ogg,wav` (so a playlist is refused before it opens anything) on the stored object before any transcode: `format_name` in `mov,mp4,m4a,3gp,3g2,mj2` / `matroska,webm` / `mp3` / `ogg` / `wav`; video codec in `h264, hevc, vp8, vp9, av1`; audio in `aac, mp3, opus, vorbis, pcm_s16le`; at most one video stream; width × height ≤ 3840 × 2160; duration ≤ the purpose's limit (default 10 minutes video, 5 minutes voice note).
- `ffmpeg` runs with the demuxer forced (`-f mov` / `-f matroska` / …) from the probe, never auto-detected, so a playlist or `concat` file can never make it read other files or URLs; plus `-nostdin`, `-t <limit>`, `-fs <max output bytes>`, a process timeout and `execFile` with an argument array.
- Output: video `libx264 -preset veryfast -crf 23`, at most 720p (`scale=-2:'min(720,ih)'`), `aac 128k`, `-movflags +faststart`; audio `aac 96k` `.m4a`. `-map_metadata -1` removes GPS and device data.
- The `Files` row stays `Processing` until the output exists; playback uses only the output key, never the original.

### Standard — adds

- Files over 100 MB use multipart upload: parts of 8–16 MB (S3 minimum 5 MiB except the last, at most 10,000 parts), each part URL signed separately, completion verified against the declared size; incomplete multipart uploads are aborted after 24 hours by a bucket lifecycle rule or a cleanup job.
- A poster frame at 1 s is generated with the transcode and stored next to it (`backend/files/image-thumbnails.md`).
- Transcodes run on a media queue with concurrency 1 per 2 vCPU, `nice`, and the queue's job expiry set above the longest allowed transcode; free disk for input plus output is checked before starting.
- Progress for long transcodes comes from `-progress pipe:1` (`out_time_us`) and is written to the operation row every 5 s (`backend/api/long-running-operations.md`).
- Storage per tenant counts original plus outputs against the quota (`backend/reliability/quotas-soft-limits.md`); originals are deleted after a successful transcode unless the purpose needs them.

### Advanced — adds

- HLS (`-hls_time 6`, 360p/720p/1080p renditions) for videos longer than ~10 minutes, served through a CDN with signed tokens.
- Media workers on their own server; per-tenant fairness on the media queue (`backend/reliability/tenant-fairness-noisy-neighbour.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| iPhone `.mov` with HEVC video and a rotation flag | Accepted (`mov` + `hevc`); transcoded to H.264 720p, rotation applied by `ffmpeg`'s default autorotate; plays on Android and older browsers |
| Chrome voice note `audio/webm;codecs=opus` whose header has no duration | `ffprobe` reports duration `N/A`; the `-t 300` cap on the transcode bounds it, and the output's probed duration is stored |
| File named `.mp4` that is an HLS playlist pointing at `file:///etc/passwd` or an internal URL | No detected media type at `complete` → `400 FILE_NOT_ALLOWED`; otherwise `ffprobe -format_whitelist` refuses the `hls` demuxer before any URL or file is opened, the probe fails and the row ends `Failed` with `MEDIA_UNREADABLE`; `ffmpeg` never runs on it |
| Declared 16384 × 16384 video, or 6 hours long | Rejected after `ffprobe`: `VIDEO_TOO_LARGE` / `MEDIA_TOO_LONG` on the row, shown to the uploader; never transcoded |
| 2 GB upload on a mobile connection that drops at 70% | Parts already uploaded stay; the client lists them and resumes the rest; an upload never completed is aborted after 24 h |
| `ffmpeg` hangs on a corrupt file | Killed at the process timeout; the row becomes `Failed` with `MEDIA_UNREADABLE`; no retry loop beyond 2 attempts |
| Attacker: requests the playback URL for another tenant's video id | Row loaded with the tenant filter → `404 FILE_NOT_FOUND`; no signed URL issued |
| Browser seeks to minute 8 of a 10-minute video | Storage answers `206 Partial Content` for the range; `+faststart` puts the index at the front so playback starts before the download ends |
| Data at 100×: 500 uploads/day of 300 MB | 150 GB/day straight to storage; transcode queue drains at fixed concurrency on media workers; queue wait alerted; the app servers' CPU and bandwidth unaffected |
| Twice / parallel: the transcode job delivered twice | Output key is deterministic per `FileId`; the finishing update is conditional on `Status = 'Processing'`, so one result is recorded and a second run only overwrites identical output |

## Example — Standard, Bun + ffmpeg

```ts
const Run = promisify(execFile)
const Demuxers: Record<string, string> = { "mov,mp4,m4a,3gp,3g2,mj2": "mov", "matroska,webm": "matroska", mp3: "mp3", ogg: "ogg", wav: "wav" }
const VideoCodecs = new Set(["h264", "hevc", "vp8", "vp9", "av1"])
const AudioCodecs = new Set(["aac", "mp3", "opus", "vorbis", "pcm_s16le"])

export async function ProbeMedia(Path: string, MaxSeconds: number) {
  const { stdout } = await Run("ffprobe", ["-v", "error", "-format_whitelist", "mov,matroska,mp3,ogg,wav", "-print_format", "json", "-show_format", "-show_streams", Path], { timeout: 30_000, maxBuffer: 1_000_000 })
  const Info = FfprobeSchema.parse(JSON.parse(stdout))
  const Demuxer = Demuxers[Info.format.format_name]
  if (!Demuxer) throw new AppError("FILE_NOT_ALLOWED", 400)
  const Video = Info.streams.filter((S) => S.codec_type === "video" && S.disposition?.attached_pic !== 1)
  const Audio = Info.streams.filter((S) => S.codec_type === "audio")
  if (Video.length > 1 || (Video[0] && !VideoCodecs.has(Video[0].codec_name)) || Audio.some((S) => !AudioCodecs.has(S.codec_name))) throw new AppError("FILE_NOT_ALLOWED", 400)
  if (Video[0] && (Video[0].width ?? 0) * (Video[0].height ?? 0) > 3840 * 2160) throw new AppError("VIDEO_TOO_LARGE", 400)
  const Duration = Number(Info.format.duration)
  if (Number.isFinite(Duration) && Duration > MaxSeconds) throw new AppError("MEDIA_TOO_LONG", 400)
  return { Demuxer, HasVideo: Video.length === 1 }
}

export const TranscodeArgs = (Input: string, Output: string, Demuxer: string, HasVideo: boolean, MaxSeconds: number) => [
  "-nostdin", "-v", "error", "-f", Demuxer, "-i", Input, "-t", String(MaxSeconds), "-map_metadata", "-1", "-fs", String(500 * 1024 * 1024),
  ...(HasVideo
    ? ["-map", "0:v:0", "-map", "0:a:0?", "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-vf", "scale=-2:'min(720,ih)'", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart"]
    : ["-map", "0:a:0", "-vn", "-c:a", "aac", "-b:a", "96k"]),
  "-y", Output,
]
```

The job downloads the object to a temp directory, runs `ProbeMedia`, then `Run("ffmpeg", TranscodeArgs(…), { timeout: MaxSeconds * 4_000 })`, uploads the output to `tenants/<TenantId>/<Purpose>/<FileId>/play.mp4` (or `.m4a`), and sets `Ready` with `UPDATE … WHERE "Status" = 'Processing'`. The `AppError`s are written to the row as the reason, not retried. `0:a:0?` keeps silent videos valid. Run with ffmpeg 6.1: a 1080×1920 iPhone-style clip came out H.264 406×720, and `-format_whitelist` made `ffprobe` refuse an HLS playlist with `Format not on whitelist` while WebM and MP4 passed. `ffmpeg` and `ffprobe` come from the distribution and are kept patched; they parse hostile input.

Other stacks: Mux / Cloudflare Stream direct uploads with signed playback when the owner prefers a service; Laravel `pbmedia/laravel-ffmpeg` with the same allow-lists.

## Verify

- [ ] `[M]` An iPhone HEVC `.mov` and a Chrome WebM voice note both become files that play in Safari and Chrome.
- [ ] `[M]` An HLS playlist renamed to `.mp4` is rejected before `ffmpeg` runs.
- [ ] `[M]` `ffprobe` on an output shows no `location` or device tags.
- [ ] `[S]` Killing the network mid-upload and resuming completes the multipart upload without re-sending finished parts.
- [ ] `[S]` Seeking in a 10-minute video returns `206` from storage and starts playback within 2 s.
- [ ] `[A]` A 30-minute video plays as HLS with signed CDN tokens; an expired token gets `403` from the CDN.

## Pitfalls

- **Serving the original upload** → HEVC and WebM fail on some devices, GPS leaks → one transcoded output.
- **Letting `ffmpeg` guess the input format** → playlists and `concat` files read local files or internal URLs → forced demuxer from the allow-list.
- **Streaming video through the Node process** → event loop and bandwidth saturated → signed storage URLs with range support.

## Related

`backend/files/uploads.md` · `backend/files/image-thumbnails.md` · `backend/files/signed-urls-storage.md` · `security/file-upload-attacks.md` · `backend/reliability/quotas-soft-limits.md` · `backend/api/file-downloads.md`
