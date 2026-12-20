# SYNCTHEATER — Phase 20: Universal Media Compatibility Architecture & Feasibility Investigation

**Date:** December 15, 2026  
**Scope:** Strictly read-only architecture and feasibility investigation. No source code, schema, dependency, or deployment changes were made.

---

## 1. Existing Media Architecture Assessment

SYNCTHEATER uses a Next.js 14 frontend (`frontend/`), Node.js/Express/Socket.IO backend (`backend/`), PostgreSQL (`backend/src/repositories/`), and LiveKit WebRTC (`backend/src/modules/livekit/`). The verified Google Drive playback pipeline operates as follows:

1. **Google Picker Selection:** `ChangeVideoModal.tsx` (`handleBrowseGoogleDrive`) fetches a short-lived `drive.file` access token via `GET /api/auth/google-drive/picker-token` (`drive.oauth.controller.ts`) and opens `openGoogleDriveVideoPicker` (`frontend/src/lib/googlePicker.ts`), filtering to `video/mp4`, `video/webm`, `video/ogg`, `video/quicktime`, `video/x-matroska`.
2. **Backend File Validation:** `POST /api/video/drive/validate` (`video.controller.ts`) invokes `googleDriveApiMediaProvider.getMetadata(userId, fileId)` (`drive.api.provider.ts`), verifying `mimeType.startsWith('video/')` and `capabilities.canDownload === true`.
3. **Room Source Persistence:** `CHANGE_VIDEO` (`playback.handler.ts`) resolves the URL via `videoService.resolveUrl` (`video.service.ts`), persists `currentProvider: 'GOOGLE_DRIVE'`, `currentVideoId`, and `currentVideoUrl` in `rooms` via `db.updateRoom`, and broadcasts `SYNC_STATE` (`stateManager.getSnapshot`).
4. **Scoped Playback Token:** `VideoPlayer.tsx` requests `POST /api/video/drive/:roomSlug/:fileId/playback-token` (`authenticate`, `requireEligibleConsent`, `playbackTokenRateLimiter`, `createDrivePlaybackTokenHandler` in `drive.stream.controller.ts`), receiving a 600-second HMAC-SHA256 `?mt=` token (`drive.crypto.ts`).
5. **Frontend Native Video Element:** `VideoPlayer.tsx` constructs `<video src="${API_URL}/api/video/drive/${roomSlug}/${fileId}?mt=${mediaToken}" preload="metadata" playsInline />`.
6. **Backend Media Proxy & HTTP Range Streaming:** `GET /api/video/drive/:roomSlug/:fileId` (`authenticateDriveMediaRequest`, `driveStreamRateLimiter` [120 req/60s], `createDriveStreamHandler`) re-verifies room membership, pinned file ID, consent eligibility (`requireEligibleConsent` / `isAccountRestrictedForConsent`), `parseByteRangeHeader` (`drive.provider.ts`), and `DriveStreamConcurrencyTracker` (`drive.limits.ts`: 3 streams/user, 25 streams/room). `GoogleDriveApiMediaProvider.openMediaStream` fetches `drive/v3/files/{fileId}?alt=media&supportsAllDrives=true` with `Range: bytes=start-end`, and `pipeDriveStreamToResponse` pipes `Readable.fromWeb(res.body)` verbatim with `200`/`206`, `Content-Type`, `Content-Length`, `Accept-Ranges`, `Content-Range`, and `Cache-Control: private, no-store, max-age=0`.
7. **Synchronized Playback:** `VideoPlayer.tsx` runs a 1000ms sync loop (`getAuthoritativePosition`, bounded hard-seek `> 2.5s` with 3.5s post-seek cooldown and buffering guards) and monitors `webkitAudioDecodedByteCount`, `mozHasAudio`, and `audioTracks.length` for silent playback.

---

## 2. Confirmed E-AC-3 Failure Analysis

| Property | Failing Video A | Failing Video B | Working Video |
| :--- | :--- | :--- | :--- |
| **Container** | Matroska (MKV) | Matroska (MKV) | Matroska (MKV) |
| **Video Codec** | H.264 / AVC High Profile, 1280×720, 24 FPS | H.264 / AVC High Profile, 1280×528, 24 FPS | H.264 / AVC Main Profile, 1280×534, 24 FPS |
| **Audio Codec** | E-AC-3, 5.1 surround, 48 kHz | E-AC-3, 5.1 surround, 48 kHz | AAC-LC, Stereo, 48 kHz |
| **Audio Tracks** | 2 tracks (Hindi, Tamil) | 1 track (Hindi) | 1 track (Bengali) |
| **Chrome Behavior** | Video plays; audio silent (plays in VLC) | Video plays (`D3D11VideoDecoder`); audio silent | Video & audio both play |

