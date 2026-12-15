# Delivery mode redesign

Status: implemented in Issue #116 (candidate A, D1 and the cache codec fix; the operator decisions are in section 9). The text below is the design study as written before implementation, so it still mentions the deprecated aliases that the operator decided not to build. Production was not touched while preparing it.

Evidence labels used throughout:

- **Code**: read from the source in this repository (commit `4e237fa`).
- **PoC**: reproduced with a throwaway script (pure-function dispatch models and a local fake-HLS ffmpeg experiment in an offline container).
- **Measured**: taken from the operator's per-mode measurements (2026-12-15 10:07-10:40 JST, throwaway containers on the production VPS "Comet", one run per cell, one VOD long, one VOD short, one live stream).
- **Assumption**: not measured or not verified. Each one is listed again in [Open questions](#7-open-questions).

## 1. Problem

`MEDIA_DELIVERY_MODE` (`redirect|relay|relay-redirect|proxy|hybrid`) and `LIVE_DELIVERY_MODE` (`redirect|relay|relay-redirect|proxy`) mix two different things in one enum:

- the **delivery mechanism** (`redirect`, `relay`, `proxy`), and
- a **failure policy** baked into a name (`relay-redirect` is "relay, then YouTube", `hybrid` is "serve cache, else relay while downloading, else YouTube").

Because the policy lives in the mode name, it cannot be decided before the video kind (VOD or live) is known. On a resolve failure the kind is unknown, so `media-delivery.ts` redirects to YouTube if _either_ mode is `relay-redirect`, and `config.ts` rejects any pair where one side is `relay-redirect` and the other is not `redirect` or `relay-redirect` (the PR #29 rule).

The operator wants `LIVE=proxy` (self-hosted republish) while keeping the VOD fallback that production relies on (`VOD=relay-redirect`). The current validation forbids exactly that pair.

Operator preferences this design is judged against:

1. **No dead ends**: a viewer should not be left with an error when an alternative exists.
2. **Hide the origin**: avoid handing clients direct googlevideo URLs and exposing the origin server IP where reasonable.
3. **VRChat's bundled yt-dlp often fails (403) on watch URLs**, so redirect-only delivery is weak in practice.

## 2. Current model and failure points

**Code.** Dispatch lives in `resolveAndServe` (`src/media-delivery.ts`). The order of decisions is:

1. If VOD mode is `proxy` or `hybrid` and a cache file exists (fresh or stale), `sendFile` it. This happens before any resolve.
2. If both modes are `redirect`, redirect to YouTube without resolving. If both are `relay`, resolve and serve relay.
3. Otherwise resolve with yt-dlp, learn `is_live`, pick the live or VOD mode, and dispatch.

`serveRelay` redirects to a single AVC1 variant URL when one with audio exists. For VOD whose AVC1 variant is video-only (audio is a separate rendition), it hands off to an app-hosted session that muxes segments on demand (`vod-relay.ts`). Live `proxy` runs one ffmpeg republish per video (`live-relay.ts`).

### Failure points

| #   | Failure point                                                                                                                                                            | Current behavior (Code)                                                                                                                                                                                                                                                                         | Fallback available today                                              |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| F1  | Resolve fails (yt-dlp error or timeout)                                                                                                                                  | Kind unknown. YouTube 302 if either mode is `relay-redirect`, else 502. With `proxy`/`hybrid` a cache hit is served before this point.                                                                                                                                                          | Only via `relay-redirect` on either side                              |
| F2  | No HLS manifest in the resolved formats                                                                                                                                  | `relay`: 502. `relay-redirect` and `hybrid`: YouTube 302.                                                                                                                                                                                                                                       | `relay-redirect`, `hybrid`                                            |
| F3  | Relay setup fails (live ffmpeg gives no first segment within 30 s or exits during startup; VOD session preparation fails)                                                | `relay` and `proxy`: 502. `relay-redirect`/`hybrid`: YouTube 302. For `LIVE=proxy` the `serveLiveProxy` call passes no `onFailure`, so it is always 502.                                                                                                                                        | `relay-redirect`, `hybrid` for relay paths only; never for live proxy |
| F4  | VOD download fails (`proxy`)                                                                                                                                             | 502 (`failed to fetch video`). `hybrid` starts the download in the background, so a failure only logs.                                                                                                                                                                                          | None                                                                  |
| F4b | VOD `proxy` while downloading                                                                                                                                            | The request is held open with no response until the download completes (see Measured below).                                                                                                                                                                                                    | None                                                                  |
| F5  | VOD session lost mid-playback (idle TTL `LIVE_RELAY_IDLE_TTL_MS` default 300 s, size cap eviction, or a segment source returning HTTP 4xx, which tears the session down) | The in-flight segment request gets 502 (4xx case) and later `seg*.ts` requests get 404 (`ensureVodSegment` returns null). The player's playlist is stale and nothing re-creates the session. Recovery only happens if the player re-requests `/video/<id>.mp4`.                                 | None                                                                  |
| F6  | Live relay's upstream manifest URL expires                                                                                                                               | Not reproduced against YouTube (**Assumption**: URLs carry an expiry). Reproduced locally (see PoC 2): ffmpeg exits with **code 0**, writes `#EXT-X-ENDLIST`, the close handler logs it as a normal stop at info level and deletes the output directory. The player sees ENDLIST and then 404s. | None                                                                  |
| F7  | Proxy cache is stale                                                                                                                                                     | `getFreshOrStale` serves the expired file while a re-download runs, and keeps it if the refresh fails. Intentional stale-while-revalidate, not a failure.                                                                                                                                       | n/a                                                                   |
| F8  | Cached file cannot be decoded by the client                                                                                                                              | **Measured**: the proxy/hybrid cache is VP9 + Opus. The download format string (`src/ytdlp.ts`) is `bestvideo[height<=H]+bestaudio/best[height<=H]` with no codec restriction, and MediaFoundation/AVPro cannot decode VP9. Cached files are therefore not playable in VRChat as they are.      | None                                                                  |

### Structural causes

1. Mechanism and policy are one enum, so the failure policy cannot be chosen independently of the delivery mechanism.
2. The policy must be decided before the kind is known, which is why the PR #29 cross-validation exists.
3. Failures after playback has started have no recovery path (F5, F6), and F6 is reported as a clean stop.
4. The VOD cache path (`proxy`/`hybrid`) produces files the target player cannot play (F8).

## 3. Measured behavior

Single run per cell on Comet; treat all numbers as indicative, not as distributions.

| Configuration                                                          | Path                                         | Time to first playable segment                                                                                                                                        | Notes                                                                                                                                                              |
| ---------------------------------------------------------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `relay` VOD (long, 1346 s)                                             | 302 to own session; mux on demand            | resolve 21.85 s, seg0 TTFB 3.91 s, **about 25.8 s total**                                                                                                             | Sustained 33/33 segments OK, max TTFB 2.07 s                                                                                                                       |
| `relay` live                                                           | 302 to googlevideo manifest                  | resolve 10.84 s, **about 12.3 s total**                                                                                                                               | Sustained 18/18 polls OK                                                                                                                                           |
| `relay-redirect` live                                                  | same path as `relay`                         | resolve 4.87 s, **about 6.5 s total**                                                                                                                                 | The 5.97 s resolve difference against the `relay` run is the same code path, so this is resolve-time variance, not a mode effect                                   |
| `proxy` VOD short (136 s)                                              | blocking download then file                  | **48.06 s TTFB** (download wait), 26.8 MB                                                                                                                             | Range requests give 206                                                                                                                                            |
| `proxy` VOD long (1346 s)                                              | blocking download then file                  | **115.67 s TTFB**, 474.6 MB                                                                                                                                           | Range requests give 206                                                                                                                                            |
| `proxy` live                                                           | 302 to own ffmpeg republish                  | resolve 15.31 s, **about 15.4 s total** (9.8 s in an earlier standalone run)                                                                                          | First segment immediate after resolve                                                                                                                              |
| `hybrid` VOD long, first request                                       | 302 to own session; background download runs | 302 in 18.45 s, **seg0 TTFB 12.25 s (about 3x pure relay)**, about 30.8 s total                                                                                       | Sustained 33/33 OK. The background download competes for bandwidth and CPU.                                                                                        |
| `hybrid` VOD short, first request                                      | 302 straight to googlevideo manifest         | 17.74 s                                                                                                                                                               | A muxed AVC1 variant exists, so no session is created. Download finished 67 s after the first request, the next request got the cached file in 0.19 s (VP9 + Opus) |
| `hybrid` + live `redirect`                                             | 302 to YouTube                               | 7.25 s                                                                                                                                                                | Handoff only                                                                                                                                                       |
| Current production (`relay-redirect` VOD, `redirect` live, after #115) | n/a                                          | VOD suite passed: sustained 40/40, seek, tail, two-viewer contention, Range/HEAD, A/V sync. Cold resolve including cookie retry 28.5 s. Live redirect: 302 in 8.97 s. |                                                                                                                                                                    |

Additional facts:

- No bot check or `LOGIN_REQUIRED` occurred in any combination and no `media.delivery.fallback` event fired, so none of the fallback paths were exercised by the measurements.
- While a proxy download failed and retried server-side, the client request stayed open with no response for at least 7 minutes (observed during a disk-full harness incident, not an application bug). The no-response behavior itself is application-visible.

What the measurements imply:

- **Blocking VOD `proxy` is not usable for first views.** 48 s (short) and 116 s (long) of silence will exceed any plausible player timeout. **Assumption**: VRChat's player/world timeout was not measured here.
- **Cached files are not playable** until the download format is constrained to AVC1 (F8).
- **`hybrid` is the only cache mode with a usable first view**, but its first segment is about 3x slower than pure relay because of the concurrent download. Playlist refresh also calls `prefetchAll` for every entry when the VOD mode is `proxy` or `hybrid` (`src/refresh.ts`), which adds the same kind of contention. The cost of that on Comet was not measured.
- **Live: `redirect` is cheapest and fastest to hand off, `relay` adds a resolve (6.5-12.3 s) and exposes googlevideo URLs, `proxy` costs about 15 s and hides the origin.** Server CPU and egress for live proxy per viewer were not measured (**Assumption**: acceptable on Comet for a small number of concurrent streams).

## 4. Candidate designs

### Candidate A: separate mechanism from failure policy (recommended)

Configuration (env vars):

```dotenv
# mechanism per kind: redirect | relay | proxy
VOD_DELIVERY=relay
LIVE_DELIVERY=proxy
# failure policy, independent of kind: none | youtube
DELIVERY_FALLBACK=youtube
# old "hybrid": serve a cached file if present, else start a background download
VOD_BACKGROUND_CACHE=false
```

Semantics:

- `redirect`: 302 to the YouTube watch URL. No resolve when both kinds are `redirect`.
- `relay`: current `relay` behavior (single AVC1 variant 302, else a mux session for VOD, else the live manifest 302).
- `proxy` (VOD): serve the cache, else download. See the cache and codec section below. (live): ffmpeg republish, unchanged.
- `DELIVERY_FALLBACK=youtube` applies at **every** failure point that currently has a policy or a 502: F1 (resolve), F2, F3 (including live proxy), and F4 (proxy download). `none` returns 502.
- `VOD_BACKGROUND_CACHE=true` only affects VOD: serve a cache hit directly, else trigger a background download and continue with the chosen mechanism.

Because the fallback no longer depends on the kind, the PR #29 cross-validation is deleted, not relaxed.

Expressing today's production: `VOD_DELIVERY=relay LIVE_DELIVERY=redirect DELIVERY_FALLBACK=youtube`. The operator's goal: change only `LIVE_DELIVERY=proxy`.

Failure behavior (**PoC 1**, pure-function model of the proposed dispatch, target configuration `VOD=relay LIVE=proxy`):

| Failure point                  | `DELIVERY_FALLBACK=youtube`                | `DELIVERY_FALLBACK=none` |
| ------------------------------ | ------------------------------------------ | ------------------------ |
| F1 resolve failure             | YouTube 302                                | 502                      |
| F2 VOD without HLS             | YouTube 302                                | 502                      |
| F3 VOD mux session fails       | YouTube 302                                | 502                      |
| F3 live ffmpeg republish fails | YouTube 302                                | 502                      |
| success                        | VOD HLS or session 302, live republish 302 | same                     |

Migration: old variables stay as deprecated aliases (section 6). Size: medium. Risk: low, because the compatibility layer was checked exhaustively in PoC 3.

### Candidate B: ordered fallback chains

```dotenv
VOD_DELIVERY=relay,youtube
LIVE_DELIVERY=proxy,relay,youtube
```

The most expressive option: a live proxy failure could degrade to the direct googlevideo manifest before YouTube. Costs: a chain executor, a rule for the unknown-kind case (the shared tail of both chains), a new validation matrix, and a test rewrite. Only two or three combinations are likely to be used in practice. Not recommended now. The one useful idea it carries (live proxy falling back to `relay` before YouTube) is raised as an open question and can be added to A as a third `DELIVERY_FALLBACK` value without a chain executor.

### Candidate C: minimal patch

Relax the `relay-redirect` cross-validation and pass `onFailure` to the live proxy call. Smallest change (tens of lines). It keeps the mixed enum, so `VOD=relay-redirect LIVE=proxy` would work but the unknown-kind fallback would still be defined by "either side is `relay-redirect`", and `hybrid`'s hidden policy stays. It also leaves F8 and F5/F6 untouched. Not recommended as the end state, but it is the fallback plan if A is judged too large.

### Candidate D: recovery after playback has started (layer on A, selective)

D is not an alternative to A. Items are included only if harm was demonstrated:

- **D1, live relay restart on unexpected exit** (adopt): PoC 2 showed the failure; see below.
- **D2, lazy VOD session re-creation on a segment miss** (do not adopt yet): the harm (F5) is established by reading the code, but it was not reproduced and the cost of re-creating a session inside a segment request is high (cold resolve was 21.85 s measured). Needs the frequency of mid-playback idle-TTL expiry first (for example a viewer pausing longer than the 300 s default idle TTL; not measured).
- **D3, ffmpeg `-reconnect*` flags** (rejected): PoC 2 variant B stalled startup and did not help a 403.

### PoC 2 findings (live upstream expiry, local fake HLS server, offline container, ffmpeg 5.1 with production arguments)

| Variant                                                                                                      | Result                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A: production ffmpeg arguments, upstream returns 403 after 20 s                                              | ffmpeg exits with **code 0** after about 20.3 s, playlist ends with `#EXT-X-ENDLIST`. The production close handler treats code 0 as a normal stop (info log) and deletes the output directory, so the player gets ENDLIST and then 404s. |
| B: production arguments plus `-reconnect 1 -reconnect_at_eof 1 -reconnect_streamed 1 -reconnect_delay_max 5` | Startup stalled about 30 s and failed on the first segment. A 403 is not helped. The stall may come from `-reconnect_at_eof` interacting with playlist reads; the cause was not isolated.                                                |
| C: restart ffmpeg into the same output directory with a fresh URL (`append_list`)                            | The playlist resumed: ENDLIST removed, segment numbering continued, one `DISCONTINUITY` tag present before and after. How AVPro reacts to the resumed playlist was **not tested**.                                                       |

Limits: the fake server returns 403 on the playlist reload, which is **Assumption** about how YouTube behaves at expiry, and real expiry timing was not measured.

D1 design: when the live ffmpeg exits and the relay was accessed within the idle TTL, treat it as unexpected regardless of exit code. Keep the output directory, re-resolve (bypassing the resolve cache), and restart with the same arguments. Bound the retries per relay (value to be chosen). If the bound is exceeded, tear down as today. Because the production close handler currently removes the directory, D1 changes that handler.

### Cache and codec (applies to every candidate that keeps `proxy` or the background cache)

F8 means today's cache is unusable in VRChat. If the cache is kept, the download format must be constrained:

```text
-f "bestvideo[vcodec^=avc1][height<=H]+bestaudio[ext=m4a]/best[vcodec^=avc1][height<=H]"
```

- Use a strict filter, not a preference (`-S vcodec:h264`). A preference silently falls back to VP9 when no AVC1 exists and recreates F8; a strict filter turns that case into a download failure that `DELIVERY_FALLBACK` can handle.
- Add a post-download guard: probe the cached file's video codec and treat anything other than `h264` as a download failure, so a future format change cannot reintroduce F8 silently.
- Existing cache files are VP9. The cache metadata needs a format version (or the cache directory must be purged on upgrade) so stale unplayable files are not served by the cache-first path.
- Transcoding VP9 to H.264 on Comet was rejected as likely too CPU-heavy (**Assumption**, not measured).
- **Unverified**: that AVC1 + m4a is available at the configured `MEDIA_MAX_HEIGHT` (default 1080) for the videos in use, with the PO token provider and cookie setup. The relay path already depends on AVC1 variants being present (`extractHlsMasterManifestUrl`), which is mild supporting evidence only. It must be verified on Comet against the real videos before this ships; this document's PoCs could not reach the network.

### Blocking VOD `proxy`

Measured silence of 48 s and 116 s makes blocking `proxy` poor as a first-view mode. Two ways to handle it (decision in [Open questions](#7-open-questions)):

- Keep it, with a bounded wait (`VOD_PROXY_WAIT_MS`): after the wait, apply `DELIVERY_FALLBACK` or continue with relay while the download keeps running.
- Remove blocking behavior: old `proxy` for VOD maps to `VOD_DELIVERY=relay` + `VOD_BACKGROUND_CACHE=true`. This changes behavior for existing `proxy` users.

### Comparison

|                                                 | A                               | B                        | C            | D layer         |
| ----------------------------------------------- | ------------------------------- | ------------------------ | ------------ | --------------- |
| Fixes the pair rejected today                   | yes                             | yes                      | yes          | n/a             |
| Removes the root cause (mechanism/policy mixed) | yes                             | yes                      | no           | n/a             |
| Fallback for live proxy (F3)                    | yes                             | yes                      | yes          | n/a             |
| Handles unknown kind without cross-validation   | yes                             | needs a shared-tail rule | no           | n/a             |
| Surface to learn                                | 3 settings + 1 flag             | chain grammar            | unchanged    | n/a             |
| Relative size                                   | medium                          | large                    | small        | small to medium |
| Test churn                                      | medium, mostly mechanical       | high                     | low          | new tests only  |
| Evidence                                        | PoC 1, PoC 3 (zero regressions) | none (not prototyped)    | code reading | PoC 2           |

## 5. Recommendation

Adopt **A**, plus **D1**, plus the **cache codec fix**, and defer D2.

Reasoning against the operator's preferences:

- **Preference 1 (no dead ends)**: A applies one failure policy at every failure point, including live proxy and VOD proxy download, which today return 502. D1 removes a silent dead end (a live relay that dies cleanly after upstream expiry).
- **Preference 2 (hide the origin)**: `LIVE_DELIVERY=proxy` keeps clients off googlevideo for live at a measured cost of about 15.4 s start (vs 6.5-12.3 s for `relay` and about 7-9 s for the YouTube handoff). VOD `relay` still hands out googlevideo URLs when a single AVC1 variant with audio exists, and the origin is hidden only for the mux-session case. Fully hiding the origin for VOD would need `proxy` (cache) and is gated on the codec fix and the first-view problem above.
- **Preference 3 (VRChat's yt-dlp 403s on watch URLs)**: this is the reason YouTube is a weak last resort. It argues for letting live proxy degrade to `relay` before YouTube (open question).

Recommended target configuration, once D1 and live proxy testing on Comet are done: `VOD_DELIVERY=relay LIVE_DELIVERY=proxy DELIVERY_FALLBACK=youtube`.

Not recommended: B (cost without a demonstrated need), D2 and D3, blocking VOD `proxy` as a first-view mode.

## 6. Migration

### Compatibility layer (PoC 3)

`MEDIA_DELIVERY_MODE` and `LIVE_DELIVERY_MODE` remain as deprecated aliases and are translated at startup:

| Old value                    | New meaning                                                         |
| ---------------------------- | ------------------------------------------------------------------- |
| `redirect`, `relay`, `proxy` | same mechanism                                                      |
| `relay-redirect`             | `relay` with `DELIVERY_FALLBACK=youtube`                            |
| `hybrid` (VOD)               | `relay` + `VOD_BACKGROUND_CACHE=true` + `DELIVERY_FALLBACK=youtube` |

`DELIVERY_FALLBACK` is `youtube` if either old value is `relay-redirect`, or the VOD value is `hybrid`; otherwise `none`.

PoC 3 checked this translation by comparing a transcription of the old dispatch against the proposed dispatch for all 15 old pairs that pass the existing validation (of 20 possible pairs) across 38 scenarios (kind, HLS shape, relay start, download result, cache state):

- 555 case results are identical, including every pair containing `relay-redirect`.
- 15 differ, all in the direction old 502 to new YouTube fallback, all in pairs containing `hybrid` (old `hybrid` only fell back to YouTube when HLS was missing; it now also covers resolve failure and live failures). No case goes from YouTube to 502.
- Caveat: this compares hand-transcribed models, not production code. The implementation PR must keep an equivalent table-driven test against the real `resolveAndServe`.

Alias rules: when any new variable is set, setting an old one too is a startup error (no silent mixing). Using an old variable logs a deprecation warning once at startup.

### Steps

1. **Cache codec fix** (independent, ships first, bug fix for F8): AVC1-constrained format, post-download codec guard, cache format versioning or purge. Verify on Comet with the real videos before relying on cached playback.
2. **New variables and dispatch** (A): new config surface, compatibility layer, single fallback policy, deletion of the PR #29 validation, README and `.env.example` updated in the same PR (required by `AGENTS.md`).
3. **D1** (live relay restart on unexpected exit), including a log event for the restart and for retry exhaustion; update `docs/logging.md` for the new events.
4. **Production switch, in two independent edits, each reversible by editing the environment**:
   1. Replace `MEDIA_DELIVERY_MODE=relay-redirect LIVE_DELIVERY_MODE=redirect` with `VOD_DELIVERY=relay LIVE_DELIVERY=redirect DELIVERY_FALLBACK=youtube`. PoC 3 shows no behavior change for this pair. Check that the startup log shows no deprecation warning.
   2. Change `LIVE_DELIVERY=proxy`, observe, and roll back by setting `LIVE_DELIVERY=redirect`.
5. After a deprecation period (length is the operator's call), remove the old variables, the translation layer, and the mixing check.

Production was not modified in this task, and none of these steps has been executed.

## 7. Open questions

Items that need the operator's decision are marked **Decision**. The rest are unverified facts that need a measurement.

1. **Decision: live proxy fallback target.** On live proxy failure, go straight to YouTube, or first to the direct googlevideo manifest (`relay`) and only then YouTube? It trades preference 2 (a googlevideo URL is exposed) against preference 3 (the YouTube watch URL often fails in VRChat). Implementation: a third `DELIVERY_FALLBACK` value; small.
2. **Decision: fate of blocking VOD `proxy`.** Keep with a bounded wait, or fold into relay plus background cache (behavior change for existing `proxy` users)? Also: is VOD cache serving wanted at all once the codec fix exists? Today's production does not use it.
3. **Decision: `hybrid` first-view cost.** Accept the measured slowdown (seg0 12.25 s vs 3.91 s), or constrain the background download (rate limit, delay until after the first segments, and whether `prefetchAll` on playlist refresh should stay)? The best approach was not measured.
4. **Decision: deprecation period and strictness** of the alias layer (error on mixing is proposed).
5. **Decision: D2.** Pursue lazy VOD session re-creation, given the 300 s idle TTL? Needs data on how often viewers pause longer than that.
6. **Decision: retry bound for D1** (count and window).
7. **Unverified: AVC1 + m4a availability** at `MEDIA_MAX_HEIGHT` for the real videos under the PO token and cookie setup.
8. **Unverified: real expiry of YouTube live manifest URLs** and how the upstream fails when it expires (PoC 2 simulated a 403 on playlist reload).
9. **Unverified: AVPro behavior across a D1 restart** (resumed playlist with `DISCONTINUITY`).
10. **Unmeasured: server cost of live proxy** (CPU, memory, egress per concurrent viewer and per stream) on Comet.
11. **Unmeasured: VRChat's request timeout** for the first response, which determines whether any blocking behavior can be tolerated.
12. **Measurement quality:** each cell is one run on one VOD, one short VOD and one live stream. Resolve time varied by about 6 s between two runs of the same path (live `relay` vs `relay-redirect`), so differences of that size between modes are not evidence.

## 8. Implementation size and test impact

Line counts are rough estimates, not measured.

| Area                                           | Change                                                                        | Estimate  |
| ---------------------------------------------- | ----------------------------------------------------------------------------- | --------- |
| `src/config.ts`                                | New variables, alias translation, mixing check, remove PR #29 validation      | +80 / -40 |
| `src/media-delivery.ts`                        | One failure policy instead of per-mode fallbacks; dispatch by mechanism       | +80 / -80 |
| `src/live-relay.ts` (D1)                       | Close handler restarts on unexpected exit with re-resolve and bounded retries | +60       |
| `src/ytdlp.ts`, `src/media-cache.ts` (codec)   | Strict AVC1 format, codec guard, cache format version                         | +60       |
| `src/refresh.ts`                               | Prefetch condition reads the new settings                                     | small     |
| `README.md`, `.env.example`, `docs/logging.md` | Required by `AGENTS.md`                                                       | edits     |

Production code outside `config.ts` references the two mode fields in 21 places (found with `grep`).

Test impact (counted with `awk` over each file):

| File                                                             | Lines mentioning `relay-redirect` or `hybrid` | Lines referencing the mode config fields |
| ---------------------------------------------------------------- | --------------------------------------------- | ---------------------------------------- |
| `test/routes.test.ts`                                            | 89                                            | 40                                       |
| `test/config.test.ts`                                            | 10                                            | 26                                       |
| `test/media-cache.test.ts`                                       | 1                                             | 2                                        |
| `test/refresh.test.ts`                                           | 0                                             | 4                                        |
| `test/live-relay.test.ts`, `test/live-relay.integration.test.ts` | 0                                             | 2 each                                   |

An earlier message in this session estimated "about 39 places in `routes.test.ts`". That number came from a `grep | wc -l` whose output did not match the per-file counts above, so the per-file `awk` counts here replace it.

The churn is mostly mechanical if `AppConfig` field names change, because tests build configs through overrides. `routes.test.ts` needs the most work: its mode-specific cases become a table over (VOD mechanism, live mechanism, fallback, background cache) and failure points. New tests are needed for: the alias translation (including the mixing error), live proxy fallback (F3), the codec guard, and D1 (a restart on exit code 0 within the idle TTL, and retry exhaustion).

## 9. Operator decisions (2026-12-15)

1. **Live proxy fallback**: on live proxy failure, fall back to `relay` (the googlevideo manifest) first, and only then to YouTube.
2. **VOD delivery on the production server is `relay`.** The VOD download modes (`proxy` / `hybrid`) stay in the model but are not selected in production, because the production VPS disk is limited. Because the modes stay, the cache codec fix (F8) is in scope.
3. **Background cache cost is moot**: the background cache is not used, so the `hybrid` first-view slowdown needs no mitigation.
4. **Old variables are removed immediately.** No deprecation period and no alias layer; the production environment is switched together with the code deploy.
5. **D2 is not pursued.** Recovery by re-requesting after a short wait is acceptable.
6. **D1 retry bound** is left to the implementer; use a small bounded value.
