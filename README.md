# VRChat YouTube Playlist Relay

A Node.js server that reads YouTube Playlists and returns the JSON manifests and video endpoints used by VRChat worlds. It does not depend on the video player implementation on the world side.

The Playlist order is fetched from YouTube on demand. Each video's `position` never changes after its first assignment, so existing playback URLs keep working after the Playlist is edited.

## Requirements

- Node.js 24 or later
- pnpm 11.23.0
- `yt-dlp` on PATH, or its executable path in `YTDLP_PATH`
- `deno` on PATH as well when running locally and fetching YouTube data
- `ffmpeg` for `proxy`, Live `proxy`, or VOD `relay` that muxes separate audio and video
- With `PLACEHOLDER_PLAYLIST`, an `ffmpeg` with the `drawtext` filter and the Noto Sans CJK fonts in `/usr/share/fonts/opentype/noto` (Debian / Ubuntu `fonts-noto-cjk`)

The Dockerfile bundles Node.js, Deno, ffmpeg, and the yt-dlp standalone binary.

## Running locally

```bash
pnpm install
cp .env.example .env
pnpm run dev
```

`pnpm run dev` starts the server with `tsx`. To build and run instead, use the following.

```bash
pnpm run build
pnpm start
```

The default listen port is `8787`. `.env` is optional. All settings and their defaults are listed in [.env.example](.env.example).

Specify numeric settings as plain integers without units. Invalid, negative, or out-of-range values cause a startup error. `PORT` must be `0` to `65535`; `DEFAULT_MAX_SLOTS`, each Playlist's `maxSlots`, and `MEDIA_MAX_HEIGHT` must be positive integers. Timeouts must be `1` to `2147483647` ms; other durations, sizes, and the proxy hop count must be safe integers of `0` or more.

## Restricting Playlists

If `config/playlists.json` does not exist, the Playlist allowlist is disabled and any YouTube Playlist ID can be used.

To restrict the available Playlists, copy the example and edit the `playlists` array.

```bash
cp config/playlists.json.example config/playlists.json
```

```json
{
  "playlists": [
    {
      "playlistId": "PLxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "displayName": "Example Playlist",
      "maxSlots": 1000
    }
  ]
}
```

`displayName` is an optional field for administrators and does not appear in the API manifest. If `maxSlots` is omitted, `DEFAULT_MAX_SLOTS` is used. With the allowlist enabled, requesting an unregistered Playlist returns `404`.

## Endpoints

| Method | Path                                | Behavior                                                                                                |
| ------ | ----------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `GET`  | `/`                                 | Returns the service name, delivery modes, Playlist IDs, and main endpoints                              |
| `GET`  | `/health`                           | Returns the last refresh state of each configured Playlist. HTTP `200` even when the status is degraded |
| `GET`  | `/:playlistId/manifest.json`        | Returns the Playlist manifest                                                                           |
| `GET`  | `/:playlistId/:position`            | Serves the video for the manifest position using the configured delivery mode. `.mp4` is optional       |
| `GET`  | `/:playlistId/random`               | Redirects (`302`) to the video of a random track in the current manifest, shared between viewers        |
| `GET`  | `/video/:videoId`                   | Takes a YouTube video ID directly, without a Playlist. The trailing `.mp4` is optional                  |
| `GET`  | `/placeholder/:sessionId/live.m3u8` | Returns the playlist of a placeholder session (`PLACEHOLDER_PLAYLIST`)                                  |
| `GET`  | `/placeholder/:sessionId/:file`     | Returns a placeholder segment of a session                                                              |
| `GET`  | `/live/:videoId/:file`              | Returns a Live / VOD relay playlist / segment for the given video ID                                    |
| `GET`  | `/:playlistId/:position/live/:file` | Returns a Live / VOD relay playlist / segment via a Playlist position                                   |
| `POST` | `/admin/refresh`                    | Refreshes all known Playlists                                                                           |
| `POST` | `/admin/refresh/:playlistId`        | Refreshes the specified Playlist                                                                        |