**Chrome Media Internals Evidence (Video B):**
- `FFmpegDemuxer failed to create a valid/supported audio decoder configuration`
- `FFmpegDemuxer: skipping invalid or unsupported audio track`
- Video decoder succeeded with `D3D11VideoDecoder`.

**Conclusions:**
1. Both working and failing files use MKV + H.264; the decisive difference is **E-AC-3 5.1 vs. AAC-LC Stereo**.
2. Multi-track audio is **not** the sole cause (Failing Video B has 1 track).
3. Standard Chrome/Chromium builds strip proprietary Dolby software decoders (AC-3/E-AC-3) from their bundled `FFmpegDemuxer` due to licensing, and platform OS decoder pass-through (`MediaFoundationAudioDecoder` on Windows / `AudioToolbox` on macOS) is disabled or unsupported for this stream in standard Chrome.

---

## 3. Media Compatibility Matrix

| Format / Codec | Chrome / Edge (Chromium) | Firefox | Safari (macOS/iOS) | OS / Hardware Dependency | Needs Remux? | Audio-Only Transcode? | Full Video Transcode? |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Containers** | | | | | | | |
| MP4 (`.mp4`, `.m4v`) | Full (web codecs) | Full | Full | None | No | Only if audio unsupported | Only if video unsupported |
| WebM (`.webm`) | Full (VP8/VP9/AV1 + Opus/Vorbis) | Full | Partial (Safari 14.1+ VP9/Opus; iOS caveats) | Minimal | Rarely | Rarely | Rarely |
| MKV (`.mkv`) | Partial (`FFmpegDemuxer` desktop; unsupported on iOS Safari / MSE) | Limited / No native MKV | **Unsupported** | High (fails iOS/Safari) | **Yes** -> MP4/fMP4/HLS for universal playback | If audio is AC-3/E-AC-3/DTS | Only if video codec unsupported |
| MOV (`.mov`) | Partial (H.264+AAC often works; ProRes/PCM fails) | Limited | Full (Apple ecosystem) | High | Often -> MP4 | If PCM/ALAC | If ProRes/HEVC unsupported |
| AVI / OGG | AVI unsupported; OGG (Theora/Vorbis) legacy | AVI unsupported; OGG partial | AVI unsupported; OGG unsupported | High | **Yes** (AVI -> MP4/HLS) | If MP3/AC-3 in AVI | Often (DivX/Xvid/MPEG-4 Pt 2) |
| **Video Codecs** | | | | | | | |
| H.264 / AVC | Universal | Universal | Universal | HW decode widespread | No (in MP4/HLS) | N/A | **No** |
| H.265 / HEVC | Partial (Chrome 107+ HW decode only; Edge with HEVC extension) | **Unsupported** (desktop Linux/Windows largely unsupported) | Full (Apple HW) | **High** (requires GPU/OS license) | N/A | N/A | **Yes** for Firefox & non-HW clients |
| VP8 / VP9 | Universal | Universal | Safari 14.1+ (VP9) | HW varies | Best in WebM/MP4 | N/A | Rarely (Safari legacy) |
| AV1 | Modern desktop/Android | Modern desktop | Safari 17+ / A17 Pro+ | HW on newer GPUs | Best in MP4/WebM | N/A | Fallback for older devices |
| MPEG-4 Part 2 (DivX/Xvid) | **Unsupported** | **Unsupported** | **Unsupported** | None | Remux insufficient | Insufficient | **Yes** -> H.264 |
| **Audio Codecs** | | | | | | | |
| AAC-LC / HE-AAC | Universal | Universal | Universal | None | No | **No (Target format)** | No |
| MP3 / Opus / Vorbis | Universal (MP3/Opus); Vorbis desktop | Universal | MP3/Opus (CAF/WebM/MP4); Vorbis unsupported | Minimal | Opus in MP4/WebM/HLS | Vorbis -> AAC for Safari | No |
| AC-3 / E-AC-3 | **Unsupported** in standard Chrome | **Unsupported** | Safari macOS/iOS (AudioToolbox) | OS decoder dependent | Remuxing **cannot** fix | **Yes** -> AAC-LC | **No** (copy video) |
| DTS / DTS-HD / TrueHD | **Unsupported** | **Unsupported** | **Unsupported** | No browser support | Remuxing **cannot** fix | **Yes** -> AAC-LC | **No** (copy video) |
| FLAC / PCM / ALAC | FLAC in MP4/WebM; PCM/ALAC limited | FLAC supported; ALAC limited | ALAC/PCM supported; FLAC partial | Container-dependent | Sometimes (FLAC->MP4) | **Yes** (PCM/ALAC -> AAC for web) | **No** |

