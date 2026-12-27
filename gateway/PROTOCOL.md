# Matrix Gateway IPC v1

[Node](../server/gateway.ts) and the [Rust Gateway](src/main.rs) exchange one JSON object per line on private stdin/stdout. Reserve stdout for protocol traffic. Keep diagnostics on stderr, disable SDK tracing and never log passwords, raw error bodies or session descriptions. The Gateway rejects request lines over 16 MiB. Node terminates the child on invalid JSON, an unsupported protocol version or a receive buffer over 32 MiB.

```jsonl
{"v":1,"id":"req-1","op":"status"}
{"v":1,"id":"req-1","ok":true,"result":{"ready":true,"agents":[]}}
```

Correlate responses by unique string `id`. Commands can complete out of order. Failure returns `{v:1,id,ok:false,error:{code,message}}`. Use `invalid_request` for malformed input (possibly null ID), `routing_denied` for a confirmed room policy violation and `matrix_error` for other failures, including failed membership reads. A transient read failure must not be treated as a policy decision.

Account commands carry `agent_id`. Node supplies a fresh `connection_id` for each client lifetime. A live start with the same identity keeps it. Check the ID under the account lock on subsequent operations except status. Echo it on start and unsolicited events. Node ignores events from retired clients and responses from retired children. Standalone v1 callers may omit it consistently.

## Commands

| `op` | Additional fields and result |
| --- | --- |
| `start` | `homeserver`, `matrix_id`, `password`, `owner_id`, `store_path` and optional profile fields. Returns `status`, `connection_id` and, on a new start, `device_id`. Stop before changing identity. |
| `stop` / `reconnect` | Stop sync and calls without logging out. Reconnect reuses the original start configuration. |
| `status` | Account status and device ID, or `{ready,agents}` without `agent_id`. |
| `update_profile` | Optional `display_name` and `avatar:{data,mime_type}` with a base64 image. Omission preserves the avatar and null clears it, including on start. |
| `validate_room` | `room_id` → `{is_direct:true,members,encrypted:true}` after validation. |
| `send_message` | `text` and optional `markdown:true`. Preserve plain text. Include sanitized Matrix HTML only within the 45 KiB formatting budget. |
| `send_media` / `send_file` | `data` (base64), `mime_type` and `filename`. Images or validated UTF-8 CSV/PDF files respectively, up to 8 MiB each. Files require safe basenames and matching extensions. Upload encrypted and revalidate before sending. |
| `set_typing` | `room_id`, boolean `typing`. Always send an explicit stop. Active notices expire after 15 seconds. Allow 1.5 seconds including lock and validation, one second for HTTP without retry. Errors do not change account health. |
| `ack_event` | `event_id`. Remove the event from the active client's durable spool after Node admission. |
| `call_answer` / `call_end` | `room_id` and `call_id`. Answer once with `sdp`. Ending with `decline:true` before answering sends an encrypted decline after revalidation. |
| `shutdown` | Global. Abort outstanding commands, stop clients, acknowledge and exit. |

All three sends require `room_id` and a stable `txn_id` (1–255 bytes) and return `{event_id}`. For `m.thread`, supply both `thread_root_id` and `reply_to_event_id` as distinct event IDs. Preserve the original owner target, relation and transaction on retries.

## Room policy

Join direct invitations from the configured owner to the Agent. Joining alone never authorizes traffic. Require a joined encrypted invite-only room with exactly the owner and Agent joined. Check authoritative active membership against SDK state. Reject outstanding invitations and knocks. Require the room under the owner in the Agent's `m.direct`.

Discover already-joined DMs during sync and inbound validation. Only after the other checks and current or previous `is_direct` membership evidence may discovery merge a missing entry into fresh account data. Preserve unrelated entries. Sends and typing always revalidate without repairing the index.

## Events

Events carry `v:1`, `event`, `agent_id` and `connection_id`. A `status` event reports `starting`, `running`, `reconnecting`, `stopped` or `error` with an optional redacted diagnostic.

A `message` contains `room_id`, `event_id`, `timestamp`, `sequence`, `sender`, `body`, `is_direct:true` and `members`. Emit only decrypted owner messages. Ignore replacements, malformed thread relations and unrelated senders. For a thread include `thread_root_id`. An optional five-second lookup can supply `thread_root_body` from an original decrypted owner or Agent text or notice in that room, capped at 4,000 UTF-16 units.

