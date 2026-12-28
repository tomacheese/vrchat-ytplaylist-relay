# Reading the Logs

The server and `pnpm refresh` write JSON Lines to stdout / stderr. One line is one event. The service does not save logs to files or send them to external log services.

## Common fields

| Field                       | Description                                                                       |
| --------------------------- | --------------------------------------------------------------------------------- |
| `timestamp`                 | UTC time at which the event was recorded                                          |
| `level`                     | `info`, `warn`, or `error`                                                        |
| `event`                     | Searchable event name. Example: `http.request.completed`                          |
| `message`                   | Short description                                                                 |
| `request_id`                | HTTP request ID. Same value as the `X-Request-Id` response header                 |
| `operation`, `operation_id` | Kind of asynchronous operation and its correlation ID. Emitted only when relevant |
| `duration_ms`               | Processing time. Emitted on completion events of measured operations              |
| `error`                     | Failure type and message. Includes stack, code, and stderr when available         |

Depending on the event, `playlist_id`, `video_id`, `status_code`, `mode`, `track_count`, `size_bytes`, and others are also recorded. `info` goes to stdout; `warn` and `error` go to stderr.

## Tracing an HTTP request

Each request gets a random ID, and the same ID is attached to the logs and returned in the `X-Request-Id` response header. Use it to search for the request and for the refresh or delivery work it triggered.

`http.request.completed` records the method, route template, HTTP status, and duration. A route that cannot be resolved is recorded as `unmatched`, and the request path is not recorded. Every record carries `viewer`, as does `http.request.aborted`, which also carries whichever of `video_id`, `session_id`, and `segment` is known. Relay and placeholder routes add `video_id` or `session_id`, and `segment` (the requested `.ts` file name, such as `seg12.ts`) for a segment; other routes add `video_id` or `session_id` only for a failed request (400 or above). If the connection closes before processing finishes, `http.request.aborted` is emitted.

`viewer` is the first 8 hex digits of an HMAC of the client address (`cf-connecting-ip` when present, otherwise the socket peer) under a random key made at startup. It groups one viewer's requests without recording the address, and changes on every restart. Viewers behind the same address share a tag, and `cf-connecting-ip` is taken as sent, so it is only a diagnostic hint.

```text
{"request_id":"2f1c0b7e-5a0d-4d57-9b0f-0c4a3e9d1a11","method":"GET","route":"/live/:videoId/:file","status_code":200,"duration_ms":4,"viewer":"9f2c41ab","video_id":"dQw4w9WgXcQ","segment":"seg12.ts","timestamp":"2026-01-01T00:00:00.000Z","level":"info","event":"http.request.completed","message":"HTTP request completed"}
```

To see which segments each viewer of a video is fetching:

```bash
docker logs vrchat-ytplaylist-relay 2>&1 | grep '"video_id":"<videoId>"' | grep '"segment":'
```

That command misses placeholder segments, which carry only `session_id`: take the video's session IDs from `placeholder.session.created`, then search for each one.

```bash
docker logs vrchat-ytplaylist-relay 2>&1 | grep '"event":"placeholder.session.created"' | grep '"video_id":"<videoId>"'
docker logs vrchat-ytplaylist-relay 2>&1 | grep '"session_id":"<sessionId>"' | grep '"segment":'
```

Normal success logs for `GET /health` and for playlist (`live.m3u8`) requests of the relay and placeholder routes are suppressed. Failed responses are logged: 4xx as `warn`, 5xx as `error`.

```bash
docker logs vrchat-ytplaylist-relay 2>&1 | grep '"request_id":"<X-Request-Id>"'
docker logs vrchat-ytplaylist-relay 2>&1 | grep '"event":"http.request.completed"'
```

## Commonly used events