---

## 4. Native Playback Limitations

- **`HTMLMediaElement.canPlayType()`** only evaluates the MIME + codec string passed to it; if a file is loaded by URL or has an `mkv` / `video/mp4` container without an accurate codec string in Drive metadata (Drive v3 `files.get` returns `mimeType` only, not inner codec strings), `canPlayType()` cannot predict inner E-AC-3 or HEVC failure.
- **Silent Failure Mode:** Browsers fire `loadedmetadata`, `canplay`, and `playing` with `video.error === null` when video decodes and audio is dropped.
- **Reliable Detection Requires:**
  1. Server-side header/metadata probing (`ffprobe` on initial byte range / moov / EBML header), **and**
  2. Client-side runtime telemetry (`webkitAudioDecodedByteCount`, `mozHasAudio`, `audioTracks`).

---

## 5. Evaluation of Potential Solutions

| Approach | Summary | Verdict for SYNCTHEATER |
| :--- | :--- | :--- |
| **A. Native Browser Playback** | Direct `?alt=media` Range proxy when container + video + audio are natively supported. | **Keep as Fast Path (Tier 1)** — zero CPU cost, instant start, lossless original quality. |
| **B. Google Drive Preview Fallback** | Embedded `drive.google.com/file/d/{id}/preview` iframe using Google's transcoded stream. | **Keep as Emergency Fallback Only** — cannot be synchronized via Socket.IO, blocks host pause/seek/Emergency Pause, and depends on Google third-party cookies/permissions. |
| **C. Audio-Only Transcoding (`-c:v copy -c:a aac`)** | Remuxes container to fMP4/HLS/MP4 while copying original H.264 bitstream untouched and transcoding E-AC-3/DTS/TrueHD -> AAC-LC. | **Primary Compatibility Solution (Tier 2/3)** — 100% original video quality, 10–30× faster than video transcode, low CPU, solves E-AC-3/MKV across all browsers. |
| **D. Container Remuxing (`-c:v copy -c:a copy`)** | Repackages MKV/MOV (with H.264 + AAC) into MP4/fMP4/HLS without re-encoding either stream. | **Use When Only Container Is Unsupported (Tier 2)** — near-zero CPU, instant for Safari/iOS MKV files with AAC audio. |
| **E. Full Video Transcoding (`libx264` + `aac`)** | Re-encodes HEVC / MPEG-4 Part 2 / AV1 -> H.264 + AAC. | **Last-Resort Fallback (Tier 4)** — high CPU/RAM cost, quality loss, requires dedicated worker + queue. |
| **F. Browser-Side FFmpeg/WASM** | Runs `ffmpeg.wasm` in Web Worker. | **Not Recommended** — 2–4 GB browser RAM limits, `SharedArrayBuffer` COOP/COEP header conflicts with YouTube/Drive iframes, poor mobile battery/CPU, slow multi-GB startup. |

---

## 6. Google Drive Integration, Streaming & Seeking Architecture

### Critical Question Answered
**Can SYNCTHEATER generate a browser-compatible audio rendition while preserving efficient seeking and synchronized playback without permanently storing the original video?**  
**Yes.** By streaming the Google Drive file directly into FFmpeg over an authenticated local HTTP/pipe input (or Range-buffered temp scratch) and outputting **HLS (`hls.js`, already installed in `frontend/package.json` v1.5.17!) with fragmented MP4 (`fMP4`) segments** or a progressive fragmented MP4 stream to **ephemeral object storage / bounded temp cache**, SYNCTHEATER can:
1. Avoid permanently storing the original multi-GB Drive file (delete temp/output on TTL expiry or room closure).
2. Preserve instant random-access seeking via HLS segment playlists (`.m3u8` + `.m4s` byte/segment requests) without waiting for the entire movie to finish downloading before playback starts.
3. Serve all room participants from **one shared rendition per `(roomId, fileId)`** rather than running N FFmpeg processes for N viewers.