`/video/:videoId` and `/live/:videoId/:file` do not go through the Playlist allowlist. The allowlist restricts the manifest and position routes that go through a Playlist, but not the routes that take a video ID directly.

The manifest format is as follows. `tracks` is the current order on YouTube, but each `position` is an immutable number assigned to a video ID. `generation` increases when the Playlist's order, video IDs, or titles change. `duration` is in seconds and is absent when the Playlist listing does not give it.

```json
{
  "playlistId": "PLxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  "generation": 1,
  "updatedAt": 1710000000000,
  "tracks": [{ "position": 0, "title": "Video title", "duration": 212 }]
}
```

Playlist data is fetched with yt-dlp on request and is fresh for `MANIFEST_CACHE_TTL_MS`. After that, the manifest and random endpoints still answer at once with the previous data and refresh it in the background, so changes show from a later request. Only a Playlist that has never been fetched makes the request wait. `data/` stores each Playlist's position mapping, generation, refresh state, and so on (`slots.json`), the last fetched manifest including order and titles (`manifest.json`), plus video data for the selected delivery mode. Keep `DATA_DIR` on a persistent volume so that both survive a container recreation.

Viewers who share a synced video URL each request `/random` themselves, so all requests for a Playlist get the same track until its length has passed since it was picked (10 minutes when the length is unknown, as for a live stream). `/random` therefore cannot skip: choose another track instead, which also drops the pick (a request for the previously picked track within 30 seconds of the new pick does not). It is replaced early only when the video was found removed or private, or the track left the Playlist. Other failures (a bot check, a timeout, a failed placeholder session) keep it, because other viewers may still be playing it through the fallback. The pick is kept in memory, so a restart forgets it, and separate instances of a world share it. 30 seconds after a pick, the next track is drawn and its video is resolved ahead at background priority (not when both delivery modes are `redirect`), so that it can start from the cached resolution. It is discarded when a track is chosen by hand, and not used when it was found removed or private. It is not drawn ahead while bot detection has background work paused. A viewer who seeks to the end or pauses can see the pick end before or after their playback does.

If the first fetch fails and no manifest exists yet, `503` is returned. If a previously fetched manifest exists, it is still returned while refresh is failing. The random endpoint follows the same rules, and returns `404` when the Playlist has no tracks. If a position has not been assigned yet, the video endpoint refreshes the manifest and tries to resolve it.

After a Playlist fetch fails, public manifest requests do not refetch it for `MANIFEST_RETRY_DELAY_MS` (default `30000` ms). During that time the previous manifest is returned, or `503` if nothing is cached. Explicit refreshes through the admin endpoints and the CLI run even during the wait. If the failure information cannot be saved to disk, the in-memory manifest continues to be served.

The admin endpoints are available only when `ADMIN_TOKEN` is set, and requests need `Authorization: Bearer <token>`. If the token is unset, `/admin` returns `403`. Normal manifest requests refresh automatically according to the cache TTL, so use the admin endpoints only to refresh without waiting for the TTL.

## Refreshing Playlists from the CLI

Run `pnpm refresh` with the same environment settings as the server. Without arguments it refreshes the configured Playlists in order. If the allowlist is disabled, the directory names directly under `DATA_DIR` are treated as Playlist ID candidates, including directories that do not hold position state. So if you place `cache` or `live` inside `DATA_DIR`, use an allowlist, or move those locations outside `DATA_DIR`. With an ID argument, only that Playlist is refreshed.

The CLI is a separate process from the server. Position state is written to disk, but the running server's in-memory manifest cache is not invalidated, so the change appears in the public manifest only after the TTL expires. To reflect it immediately, use the authenticated admin endpoint.