| Event                                                      | Meaning                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `playlist.refresh.completed` / `playlist.refresh.failed`   | Playlist fetch and position state update                                                                                                                                                                                                                                                                                                        |
| `playlist.refresh.cache_served`                            | A background refresh failed and the cached manifest keeps being served                                                                                                                                                                                                                                                                          |
| `playlist.refresh.failure_record_failed`                   | Persisting the refresh failure information failed                                                                                                                                                                                                                                                                                               |
| `media.delivery.completed` / `media.delivery.failed`       | Result of a media delivery request                                                                                                                                                                                                                                                                                                              |
| `media.delivery.fallback`                                  | A delivery failed and the response was switched. Field `fallback` is `youtube` (`DELIVERY_FALLBACK=youtube`) or `relay` (live proxy failed; 302 to the resolved manifest)                                                                                                                                                                       |
| `media.cache.downloaded` / `media.cache.download_failed`   | VOD download result                                                                                                                                                                                                                                                                                                                             |
| `media.cache.evicted`                                      | Cache entries were deleted to free capacity                                                                                                                                                                                                                                                                                                     |
| `relay.live.lifecycle.*`                                   | Start, end, and failure of Live HLS republishing. `relay.live.lifecycle.restarted` is logged when ffmpeg exits while viewers are still fetching the relay and it is restarted into the same directory; `relay.live.lifecycle.restart_exhausted` when the bound (3 restarts or rebuilds within 10 minutes) is reached and the relay is torn down |
| `placeholder.session.created` / `ready` / `failed`         | A placeholder playlist session was opened, got its real content, or ended without it. All carry `video_id` and `session_id`; `ready` and `failed` carry `duration_ms` since the session started, and `ready` also `placeholder_seconds`, `content_seconds` (total of the listed content) and `video_duration_seconds` (from yt-dlp)             |
| `placeholder.session.content_listed`                       | A player first got a playlist with the real content. Fields: `video_id`, `session_id`, `duration_ms` since the session started, `since_ready_ms`                                                                                                                                                                                                |
| `placeholder.session.disconnecting`                        | A placeholder session ends with a notice, then a `302` (live stream with `LIVE_DELIVERY=relay` / `proxy`) or `410`. The event is for live streams only; the failure notice of `PLACEHOLDER_FAILURE_DISCONNECT` is logged as `placeholder.session.failed`. Fields: `video_id`, `duration_ms`                                                     |
| `placeholder.info.failed`                                  | The thumbnail or oEmbed information could not be obtained, so that item is left empty unless another source gives it. Fields: `video_id`, `item` (`maxresdefault`, `hqdefault`, `oembed`), `error`                                                                                                                                         |
| `resolve_stats.write_failed`                               | The resolution timings used for estimates could not be saved                                                                                                                                                                                                                                                                                    |
| `placeholder.media.failed`                                 | Placeholder media failed: the common segments could not be generated (the placeholder playlist stays off), or a session's segment or files could not be written or removed (the common segment is served)                                                                                                                                       |
| `relay.rebuilt` / `relay.rebuild.failed`                   | A player asked for a relay file after its relay was gone (restart or idle eviction), and the relay was built again or could not be. A rebuild that is not allowed is not logged. Field: `video_id`                                                                                                                                              |
| `relay.history.load_failed` / `relay.history.write_failed` | `DATA_DIR/relays.json` could not be read (relays are not rebuilt from it) or saved. Field: `error`                                                                                                                                                                                                                                              |
| `relay.warmup.paused`                                      | Bot detection stopped the warm-ups and `/random` prefetches for a while. Field: `duration_ms`                                                                                                                                                                                                                                                   |
| `placeholder.session.limit_reached`                        | All session slots are busy, so the request takes the normal path. Field: `video_id`                                                                                                                                                                                                                                                             |
| `relay.vod.*`                                              | VOD HLS preparation, segment creation, and cleanup                                                                                                                                                                                                                                                                                              |
| `media.hls_manifest.missing`                               | yt-dlp succeeded for a video that is not live but returned no HLS manifest. With `fallback` `dash`, relay delivery muxes it from the DASH streams; with `none`, relay delivery cannot serve it. Fields: `video_id`, `fallback`                                                                                                                  |
| `ytdlp.resolve.waited`                                     | A resolution waited for a slot (`YTDLP_MAX_CONCURRENT_RESOLVES`) and now starts. Fields: `video_id`, `background`, `wait_ms`                                                                                                                                                                                                                    |
| `ytdlp.resolve.dropped`                                    | A queued resolution was not run: its requests had closed and no placeholder player was waiting, or it was a `/random` prefetch whose pick had been replaced or dropped. Fields: `video_id`, `wait_ms`                                                                                                                                           |
| `ytdlp.resolve.attempt`                                    | One resolution attempt ended (only with `PLACEHOLDER_PLAYLIST`). Fields: `video_id`, `attempt` (`2` is the cookie retry), `outcome` (`ok`, `failed`, `timeout`), `duration_ms`, `last_stage`, and `stage_ms` per observed stage                                                                                                                 |
| `ytdlp.operation.failed`                                   | A yt-dlp invocation failed                                                                                                                                                                                                                                                                                                                      |
| `ytdlp.cookies.fallback`                                   | A yt-dlp run without cookies failed and is retried once with them. Fields: `operation`, `operation_id` of the failed run, `target_type`, `target_id`, and `error`                                                                                                                                                                               |

Event names are a classification that follows the implementation. The emitted fields vary by event. For example, `media.delivery.completed` includes the delivery mode, whether the video is Live, the HTTP status, and the duration, plus `session_id` when the request was answered with a placeholder session and `video_duration_seconds` when yt-dlp reported it. `relay.vod.preparation.completed` carries `content_seconds`, the total length of the relayed playlist.

## Sensitive information

The logger redacts non-numeric values of known field names such as Authorization, Cookie, token, and signature; numbers, such as the `stage_ms` timings, are kept. URL userinfo, query values, fragments, and Bearer tokens are also sanitized. `message`, `stack`, and `stderr` are kept up to 4,096 characters, and the excess is replaced with a truncation marker. Newlines and control characters are escaped inside JSON strings.

This protection covers known formats only. It cannot be guaranteed to detect unknown secrets. Do not pass Authorization headers, environment variables, full URLs, video titles, or similar values to log fields.