- Text and notices use `body`. For encrypted images and audio, use the caption or an empty string. Never substitute the filename. Check declared and decrypted sizes against 8 MiB. Send bytes in `media:{data,mime_type,filename?,voice?}`.
- Skip unencrypted or oversized images. Normalize audio to `audio/ogg`, `audio/webm`, `audio/mp4`, `audio/mpeg` or `audio/wav`. Set `voice` only from the `org.matrix.msc3245.voice` marker. Missing or false means [attachment permissions](../ARCHITECTURE.md#application-tools).
- For unsupported, empty, oversized or unencrypted audio set `rejected:"m.audio"`. For documents set `rejected:"m.file"` without downloading. Both retain the route, omit media and root lookup, and use an empty body.

## Device and sync recovery

Under the private `store_path`, restore the SDK SQLite stores and verify `session.json` with `whoami`. Fail on unreadable state or a different account or homeserver. A missing session or rejected token permits password login with the saved device ID when available.

Load `pending-events.json` into a fresh map. Replay in sequence order, using the timestamp for legacy events. Keep event IDs and substitute the current connection ID. Spool before emission. Advance `sync-token.json` only after handlers finish because the SDK cursor can advance before durable delivery. Use atomic writes with file and directory sync. Lost acknowledgements rely on [Host deduplication](../ARCHITECTURE.md#routing-and-delivery).

Retry transient sync, membership and download failures from the saved cursor with exponential backoff capped at 30 seconds until stopped. Authorization rejection or spool, acknowledgement or cursor persistence failure stops the client.

Classified local corruption permits one reset. Persist `automatic-reset.json`, archive the SDK stores, session, cursor and device ID under `recovery-<uuid>/` and preserve the spool and `identity-secrets.json` separately. Before importing a signing bundle match all three public keys against the server, then sign the current device through the SDK. Never replace an unknown identity.

## Live calls

[MatrixRTC](src/calls/mod.rs) accepts a fresh, decrypted, unforwarded owner audio ring (`m.rtc.notification` or `org.matrix.msc4075.rtc.notification`) referencing the exact unexpired membership and [trusted device](src/calls/ring.rs). Bind the HTTPS LiveKit service to [homeserver discovery](src/calls/backend.rs). Recheck room, membership and device before joining, sharing keys or forwarding audio and throughout the call. Stop on changes, new participants or sync loss.

- `call` includes `room_id`, ring `event_id`, `timestamp`, `sender`, `is_direct:true`, `members`, fresh `call_id` and WebRTC `offer`. Each SDP is at most 64 KiB and stays in memory.
- `call_ended` carries the same room, event and call IDs plus boolean `failed`. Neither event enters the spool or receives `ack_event`. See [Host admission](../ARCHITECTURE.md#live-calls).
- [Mono audio](src/calls/media.rs) stays between the MatrixRTC and Realtime peers in Rust. Exchange media keys over Olm with the bound device. Live audio, keys, OpenID and LiveKit tokens never cross IPC.

## Disposable probe

[`matrix-probe PRIVATE_CONFIG_FILE`](src/bin/matrix-probe.rs) is a separate test client. Give each test account a private JSON file with `homeserver`, `matrix_id`, `password` and its own `store_path`. Use JSONL with `id` and `op`, without `v`. Results are `{id,ok:true,result}` or `{id,ok:false,error}`. `shutdown` exits without a response.

- `create_dm` takes `invite` (Matrix ID array) and optional `direct` (default true). `watch`, `members`, `join` and `leave` take `room_id`. `invite` also takes `matrix_id`. `status` lists device and rooms.
- `send_message` takes `room_id` and `text`. `send_attachment` takes `room_id`, base64 `data`, `mime_type`, `filename`, optional `text` caption and optional `voice:true` for audio. With `thread_root_id`, both default the reply target to the root unless `reply_to_event_id` is supplied.
- Expect `ready`, `invite` and `message` events. Only watched rooms emit messages. Creating or joining watches automatically. Check `encrypted`, sender, body, thread IDs, `is_falling_back` and any image `media` in [isolated acceptance](../VALIDATION.md#isolated-acceptance).