The server and the CLI serialize position state updates per Playlist with a lock file, `slots.json.lock`, in the Playlist's directory under `DATA_DIR`, so a refresh in one process never overwrites a slot assignment made by the other. A lock file older than 5 seconds is treated as left behind by a crashed process and is reclaimed. If the lock cannot be acquired within 10 seconds, the refresh fails like any other refresh failure and can be retried. `DATA_DIR` must be on a local filesystem shared by the processes on one host.

```bash
pnpm refresh
pnpm refresh PLxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

## Video delivery

Delivery is configured by mechanism per video kind, plus one failure policy.

| Variable                         | Values                       | Default    | Meaning                                                                                                               |
| -------------------------------- | ---------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------- |
| `VOD_DELIVERY`                   | `redirect`, `relay`, `proxy` | `redirect` | Mechanism for VOD                                                                                                     |
| `LIVE_DELIVERY`                  | `redirect`, `relay`, `proxy` | `redirect` | Mechanism for live streams                                                                                            |
| `DELIVERY_FALLBACK`              | `none`, `youtube`            | `none`     | What to do when the chosen delivery fails: respond `502`, or `302` to YouTube                                         |
| `VOD_BACKGROUND_CACHE`           | `true`, `false`              | `false`    | With `VOD_DELIVERY=relay` only: serve a cached file, else download in the background                                  |
| `PLACEHOLDER_PLAYLIST`           | `true`, `false`              | `false`    | With `VOD_DELIVERY=relay` only: do not make the player wait for a slow resolution                                     |
| `PLACEHOLDER_FAILURE_DISCONNECT` | `true`, `false`              | `false`    | With `DELIVERY_FALLBACK=youtube` only: a failed placeholder session ends with a notice and `410` instead of `ENDLIST` |

Any combination is accepted.

| Mechanism  | Behavior                                                                                                                                                                                                         | Requirements                                            |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `redirect` | Returns an HTTP `302` to the YouTube watch URL. When both kinds are `redirect`, the video is not resolved at all                                                                                                 | None                                                    |
| `relay`    | `302` to a URL that serves the HLS resolved by server-side yt-dlp. For VOD with a separate audio rendition, or with no HLS but AVC1 and AAC DASH streams, the requested segment is muxed with ffmpeg on delivery | yt-dlp. For VOD muxing, ffmpeg and temporary disk space |
| `proxy`    | VOD is downloaded and served from the disk cache. The first request for an uncached video blocks until the download finishes. Live HLS is republished locally with ffmpeg                                        | yt-dlp, ffmpeg, disk space                              |

`DELIVERY_FALLBACK` applies to every failure, whatever the video kind: yt-dlp cannot resolve the video, no usable HLS manifest or DASH stream pair exists, relay setup fails (including the VOD muxing session), and a VOD `proxy` download fails. With `youtube` the response is a `302` to the YouTube watch URL, with `none` it is a `502`. It covers the response to the media request only: a relay segment that fails after that redirect has no YouTube fallback.

When `LIVE_DELIVERY=proxy` cannot start the republish, the server first falls back to `relay`: a `302` to the resolved manifest, which exposes the googlevideo URL. That step happens even with `DELIVERY_FALLBACK=none`. Only when no manifest is available does `DELIVERY_FALLBACK` apply.

If ffmpeg of a live `proxy` stream exits while viewers are still fetching it (for example because the upstream URL expired), it is restarted into the same output directory with a freshly resolved URL. At most 3 restarts happen within any 10 minutes per stream. After that, the relay is removed. The next media request (`/video/:videoId` or `/:playlistId/:position`) starts a new one, which shares the same restart count. When the stream is no longer live, the relay is removed together with its record, so requests for its files do not rebuild it and the restart count starts over.

The old `MEDIA_DELIVERY_MODE` and `LIVE_DELIVERY_MODE` variables were removed and there is no alias. The server refuses to start while either is set. Replace them as follows:

| Old setting                  | New settings                                                                      |
| ---------------------------- | --------------------------------------------------------------------------------- |
| `redirect`, `relay`, `proxy` | `VOD_DELIVERY` / `LIVE_DELIVERY` with the same value                              |
| `relay-redirect`             | The `relay` value and `DELIVERY_FALLBACK=youtube`                                 |
| VOD `hybrid`                 | `VOD_DELIVERY=relay`, `VOD_BACKGROUND_CACHE=true` and `DELIVERY_FALLBACK=youtube` |

For VOD relay muxed from separate audio and video (HLS or DASH), requesting a segment also starts producing the following segments in the background. `VOD_PREFETCH_WINDOW` (0-32, default 4) sets how many segments ahead are produced; 0 disables prefetch. `VOD_PREFETCH_CONCURRENCY` (1-8, default 3) caps how many of those run at once per video. The segment the player actually requested never waits for a prefetch slot, and a seek drops prefetches that have not started. Producing one 1080p segment (fetching video and audio, then muxing) can take longer than the segment's playback time, so a window of about 4 segments (about 20 seconds of playback) keeps production ahead of the player. Each production buffers about 6-7 MB, so a concurrency of 3 keeps peak memory low on a small host. Raise the concurrency only if production still lags and the host has spare memory and bandwidth.

VOD `proxy` and the background cache serve a completed VOD cache before re-resolving the video information. Even after the TTL expires the stale file is served while it is refreshed in the background, and a failed refresh keeps the stale file. If a single video exceeds `MEDIA_CACHE_MAX_BYTES`, the download is treated as failed and the existing file is not replaced. During a download, the size limit passed to yt-dlp and monitoring of the temporary file stop an overrun. The temporary file may exceed the limit between monitoring intervals.

VOD `proxy` and the background cache download video data to the server and serve it again. Cached files are limited to H.264 (AVC1) video with AAC (m4a) audio, because VRChat's player cannot decode VP9: a video without an AVC1 stream fails to download, and a downloaded file that is not H.264 (checked with `ffprobe`) is discarded. Cache entries written by earlier versions are not served and are replaced on the next download. Before operating them, check the rights to the content, the applicable terms of use, and the disk capacity and network bandwidth required.

At most `YTDLP_MAX_CONCURRENT_RESOLVES` (default `3`) yt-dlp video resolutions run at once, the cookie retry included in the same slot. Further requests wait for a slot, in order and without a deadline or a queue limit. A waiting resolution is dropped once nobody wants it: its requests were closed, and no placeholder player has fetched its session for 30 seconds or the session expired, or it was a `/random` prefetch whose pick was replaced or dropped. The warm-up of long videos after a Playlist refresh and the resolution of the next `/random` track are background work: they start only while no other resolution is running or waiting. Playlist listing and video downloads are not counted. Some failures are answered again without running yt-dlp: a removed or private video for 10 minutes, and a bot check or a timeout for 3 minutes when a viewer's request was waiting on it (a failed warm-up alone does not count). During that time a request gets the failure policy at once (`502`, or the YouTube redirect with `DELIVERY_FALLBACK=youtube`), without a placeholder session. Bot detection also pauses the warm-ups and the `/random` prefetch for 5 minutes.

A restart or container recreation does not end playback of relayed content: the next request for a relayed playlist or VOD segment resolves the video again and rebuilds the relay, which can stall the player for as long as a resolution takes. The same happens after `LIVE_RELAY_IDLE_TTL_MS` of inactivity. A VOD relay is rebuilt from the same kind of source (HLS or DASH) as before, because their segment boundaries differ; if the video no longer offers it, the request fails and the URL has to be loaded again. A VOD resolution is cached for `VOD_RESOLVE_CACHE_TTL_MS` (default 3 hours) and a live one for `MANIFEST_CACHE_TTL_MS`. A cached VOD resolution is dropped early when its source refuses a fetch with a 4xx status, or when it cannot rebuild a relay from the earlier kind of source, so the next request resolves again; a result younger than 5 minutes is not dropped. The cache is kept in memory, holds at most 200 videos, and is empty after a restart. A new media request also uses the earlier kind when the video still offers it. A relay is rebuilt only if it existed before (recorded in `DATA_DIR/relays.json`, at most 1000 videos) and the delivery mode still allows it: `VOD_DELIVERY=relay` for a VOD relay, `LIVE_DELIVERY=proxy` for a live relay. A live rebuild counts toward the limit of 3 restarts within 10 minutes. Otherwise the request answers `404`. Relays created before this record existed are not rebuilt, so after upgrading from a version without it, players already playing have to load the URL again. **Known limitation:** placeholder sessions are not kept. One that was still resolving, or that had redirected a player to a live stream, answers `410` after a restart, and the URL has to be loaded again.

## Placeholder playlist

VRChat gives up resolving a video URL after about 20 seconds. With `PLACEHOLDER_PLAYLIST=true` and `VOD_DELIVERY=relay`, a `/:playlistId/:position` or `/video/:videoId` request that would wait for resolution is answered at once with a `302` to a live HLS playlist: a silent progress screen first (thumbnail, video information and a progress row), then the real content appended after `EXT-X-DISCONTINUITY` and closed with `EXT-X-ENDLIST`. It is off by default. In the real VRChat client, a session with 1920x1080 / 60 fps content has been checked for a doubled picture and player errors; seeking has not been checked.

- It is meant for plain VODs, and is also shown while the kind of the video is not yet known. In parallel with yt-dlp, one request to YouTube's Innertube player API (3 s timeout, no cookies) checks this; concurrent requests for a video share it, and its answer is reused for 45 seconds. When the check cannot tell (for example on a YouTube bot check, however fast it fails), or has not answered within 1 second, a provisional placeholder starts anyway and yt-dlp decides (the screen shows the video check as running only until the check answers): a VOD continues it, a live stream ends it with a notice (see below), and a failed resolution fails it. A later live answer from the check ends it the same way. Ended premieres and ended stream archives count as VOD. A check that says live, or a resolution that finishes first, behaves as before.
- Cached resolutions and cached files are served as before.
- A placeholder that turns out not to belong on the video (a late check or yt-dlp reports a live stream) is not closed with `EXT-X-ENDLIST`, which a player would take as the end of the video. It shows a notice for about 4 seconds, and 18 seconds after that was decided the session playlist stops answering with the playlist:
  - A live stream with `LIVE_DELIVERY=relay` or `proxy` gets a `302` to `/video/:videoId`, and the player switches to the live stream by itself. In a Media Foundation test the live picture appeared about 2 seconds after the redirect with `relay` and about 22 seconds after it with `proxy`; the player kept requesting the session URL while watching, so restarting the server ends playback.
  - With `LIVE_DELIVERY=redirect` it gets `410`, and the player stops with an error instead of finishing; loading the same URL again takes the normal path. Redirecting does not work here: the player cannot play the YouTube page and stays buffering. `404` and `503` made the player re-request the session playlist more than 100 times a second without recovering.
- The screen shows the thumbnail, the title (up to three lines), the channel, the length, the track's number in the Playlist (Playlist requests only), the video ID, the expected playback start in JST, the build version, and one row of seven stages: the video check, the five retrieval stages of `yt-dlp -v` (connection, player information, authentication, signature, format) and the preparation. Green is done, orange is running, grey is waiting; authentication and signature occur only for the retry with cookies and have not been observed with valid cookies. Above a finished stage is the time it took. A line under the row appears while waiting for a resolution slot, during the cookie retry, and after a failure without a notice. Anything that could not be obtained is left empty.
- To show this, the server requests `https://i.ytimg.com/vi/<videoId>/…` for the thumbnail and, when the video check gave no title or channel, YouTube's oEmbed endpoint. Both run beside the resolution, have a 3 s timeout, send no cookies, and never delay a segment.
- Estimates come from earlier successful resolutions, kept without video IDs or titles in `DATA_DIR/resolve-stats.json` (the newest 50 of each kind). Each stage shows its median (`約N秒`, `超過` once passed) and the expected start adds the median total resolution time to the median preparation time; with fewer than 5 samples they are not shown.
- The common segments, which show the screen without any video information, are generated by ffmpeg once at startup (60 segments of 2 seconds, under `LIVE_RELAY_OUT_DIR/_placeholder`). Until that succeeds the feature stays inactive.
- Every placeholder segment is 1920x1080 at 60 fps. Content segments of a muxed relay are listed as `/live/:videoId/seg<n>.ts?after=<count>` and served with their timestamps moved to follow the `<count>` placeholder segments.
- **Known limitation:** content that is not 1920x1080 at 60 fps still changes format at the boundary. Content with a single variant (direct YouTube segment URLs) also keeps its own timestamps.
- A session encodes one two-second picture only when what it shows changes and reuses it for the following segments without re-encoding. At most two pictures are encoded at once. When a new one takes more than 1.5 seconds or fails, the previous picture is used and the encode is tried again with a later segment; the common segment appears only while the session has no picture yet. A notice shows the session's thumbnail and information, or a generic picture if that one is not ready.
- While resolving, the playlist gains one segment every 2 seconds; content starts a few seconds after resolution completes because three segments are published ahead.
- **Known limitation:** with a Media Foundation player, once more than about 200 to 240 seconds of content follows the placeholder, the duration is not picked up and seeking goes to the wrong place.
- A session that has not resolved within 120 seconds (time spent waiting for a resolution slot included), or whose resolution fails, ends with the placeholder only. `DELIVERY_FALLBACK` cannot apply to that request. The next request for that video gets a new session at once, without waiting for yt-dlp (unless the resolution is held back, see the delivery notes above); with `DELIVERY_FALLBACK=youtube` it gets the `302` to YouTube at once instead, until the failed session expires.
- With `PLACEHOLDER_FAILURE_DISCONNECT=true` and `DELIVERY_FALLBACK=youtube`, a failed session (resolution or media preparation error, no HLS manifest, or the 120-second limit) is not closed with `EXT-X-ENDLIST`, which a player would take as the end of the video. It shows a failure notice, and 18 seconds after the failure the session playlist answers `410`, so the player raises an error, retries, and gets the `302` to YouTube. The player may show its error screen before it recovers. Until the failed session expires, other requests for that video also go to YouTube, even if preparation was the only step that failed. A completed `VOD_BACKGROUND_CACHE` file is still served first. If yt-dlp reports a live stream only after the session failed, the next request takes the live delivery instead.
- A client that joined a session keeps being sent to it until 5 seconds after it settles, because players re-request the original media URL while reloading a live playlist. A session that ends with a notice keeps the client until it has answered the disconnect (at most 60 seconds). Clients are told apart by IP address, so set `TRUST_PROXY` correctly behind a reverse proxy.
- At most 20 sessions are kept; at the limit the oldest failed one is dropped (one with a failure notice only 60 seconds after it failed), and then a resolved one that was not fetched for 60 seconds (one still playing last), and if there is none the request takes the normal path. A finished session is removed after being idle for `LIVE_RELAY_IDLE_TTL_MS` (at least 60 seconds), but a resolved one not before its content's duration has passed, unless the cap needs its place.
- Any client that requests a video whose session resolved is sent to that session, so that all viewers have the same timeline, placeholder included (the seek limitation above applies to it). This lasts until the content's duration has passed since it resolved, and not for a session that was opened while the video was already playing without the placeholder, or whose relay could not be rebuilt. A client arriving otherwise, or after a restart, gets the playlist without the placeholder, shifted by the placeholder length.