---

## 7. Multiple Audio Tracks & Language Selection

- **Metadata Extraction:** `ffprobe` extracts each audio stream's `index`, `codec_name`, `channels`, `channel_layout`, `tags.language` (e.g., `hin`, `tam`, `ben`, `eng`), and `tags.title`.
- **When Native Multi-Track Works (e.g., Safari/Edge with supported codecs):** Expose `video.audioTracks` switcher UI.
- **When Transcoding / Remuxing (HLS):** Generate **separate audio-only HLS rendition groups (`#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",LANGUAGE="hin",NAME="Hindi"`)** per audio stream (on-demand or all audio tracks in `-map 0:a` transcoded to AAC-LC Stereo `2ch` 192 kbps with `-ac 2` downmix from 5.1, preserving language metadata `-metadata:s:a:N language=...`), allowing `hls.js` (`hls.audioTrack = idx`) to switch languages seamlessly during playback without reloading video segments!
- **Channel Downmix Policy:** Downmix 5.1 E-AC-3 -> Stereo AAC-LC (`-ac 2 -b:a 192k`) by default for universal browser/headphone compatibility (or preserve 5.1 AAC only if needed, though Stereo downmix avoids browser multichannel mapping quirks).

---

## 8. Synchronization Implications

- **HLS (`hls.js`) is Already Integrated in `VideoPlayer.tsx`:** `VideoPlayer.tsx` already attaches `Hls` to `videoElementRef.current` for `provider === 'HLS'` and runs the exact same 1000ms sync loop (`video.currentTime`, `video.play()`, `video.pause()`, `video.playbackRate`).
- **Key Sync Requirements for HLS/fMP4 Renditions:**
  - Use **VOD / `EVENT`-to-`VOD` playlists** with consistent `#EXT-X-TARGETDURATION` (e.g., `4s` or `6s`) and keyframe-aligned video segments (`-c:v copy` splits at source keyframes) so `video.currentTime = targetPos` seeks accurately across all participants.
  - Ensure audio transcoding uses `-async 1` / `aresample=async=1:first_pts=0` and preserves original container PTS timestamps (`-copyts` or aligned `start_time`) so audio/video stay in sync with `currentPosition` across play, pause, seek, and reconnection.

---

## 9. Security, Privacy & Consent

Any media-processing pipeline must preserve SYNCTHEATER's Phase 18B / 19.2 protections:
- **Authorization:** Rendition generation and segment/playlist requests (`GET /api/video/drive/:roomSlug/:fileId/rendition/*`) **must** enforce `authenticateDriveMediaRequest` (`?mt=` HMAC-SHA256) + room membership + `isAccountRestrictedForConsent` (fail-closed `503` on DB error, `403` on `WITHDRAWN`/`UNVERIFIED`/`PENDING_GUARDIAN`).
- **Cache Isolation:** Key temporary renditions by `(roomId, fileId, trackConfigHash)` or strict server-side authorization lookup — **never** serve unauthenticated public S3/R2 URLs; always proxy or issue short-lived, room-scoped signed URLs after consent & membership checks.
- **Input & Process Isolation:** Validate `fileId` strictly (`isValidDriveFileId`), never pass user-controlled strings to shell commands (`execFile` / `spawn` with `shell: false` and explicit argument arrays), enforce FFmpeg memory/CPU/time limits (`ulimit` / container limits), and sanitize filenames to prevent path traversal.
- **Consent Withdrawal & Cleanup:** Delete temporary renditions immediately on room closure (`endRoom`), video change (`CHANGE_VIDEO`), host Drive disconnect, or guardian consent withdrawal (`withdrawGuardianConsent`), plus a background TTL sweeper.

---

## 10. Infrastructure & Cost Feasibility

