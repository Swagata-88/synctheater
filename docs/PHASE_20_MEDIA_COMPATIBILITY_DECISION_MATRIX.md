# SYNCTHEATER — Phase 20: Media Compatibility Decision Matrix

**Date:** December 15, 2026  
**Companion Document:** `docs/PHASE_20_MEDIA_COMPATIBILITY_ARCHITECTURE.md`

---

## 1. Solution Comparison Matrix

| Solution | Compatibility | Video Quality Preservation | Audio Quality | Processing Cost | Implementation Complexity | Streaming Performance | Synchronization Reliability | Security Implications |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **A. Native Browser Playback (Current Tier 1)** | Medium (fails on MKV+E-AC-3, DTS, HEVC on Firefox, AVI) | **100% Lossless** (original bitstream) | **100% Lossless** (when supported; silent when unsupported) | **Zero** (pass-through proxy) | **Low** (already implemented) | **Fastest** (direct Range streaming) | **High** (1000ms sync + Range seek) | **Strong** (HMAC `?mt=`, consent & room checks) |
| **B. Google Drive Preview Fallback** | High (Google transcodes most formats) | Medium (Google re-encodes & adaptive caps) | Good (Google AAC transcode) | **Zero** (Google-hosted) | **Low** (already implemented) | Good (Google CDN) | **Poor / None** (iframe sandbox blocks host play/pause/seek/Emergency Pause) | Relies on Google iframe cookies & link sharing; no SYNCTHEATER sync |
| **C. Audio-Only Transcoding (`-c:v copy -c:a aac` -> HLS/fMP4)** | **High** (solves E-AC-3, AC-3, DTS, TrueHD, PCM, MKV) | **100% Lossless** (`-c:v copy`) | High (AAC-LC 192 kbps stereo downmix; preserves languages) | **Low–Moderate** (~0.2–0.35 vCPU, 10–30× faster than video encode) | **Moderate** (ffprobe + worker + HLS rendition endpoint) | **High** (progressive HLS segments + seeking) | **High** (`hls.js` + keyframe-aligned segments) | Must enforce `?mt=` / consent checks on playlists & segments + room-isolated cache |
| **D. Container Remuxing (`-c:v copy -c:a copy` -> fMP4/HLS)** | Medium (fixes MKV/MOV with H.264+AAC; **does not fix E-AC-3/DTS**) | **100% Lossless** | **100% Lossless** | **Very Low** (I/O-bound only) | **Low–Moderate** | **High** | **High** | Same as C |
| **E. Full Video Transcoding (`libx264` + `aac` -> HLS)** | **Highest** (fixes HEVC, DivX, Xvid, AVI, VP9 on legacy Safari) | Lossy (re-encoded H.264) | High (AAC-LC) | **Very High** (2–4+ vCPU, high RAM, slow startup) | **High** (queue, autoscaling worker, GPU/CPU budget) | Moderate (transcode startup delay) | **High** (once segmented) | Same as C + strict DoS/quota/timeout limits |
| **F. Browser-Side FFmpeg/WASM** | Medium–High (desktop Chrome) | Lossless if `-c:v copy` | High | **Client CPU/RAM** (zero server CPU) | **High** (COOP/COEP headers break YouTube/Drive iframes; 2–4 GB WASM RAM crash on large movies) | **Poor** (must buffer large portions in browser memory; mobile crashes) | **Low–Moderate** (stalls on slow devices) | Avoids server temp files, but impractical for multi-GB Drive videos |

---

## 2. Deployment Option Comparison (For Tier 2/3/4 Processing)

| Deployment Approach | Operational Complexity | Stability & Sync Isolation | Ephemeral Storage & Scaling | Relative Cost | Recommendation |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Existing Railway Backend Container** | Low | **Poor** — FFmpeg CPU/RAM spikes risk Socket.IO jitter and OOM (`Exit Code 137`) | Limited to single container disk (1 GB Free / 100 GB Paid) | Lowest | **Not Recommended** for production transcoding |
| **Dedicated Media Worker + Object Storage (R2/S3)** | Moderate | **High** — Socket.IO & REST APIs remain completely isolated | Scales independently; TTL auto-cleanup on R2/S3 | **Moderate & Predictable** | **Recommended** |
| **External Managed Service (Mux / Cloudflare Stream / MediaConvert)** | Low–Moderate | **High** | Managed global CDN | **Highest** per-minute cost + external copies of private Drive media | **Not Recommended** initially |

---

## 3. Recommended Decision
Combine **A (Tier 1 Native Playback)** + **D (Tier 2 Container Remux)** + **C (Tier 3 Audio-Only AAC-LC Transcode via Dedicated Worker)**, retaining **B (Drive Preview)** strictly as an emergency fallback and reserving **E (Full Video Transcode)** as an opt-in final tier.