## Reverse proxy

When using a reverse proxy such as Nginx, set `TRUST_PROXY` to the actual number of proxy hops up to the server. The default is `1`. Express uses this value to resolve the client address from `X-Forwarded-For`. Do not use a value that trusts unconditionally.

Relayed HLS playlists list their segments as absolute paths (for example `/<playlistId>/<position>/live/seg0.ts`), so that players resolving segments against the original media URL still work. Serve the relay at the origin root: a path prefix added by the proxy would break these segment URLs.

## Docker

```bash
docker build -t vrchat-ytplaylist-relay .

docker run -d \
  --name vrchat-ytplaylist-relay \
  -p 8787:8787 \
  -v vrchat-ytplaylist-relay-data:/app/data \
  -e VOD_DELIVERY=proxy \
  -e ADMIN_TOKEN='<secret>' \
  vrchat-ytplaylist-relay
```

`/app/data` stores position state and the VOD cache. Live / relay temporary files are also created there. Put this directory on a volume. To use the allowlist, mount `config/playlists.json` read-only at `/app/config/playlists.json`.

By default the container entrypoint updates yt-dlp at startup and then checks for updates every `YTDLP_UPDATE_INTERVAL_HOURS` hours (default 24). Set `YTDLP_AUTO_UPDATE=0` to disable automatic updates. These two variables are read only by `docker/entrypoint.sh`; they are container-entrypoint settings, not part of `AppConfig` or `.env.example`.