### Grounded Platform Facts vs. Estimates
1. **Verified Repository Config:** `backend/package.json` runs Node/Express/TypeScript; no `Dockerfile`, `nixpacks.toml`, or `ffmpeg` binary is currently configured in the repo.
2. **Verified Railway Platform Capabilities:** Railway Hobby/Pro provides up to 100 GB *ephemeral* container disk (Free tier: 1 GB), wiped on redeploy/restart; exceeding RAM triggers OOM `Exit Code 137`; FFmpeg requires `nixpacks.toml` (`nixPkgs = ["...", "ffmpeg"]`), Railpack apt config, or a `Dockerfile`.
3. **Unknown Deployment Settings:** Current Railway service RAM/vCPU tier and plan are not visible in the repository.
4. **Resource Estimates (Clearly Marked Assumptions):**
   - **Audio-only transcode (`-c:v copy -c:a aac`):** ~0.15–0.35 vCPU core, ~80–150 MB RAM per active job; a 2-hour 1080p MKV (~3 GB) audio-only transcode typically completes in ~30–90 seconds.
   - **Full video transcode (`libx264`):** ~2–4+ vCPU cores, ~500 MB–1.5 GB RAM; real-time or slower on small containers — unsuitable on the main API container.

### Deployment Architecture Comparison
| Option | Pros | Cons / Risks | Cost Profile |
| :--- | :--- | :--- | :--- |
| **1. Same Railway Backend Container** | Zero extra service orchestration | CPU/RAM spikes from FFmpeg can starve Socket.IO sync & REST APIs or cause OOM (`137`) | Lowest upfront, highest stability risk |
| **2. Dedicated Media-Processing Worker (Recommended)** | Isolates FFmpeg CPU/RAM/OOM from Socket.IO gateway; scales independently; shares ephemeral volume or S3/R2 object storage | Requires job queue (e.g., Redis/BullMQ or DB job table) + worker service | Moderate, predictable (Hobby/Pro worker + R2/S3) |
| **3. External Managed Transcoding (Mux / Cloudflare Stream / AWS MediaConvert)** | Zero FFmpeg maintenance, global CDN | High per-minute cost, third-party storage of private user Drive videos (privacy/OAuth policy friction) | Highest recurring cost + privacy complexity |

---

## 11. Licensing Assessment

- **LGPL vs. GPL:** Base FFmpeg is **LGPL v2.1+**. Compiling with `--enable-gpl` and `libx264` switches the FFmpeg binary to **GPL v2+**.
- **Server-Side Execution:** Running FFmpeg strictly on SYNCTHEATER's backend servers (not distributing the binary to users) generally does not trigger GPL distribution copyleft, though LGPL builds (without `libx264` for Tier 2/3 audio-only `aac` + `-c:v copy` remuxing!) avoid GPL entirely.
- **Patent Considerations:** H.264/AAC encoding/decoding patents are separate from open-source copyright; **Cisco OpenH264** provides a patent-indemnified H.264 option if needed, while audio-only AAC + `-c:v copy` avoids H.264 re-encoding altogether. *(Requires qualified legal review for commercial/paid tiers.)*

---

## 12. Recommended Target Architecture (Layered Tiered Pipeline)

```mermaid
flowchart TD
    A["Host selects Drive Video via Picker"] --> B["Backend validates metadata & streams header probe (ffprobe)"]
    B --> C{"Native Browser Compatible?\n(MP4/WebM + H.264/VP9/AV1 + AAC/Opus/MP3)"}
    C -- Yes --> D["Tier 1: Native Range Proxy\n(GET /api/video/drive/:slug/:id?mt=...)"]
    C -- No --> E{"Video Codec Compatible?\n(e.g., H.264 in MKV/MOV)"}
    E -- Yes --> F{"Audio Codec Compatible?\n(e.g., AAC in MKV)"}
    F -- Yes --> G["Tier 2: Container Remux Only\n(-c:v copy -c:a copy -> fMP4/HLS)"]
    F -- No --> H["Tier 3: Audio-Only Transcode\n(-c:v copy -c:a aac -ac 2 -> fMP4/HLS + Multi-Audio)"]
    E -- No --> I["Tier 4: Full Video+Audio Transcode\n(Dedicated Worker -> H.264 + AAC HLS) or Drive Preview Fallback"]
    G --> J["Ephemeral Authorized HLS Cache\n(Room-Scoped + Consent-Gated)"]
    H --> J
    I --> J
    D --> K["VideoPlayer.tsx (1000ms Sync Loop)"]
    J --> K
```