The Docker image supports `linux/amd64` and `linux/arm64` and includes the yt-dlp build for each CPU. Within one process, concurrent downloads are limited to one per cache directory. On a yt-dlp timeout the child processes are also terminated, and the temporary download file is deleted after termination is confirmed.

### PO Token provider

YouTube sometimes answers fresh yt-dlp resolutions from a server IP with `Sign in to confirm you're not a bot`. The image bundles the [bgutil](https://github.com/Brainicism/bgutil-ytdlp-pot-provider) yt-dlp plugin, which can fetch PO Tokens from a provider server, so no cookies or Google account are needed. Run the provider as a sidecar container and set `YTDLP_POT_BASE_URL` on the relay:

```yaml
services:
  relay:
    build: .
    environment:
      YTDLP_POT_BASE_URL: http://bgutil-provider:4416
    ports:
      - '8787:8787'
    depends_on:
      - bgutil-provider

  bgutil-provider:
    image: brainicism/bgutil-ytdlp-pot-provider:2.0.2
    init: true
    restart: unless-stopped
```

- Do not add `ports:` to the provider. It must be reachable only from the relay over the Compose network, never from the host or the internet.
- The plugin in the image and the provider are released as a pair. Keep the provider image tag equal to `BGUTIL_POT_PROVIDER_VERSION` in the `Dockerfile`; a major version mismatch makes the plugin refuse to use the provider.
- When `YTDLP_POT_BASE_URL` is set, the relay also passes `fetch_pot=always` for the `youtube` extractor, so a player PO Token is requested on every player API request by a client the provider supports. With yt-dlp's default (`auto`), web-family clients never request one, and the bot check hits exactly that request.
- When `YTDLP_POT_BASE_URL` is unset, the relay adds no PO Token arguments to yt-dlp.
- The relay always passes `player_client=default,-tv_samsung` to yt-dlp, because `tv_samsung` makes resolution slow enough to hit the timeout. The cookie retry also adds `web_embedded`: the signed-in default clients return no HLS formats, and `web_embedded` does, but only for videos that allow embedding. With `VOD_DELIVERY=relay`, a VOD that still has no HLS is muxed from its DASH streams. To change the selection, edit `src/ytdlp.ts`.
- The image enables yt-dlp's cache of the preprocessed YouTube player (`docker/yt-dlp-plugins/`), which yt-dlp leaves off. Without it every run that solves a JavaScript challenge parses the player again, which can exceed the cookie attempt's time limit on a small host. The cache lives in the container (`/root/.cache/yt-dlp`), so the first such run after a recreation or a new player version is still slow. It is cleared when a self-update changes the yt-dlp version; `yt-dlp --rm-cache-dir` clears it by hand.
- Without cookies, the remaining default client is normally `visionos`, which obtains no PO Token even when `YTDLP_POT_BASE_URL` is set.
- How yt-dlp behaves when the provider is unreachable or fails to generate a token is not verified with `fetch_pot=always`, so a provider outage may fail resolutions. The relay does not log yt-dlp's stderr on success; check the provider container's logs.
- PO Tokens do not guarantee that the bot check is bypassed.

### Cookies (optional)

PO Tokens do not guarantee passing the bot check, and a logged-in session is a stronger signal. Set `YTDLP_COOKIES_FILE` to the absolute path of a Netscape-format cookies file to have yt-dlp use it as a fallback. Cookies are strictly opportunistic, because they expire within days to weeks and an authenticated resolution is slow and returns HLS only for videos that allow embedding:

- Every invocation (Playlist listing, video resolution, download) runs without cookies first. A successful run is used as is, even if it has no HLS format. A non-live video resolution with neither an HLS manifest nor AVC1 and AAC DASH streams is not cached, so a later request resolves it again.
- If it fails and the file exists and is non-empty, it is retried once with `--cookies <path>`, and that outcome is final, so a stale or malformed file cannot break a run that succeeds anonymously. Placing, removing, or emptying the file takes effect on the next invocation with no restart or config change. Each retry logs a `ytdlp.cookies.fallback` warning (never the cookie contents).
- For video resolution and Playlist listing, the retry is limited to `YTDLP_COOKIES_TIMEOUT_MS` (default 35000), capped at `YTDLP_TIMEOUT_MS`, so the worst case is the sum of the two (95 s with defaults). With `PLACEHOLDER_PLAYLIST` and `VOD_DELIVERY=relay`, a resolution started for a viewer request instead gives the retry the full `YTDLP_TIMEOUT_MS`, whether or not a placeholder session opens for it. A request that joins an already running warm-up or relay rebuild keeps that run's limit. For downloads, each of the two runs may take `MEDIA_DOWNLOAD_TIMEOUT_MS`.
- yt-dlp writes refreshed cookies back to the file, so mount it writable on a persistent volume, not read-only. Several yt-dlp processes can run at once and write the same file, so keep a backup copy.
- The file is a credential: never commit it, and set its permissions to 600.

```yaml
services:
  relay:
    environment:
      YTDLP_COOKIES_FILE: /app/data/cookies.txt
    volumes:
      - ./data:/app/data # place cookies.txt here; keep it writable
```

## Logs

Logs go to stdout / stderr as one JSON object per line. Each line has `timestamp`, `level`, `event`, and `message`, plus `request_id`, `operation_id`, duration, and Playlist / video IDs where relevant. The `X-Request-Id` HTTP response header matches the log `request_id`.

`/health` and Live / VOD / placeholder playlist requests omit logs on normal success; segment requests are logged with a per-process viewer tag, and failures are logged. Authorization, Cookie, client IP, request body / query, video titles, and full media URLs are not logged. The log sanitizer redacts known credentials, but there is no guarantee that unknown secrets are detected. Do not pass sensitive values to log fields.

```bash
docker logs -f vrchat-ytplaylist-relay
docker logs vrchat-ytplaylist-relay 2>&1 | grep '"event":"playlist.refresh.failed"'
docker logs vrchat-ytplaylist-relay 2>&1 | grep '"request_id":"<X-Request-Id>"'
```

See [docs/logging.md](docs/logging.md) for an overview of log fields and events.

## Development and verification

```bash
pnpm test                 # self-contained tests
pnpm run typecheck
pnpm run lint
pnpm run test:integration # includes tests that use real yt-dlp / ffmpeg / network
```

Integration tests are enabled by `RUN_INTEGRATION=1`. The regular `pnpm test` skips the cases that use external services. CI runs the lightweight tests.