### Architecture & API Recommendations
- **Probe Service (`MediaProbeService`):** Reads initial/tail byte ranges via `GoogleDriveApiMediaProvider` into `ffprobe` (`-show_format -show_streams -of json`) to detect container, video codec, and all audio streams (codec, channels, language).
- **Compatibility Resolver:** Combines `ffprobe` stream info with client capability hints (`canPlayType` / browser family) to pick Tier 1, 2, 3, or 4.
- **Endpoints:**
  - `GET /api/video/drive/:roomSlug/:fileId/media-info` — returns detected tracks, languages, compatibility tier, and rendition job status.
  - `POST /api/video/drive/:roomSlug/:fileId/rendition` — triggers on-demand Tier 2/3/4 processing on the dedicated worker (host/mod + `requireEligibleConsent`).
  - `GET /api/video/drive/:roomSlug/:fileId/rendition/master.m3u8` & `seg_*` — streams authorized HLS segments using existing `?mt=` + `requireEligibleConsent` checks.

---

## 13. Phased Development Roadmap

1. **Stage 1 — Media Compatibility Detection (`ffprobe` Header Probing + Telemetry):**
   - *Deliverables:* Backend `ffprobe` range-probe service, `media-info` endpoint, client capability reporting.
   - *Dependencies:* `ffprobe` binary in worker/container; *Risks:* `moov` atom at end of large MP4 requiring tail Range read.
2. **Stage 2 — Audio Track Management (Metadata & UI Selector):**
   - *Deliverables:* Track metadata API (`language`, `channels`, `codec`), `VideoPlayer` audio track selector UI (native `audioTracks` + `hls.js` `audioTrack`).
   - *Dependencies:* Stage 1.
3. **Stage 3 — Container Remuxing (MKV/MOV H.264+AAC -> fMP4/HLS):**
   - *Deliverables:* `-c:v copy -c:a copy` HLS/fMP4 packager for Safari/iOS & MKV compatibility.
   - *Dependencies:* Stage 1, ephemeral storage/R2.
4. **Stage 4 — Audio Compatibility Processing (E-AC-3/DTS/TrueHD -> AAC-LC):**
   - *Deliverables:* Dedicated worker job running `ffmpeg -c:v copy -c:a aac -ac 2` producing multi-language HLS audio renditions (solves the confirmed E-AC-3 failure).
   - *Dependencies:* Stages 1–3, job queue (Redis/PostgreSQL), worker service.
5. **Stage 5 — Advanced Streaming & Seeking Optimization:**
   - *Deliverables:* Progressive HLS segment availability while transcoding (`EVENT` -> `VOD`), keyframe-aligned seeking verification.
6. **Stage 6 — Full Video Transcoding Fallback (HEVC/DivX/AVI -> H.264+AAC):**
   - *Deliverables:* Opt-in/quota-bounded `libx264` or OpenH264 worker pipeline for unsupported video codecs.
7. **Stage 7 — Optimization, Caching & Cost Controls:**
   - *Deliverables:* Room/file TTL cleanup, per-room/user transcode quotas, OOM/timeout guards, and observability.

---

## 14. Unresolved Technical Questions

1. Will Railway deploy a separate worker service + Cloudflare R2/S3 for ephemeral HLS segment storage, or use a persistent Railway Volume?
2. What is the maximum acceptable wait time (e.g., 5–15 seconds for initial HLS segments) and maximum file size/duration allowed for on-demand transcoding?
3. Should 5.1 surround audio always downmix to Stereo AAC-LC (`-ac 2`) for consistent browser volume, or optionally offer 5.1 AAC?

---

## 15. Final Recommendation

Adopt a **4-Tier Layered Compatibility Architecture** centered on **Tier 1 (Native Range Proxy)** for already-compatible files and **Tier 2/3 (Container Remux + Audio-Only AAC-LC Transcode to HLS/fMP4 on an isolated worker)** for incompatible audio/containers like `MKV + H.264 + E-AC-3 5.1`. This solves the confirmed Chrome `FFmpegDemuxer` E-AC-3 failure with **100% original video quality**, **minimal CPU/cost**, **multi-language audio track switching via `hls.js`**, **preserved seeking and 1000ms Socket.IO synchronization**, and **full preservation of SYNCTHEATER's OAuth, `?mt=`, and Phase 18B/19.2 consent protections**.
