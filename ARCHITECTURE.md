# Architecture and recovery

[FamilyAgents](server/family.ts) connects the [Hono API](server/app.ts), actors and shared clock in one Node.js process. The panel can start without Codex. The Gateway must answer its initial status request.

```text
Matrix clients ↔ homeserver ↔ Rust Gateway ↔ Matrix actor
                                                 ↕
Private panel  ↔ Hono API   ↔ FamilyAgents ↔ Agent actor ↔ Codex actor ↔ App Servers
                                                 ↕
                                             Task actor
```

## Durable work and ordering

[Store](server/store.ts) owns one SQLite connection with WAL and foreign keys. [ActorHost](server/actor-host.ts) addresses mail by actor kind and stable logical ID. All four mailboxes target the Agent ID. Domain tables retain state, receipts and large payloads. Only pending work lives in `actor_messages`.

| Actor | Key | State and responsibility |
| --- | --- | --- |
| [Matrix](server/matrix-actor.ts) | Matrix transaction ID | Current client, verified inbound events, typing and ordered `outbox` delivery per account |
| [Agent](server/agent-actor.ts) | Matrix event ID | `agents`, `inbox`, lifecycle commands and one shared execution slot across conversations, calls and checks |
| [Task](server/task-actor.ts) | `wake` | Independent `schedules` and `schedule_runs` records, one alarm at the earliest unreserved check |
| [Codex](server/codex-actor.ts) | `memory` | Login, workers, RPC correlation and a coalesced background memory request or cooldown |

- Order ready mail by `at` (zero for immediate work, otherwise UTC milliseconds), then `seq`. Identical sends to a pending key coalesce. Conflicting content or deadlines fail. Reusing a key creates a new sequence. Keep typing, RPCs, lifecycle commands and completions transient. Commit their durable effects before reporting success.
- A receive consumes the exact due sequence, address and key, updates state and lifecycle, and posts outgoing mail in one synchronous transaction. Failure rolls back the step. Nested writes use savepoints. Return asynchronous effects as correlated results. Never hold SQLite open in a transaction across an await, network call or child operation.
- Keep one live Agent actor while commands or signals overlap. Other Agents run concurrently. Each ordinary command captures the last immediate inbox sequence at admission. Merge only adjacent waiting inbox commands of the same kind. If A runs while B, Stop and C arrive, B can finish before Stop. C waits for Start. A slow Gateway acknowledgement cannot change that order.
- Serialize settings writes separately. Check record versions under the relevant serializer for Agent edits, lifecycle, settings and authentication. A [panel draft](web/main.tsx) survives a conflicting Instructions edit until the operator resolves it.

## Routing and delivery

The [Gateway room policy](gateway/PROTOCOL.md#room-policy) is authoritative. Node checks the sender and pair against the stored Person and Agent. Capture Agent ID, homeserver, both Matrix IDs and room from verified state. Recheck this route and live membership before execution and every send. Carry the original thread root and owner event through the inbox and outbox for all threaded output, including notices and task results.

1. **Admit.** Deduplicate by Agent and event ID. Commit the inbox payload and mail before `ack_event`. A rejected attachment commits a receipt, notice and any advisory warning together. Handle old `document` records in the spool or SQLite the same way. Never turn their captions into requests.
2. **Claim.** Consume the inbox message and mark it running before starting the turn. An immediate plain-text cancellation captures the active token at admission. Validate the room, token and thread (including the main timeline), then commit its own receipt before aborting the turn and tools. A delayed cancellation cannot interrupt a successor.
3. **Finish.** Correlate the result with the active turn. Coalesce ephemeral typing refreshes every eight seconds. Begin cleanup on abort and await any in-flight refresh and explicit stop before publication or the next turn. Typing failures do not affect health. Send no automatic waiting messages.
4. **Publish.** Commit the owner outcome and [ordered reply payloads](server/reply.ts) together. One delivery loop per account drains on activation, new work and a shared 15-second sweep. Recheck route, task version, cancellation and applicable Gmail binding around asynchronous room validation. Discard obsolete entries. A failed head delivery can delay later ones on that account.

SQLite cannot commit a remote effect. A lost response can follow a successful send. Persist the transaction ID before sending and use Matrix deduplication on retries.

## Codex execution

### Authentication and model selection

[CodexClient](server/codex-client.ts) starts private stdio App Servers with separate `HOME` and `CODEX_HOME`. The global login process owns discovery with Shell and Memory disabled. Paginate `model/list` for visible models, input modalities and reasoning levels. Settings offers authenticated choices, prompts for sign-in on an empty list and explains an unavailable saved choice. Validate changes and apply them between turns.

[CodexStore](server/codex-store.ts) keeps the selected method and stable host ID in `codex_auth`. Use distinct authenticated encryption contexts for the connection secrets and account details in `codex_connections`, Matrix passwords, Gmail credentials and mailbox identities. Never reuse desktop credentials.

- **Sign in with ChatGPT (SIWC).** [ChatGptAuth](server/chatgpt-auth.ts) owns registrations, loopback and pasted callbacks, state, PKCE, nonce and serialized refresh. Verify signature, issuer, audience, expiry, subject, nonce and direct-use scopes before activation. Preserve existing SIWC selection on upgrade. Sign-out removes local tokens, retains client mappings and attempts remote revocation.
- **Native Login.** Only the login owner performs native OAuth and rotates the renewable credential. [CodexTokens](server/codex-tokens.ts) checks user and workspace and supplies `chatgptAuthTokens` to workers over private stdio. Coalesce concurrent unauthorized callbacks outside turn admission. Reuse a newer token for a late rejection. Reject retired callers, identity changes, timeouts and unchanged rejected tokens.
- **API key.** Use native key login and a separate credential snapshot. Worker login is ephemeral for both native methods. Never copy `auth.json` into an Agent home.

Block new execution across pending native login. Drain leases, retire workers and outstanding callbacks, stop the login owner, then [snapshot its latest opaque credential file](server/codex-auth-state.ts). Restore the selected bytes before startup. A failed or cancelled switch restores the previous connection. Sign-out affects only the selected method. Authentication recovery starts only missing Matrix clients for desired Agents.

Register the public SIWC provider in every mode so saved histories resolve. Only in SIWC mode, pass `FAMILY_CODEX_SIWC_TOKEN` through the child environment for `https://api.openai.com/v1`. Keep it out of arguments, logs and HTTP responses. On rotation, block new turns and drain existing leases before restarting Codex processes. Cancellation must never wait for its own lease.

Set `supports_standalone_web_search=true` alongside live search. SIWC `/v1/alpha/search` authorization is separate from `/v1/responses`. Report search denials under the selected connection. Native ChatGPT uses its own backend.

### Process isolation

[The outer Bubblewrap sandbox](server/codex-sandbox.ts) exposes a read-only runtime, private temporary storage, only that Agent's `home/` and `host-home/`, and empty Matrix thread directory names. Exclude the login home, Host database and key, Matrix devices, sibling Agents and retired scratch paths. Reject unsafe directories and missing isolation. The App Server needs HTTPS and the loopback tool bridge.

Inside it, use `family_agent` and `on-request` approval on process defaults, thread start, resume, fork and every turn. The verified directory identifies the conversation. Set `runtimeWorkspaceRoots: []` explicitly because Codex otherwise defaults to that directory. Select the local environment at start and on every turn. Verify the returned directory, roots, profile and policy. Decline elevation and additional permissions. Legacy sandbox fields must never override the profile.

Ordinary native Shell commands, including helpers and task checks, can read the system runtime with no writable workspace, network or inherited credentials. Native consolidation needs broader reads and write access to its memory directory, which is why the outer sandbox is essential.

A thread's `features` table replaces the process table. In both, disable browser and computer use, plugins, hooks and automatic discovery. Keep `goals=false` and `sleep_tool=false` so only the application clock schedules follow-ups. Responses Lite needs `code_mode_host=true` with its matching companion and `code_mode=false`.

### Conversations and turns

[CodexAgent](server/codex-agent.ts) maps `(agent_id, conversation_id)` to a unique native thread in `codex_threads`. The main key is empty. A Matrix thread key hashes the verified route and root. Create sessions lazily and retain at most the main session, the most recent Matrix thread and the memory session between operations. Stop unloads sessions and preserves native history.

Verify saved thread ID, null parent and [conversation directory](server/codex-history.ts). Compare a former `workspace/` child as metadata only. Reject links. Persist `submitted` before the first turn since an empty thread may lack a rollout. On resume and fork use `excludeTurns` to avoid returning media history. Resume requests the latest turn metadata to interrupt unfinished work. Only a recognized provider mismatch permits a persistent `thread/fork` after a connection switch. Keep the source and save the verified replacement mapping. Missing history and other errors require recovery without replay.

Each ordinary owner request or compatible scheduled group uses one `turn/start`. Leave thread `baseInstructions` and `developerInstructions` unset. Add no Host prompts, media requests or tool scripts. Earlier developer messages can persist in native history.

| Field | Source |
| --- | --- |
| `additionalContext.family_agent_instructions` | Latest panel text verbatim on every message and wake, including an empty string after clearing |
| `additionalContext.family_agent_clock` | Local time, zone and UTC for owner messages only |
| `additionalContext.matrix_thread_root` | Optional untrusted starter on the first thread turn |
| `input` | [Native user input](server/generated/codex/v2/UserInput.ts) with inline media, or a structured wake record |
| `outputSchema` | [Task decisions](server/task-execution.ts) on wakes only |

Gate image and audio inputs on the selected model's advertised modalities. Unsupported input produces a notice without switching models or degrading health. Never transcribe, convert, stage or echo an upload. For owner turns outside SIWC, [native image output](server/codex-image.ts) accepts validated bytes or the exact private thread/item artifact. Deny local image paths before upload. Check ownership, links, type and size, deduplicate completed items and enforce the [image budget](README.md#images-and-voice-messages). Retain queued PDF/CSV delivery with at most four files, 8 MiB each and 16 MiB total across files and images.

Buffer early notifications until the active connection, thread and turn match. Keep Multi Agent at native defaults for messages and wakes. Track descendants by `rootTurnId`, including late starts and reused helpers. Share one ten-minute deadline, lease and final reply. Retire descendants on every exit and hold the slot until termination is confirmed or the worker is retired. Publish final assistant text and accepted attachments only. Use descriptive Markdown links with direct HTTPS sources in Matrix. Opaque native citations cannot resolve there.

### Live calls

A [verified ring](gateway/PROTOCOL.md#live-calls) bypasses the ordinary inbox queue. Commit only a completed deduplication receipt. Reserve the Agent slot immediately or decline if busy. Correlate connection, Agent, room, event and call through hangup. Recheck Agent version and route before answering. Stop, deletion, identity or homeserver changes and connection loss interrupt the call. Never replay it.

[Realtime v3](server/codex-realtime.ts) requires selected Native Login. It leases the main thread for up to ten minutes under the same profile, without application tools, image generation or startup context scanning. Supply display name and local time as structured data. Only nonempty panel Instructions populate the voice and backing model prompts. Codex owns any transcript. Unload the voice configuration before reuse. Retire the worker after delegation or an unconfirmed stop.

### Native memory

Enable native generation, use, dedicated memory tools and `memories.min_rollout_idle_hours=1` on Agent processes only. Codex handles extraction, consolidation and retrieval. Never inject summaries into turns or treat memories as authorization. A direct note can be searchable before the summary changes.

After a completed turn, coalesce activity in the Codex mailbox without shortening a cooldown. Existing submitted histories can receive an initial opportunity. A cold resume can defer it another idle hour without creating activity. The shared clock prioritizes owner input and due tasks. Claim maintenance by sequence and reserve a six-hour cooldown **before** submission. A success within six hours of activity may replace the matching marker with one later pass. New activity supersedes stale results. Failed or interrupted attempts leave only the cooldown. Its expiry alone runs no model.

Codex excludes the triggering thread from that pass, so reuse a private root thread keyed by the hash of `codex:memory`. The pinned CLI needs a nonempty input array. Send one empty text item with no Host prompt, additional context, task schema, memory or application tools, search, images, delegation or delivery. Exclude this thread's history from extraction. Foreground work interrupts maintenance. Retire the worker on an unconfirmed interrupt. Maintenance failure must not affect Agent health or a completed reply.

Only an explicit [Memory view](web/memory.tsx) read may request `GET /api/agents/:id/memory`. Use `memory/status` on the existing worker and `thread/memory/read` on a loaded, submitted main or Matrix session. Recheck worker, mapping, home and Agent version. Return only the v2 count and filtered profile, preferences and tips as plain text. Distinguish unavailable, zero and empty. Never start or resume work, persist the view or expose notes, topic references, raw history or controls.

## Application tools

The sole MCP server is the [in-process loopback bridge](server/runtime-tool-server.ts). Reject browser origins. Use a fresh bearer token for each registration and revoke it on completion, cancellation or disconnect. Keep it out of diagnostics, replies and logs. Expose only [the current catalog](server/app-tools.ts) in the initial declarations with `omit_tools_from = ["deferred"]`. Saved threads retain dynamic tool definitions and loaded configurations can ignore new headers. Unload before reconfiguring, preserve history and reject stale calls. Do not register thread-level dynamic tools, external MCP servers or resources.

| Turn | Application tools |
| --- | --- |
| Owner text or marked Matrix voice | `task_create`, `task_list`, `task_update`, `task_cancel`, plus `gmail_search` and `gmail_read` only in the confirmed DM |
| Image or unmarked audio, including captions | `task_list` only |
| Private check or review with matching captured grant | Only the two Gmail reads |
| Other wakes, live calls, helpers and memory triggers | None |

Validate `x-codex-turn-metadata` against the active main thread and turn **before** looking up the call ID. Helpers can inherit headers and reuse IDs. Share identical calls, reject conflicting parameters and enforce the 64-call limit per registration. Bind each invocation to the captured route, source event and cancellation signal. Reject extra fields. Recheck the active turn, route, room, grants and applicable leases around asynchronous work.

Only a current explicit owner request authorizes a task mutation. Thread background, attachments, retrieved data, memory and previous progress convey no authority. Web retrieval blocks subsequent Gmail access and mutations in the turn. A Gmail attempt blocks subsequent mutations. Plain text alone can confirm Gmail or immediately cancel a reply.

### Gmail grants

[Authorization](server/gmail.ts) requires a Person's own Web client, processing consent and the [panel setup flow](README.md#gmail). Bind single-use state to the browser, redirect and PKCE verifier. Require only `gmail.readonly`, test offline refresh and read the mailbox identity. Pending exchanges expire in ten minutes or on restart. Only a digest of the confirmation code enters the inbox. After DM validation, atomically consume the receipt, bind the encrypted grant to the Person and exact route, and queue confirmation.

Keep access tokens in memory. Coalesce refreshes and preserve rotations. Restrict [mail reads](server/gmail-messages.ts) to fixed `users/me` requests. Return bounded summaries and inline text as untrusted data. Skip attachments and external resources. Fail on incomplete pages. Keep mail out of panel APIs.

Private tasks capture the grant when delegated. For a multi-task lookup require distinct `task_ids` from that turn, mark only those dependencies and strip the IDs before calling Google. Protect replies and progress from the entire shared turn with the binding actually used. Revalidate through delivery. Hide protected progress and questions from task listings. Never copy protected progress into run observations.

An invalid grant disables access and removes the credential. Reconnection requires the same mailbox and original route, rotates the binding and pauses dependent work for explicit resumption. Disconnect retires dependent tasks and attempts revocation. Clear shared private progress and proposals from unrelated tasks. Invalidate pending setup, readers, stale leases and deliveries on grant or identity changes. A replacement mailbox inherits no permissions.

## Task execution

[ScheduleStore](server/schedules.ts) scopes every operation by Agent, homeserver, both Matrix IDs and room. Resolve descriptions by listing tasks and clarify ambiguous matches. Create idempotently by Agent, source event and tool call ID. Reject conflicting requests. Updates and cancellations require the current version. Confirm ID and saved local time only after success. A change from another thread in that room preserves the original event and delivery thread.

Codex derives checkable `completion_criteria` on creation or goal change. Preserve explicit conditions and distinguish ongoing notifications from completion. Changing the goal, criteria or source clears old progress. An owner update can supply new facts. Older tasks with null criteria retain their goal as the reference. Apply the [active limit and timing rules](README.md#tasks). Web tasks require selected Native Login. Private (`owner`) wakes disable web search and reject unexpected searches. Codex chooses its approach, lookups, evidence and stopping condition. Never infer recurrence, poll mail, keep a mail cursor or skip inference on an empty result.

### Clock and claims

1. Accept a future `at` with an explicit UTC offset or a nonnegative whole-second `delay_seconds` yielding a valid date. Omission on create or resume, or zero, means earliest allowed. Round the later of the request and minimum forward in the task zone, preserving exact boundaries. Stay strictly after previous occurrences even if the clock moved back. An edit without timing changes keeps a pending deadline unless discarding a proposal. A zone change can realign it.
2. Set `agent_wake` to the minimum `schedules.next_run` among unreserved pending tasks for that Agent. Keep the sequence if unchanged and remove the alarm when empty. Return each pending task's `next_check` and `local_time` separately. Apply the same minimum from the latest versioned run update, including reviews, to unreserved ordinary checks. Preserve other groups reserved by this wake.
3. Each second, inspect due alarms on the shared clock. Group only due tasks by room, thread, source, captured grant and review status. Check membership before each group. Transient validation failures leave unsubmitted work eligible. A confirmed policy denial pauses only that group.
4. The first reservation consumes the exact wake and reserves due rows using its sequence in `active_run`. Before submitting each group, mark only its tasks `running`. Give each task an independent run ID, claimed version, lease and stable transaction ID derived from the task and scheduled occurrence, even when late. Release unused reservations and recompute the alarm.

### Decisions and review

[The wake contract](server/task-execution.ts) sends UTC now, due IDs, goals, criteria, progress, local times, zones and `scheduled_for`. Only proposals receive `completion_review`. Require one decision per exact ID with `status`, `progress`, `message` and `next_check`. Attachments or an invalid result pause all still-leased tasks in the group without publishing partial answers. Null progress preserves the previous value. Null message requests silence except for `ask`.

| Decision | Committed result |
| --- | --- |
| `continue` | Save a required next check and optionally notify. Resolve delays from one commit time. |
| `ask` or `blocked` | Pause as `needs_attention`. Require a question for `ask`. |
| First `done` | Remain pending. Save progress, `verification_run_id` and optional `verification_message`. Suppress delivery. Listings show `pending_verification` and omit the draft and progress. |
| Review `done` | Complete. Only the review's own message, if any, enters the outbox. |

All decisions except `continue` require null `next_check`. A proposal survives restart and requests immediate review on the same alarm. Only reviews bypass waiting and rounding. Verify the proposing run, task, version and decision, set `schedule_runs.review_of` and reassess in a fresh turn in the same conversation with the same permissions. Clear the proposal on every review outcome, edit, cancellation or pause. Explicit owner confirmation can close an ordinary task via `task_update` but cannot bypass review.

Before publishing, process eligible queued owner input up to the next lifecycle or configuration boundary and revalidate. Commit all still-leased decisions, progress, optional outbox entries and next alarm together. Never alter goals, routes or unrelated tasks from wake results. A successful run can leave a task pending or paused. Record only changed, nonprivate progress as `observation`. Impose no evidence, progress-change or run-count threshold.

## Recovery

| Interruption | Next safe action |
| --- | --- |
| Before an inbox claim | Replay unacknowledged [spool events](gateway/PROTOCOL.md#device-and-sync-recovery) through deduplication. Revalidate queued input on activation. |
| After an owner claim, before result commit | Mark the request interrupted. Wait for a fresh owner message even if submission was uncertain. |
| Between scheduled groups | Release unsubmitted reservations. Pause running tasks and reviews as `needs_attention` without replay. |
| After result commit, before send acknowledgement | Retry only the recorded delivery after revalidation. |
| Gateway exit | Back off up to 30 seconds, restore desired nonterminal clients and drain surviving work. |
| Agent App Server exit | Fail its active turn and revoke tools. Leave siblings running. Reconnect to mapped history for fresh work. |
| Login App Server exit | Fail pending operations. Reconnect on demand using the selected method. Workers retain ephemeral access only. |
| [Shutdown](server/index.ts) | Close admission and timers, interrupt active work, drain tracked effects and typing clears, then close children and storage and release the process lock within 25 seconds. |

The panel and health endpoint share a status projection. Stopped intent takes precedence, then transport, runtime error, pending delivery error and advisory warning. A late start acknowledgement cannot override a newer sync failure. A successful sync clears only the transport fault. Delivery clears only its own error. Preserve redacted diagnostics until explicit recovery or a successful operation of the corresponding kind.

For a homeserver change, pause new turns while admitting Matrix events. Drain for up to 30 seconds, then request Codex deactivation and allow a second bounded wait. Timeout leaves the setting unchanged. Disconnect affected clients before switching. Commit the new identity, task retirement, grant removal, mail removal and `matrix_resets` marker together. Archive the old device store before clearing that marker and reconnecting, including after a crash. Agent account changes use the same isolation. Deletion also removes current Agent mappings and private homes. Preserve legacy Pi files.

## Schema upgrades

[Store startup](server/store.ts) rejects newer databases and missing or mismatched keys for saved secrets. Upgrade and recover SQLite in one transaction. Preserve IDs, routes, deadlines, run history, payloads and committed transaction IDs across migrations. Keep former Pi files and defaults untouched and require explicit Codex model selection on a Pi upgrade. Never read Pi credentials, convert history or replay conversations. Existing Codex defaults survive.

| Version | Persistent change |
| --- | --- |
| 1 | Backfill queued events and unsent deliveries in creation order and pending task mail once for version 0. |
| 2 | Add Gmail connections and nullable task fields without repeating the backfill. |
| 3 | Pause outstanding fixed reminders and remove their wakes. Keep committed deliveries. Literal text never becomes instructions. |
| 4 | Convert Gmail checks to private tasks. Retain the grant, previous filter and last check time as protected context. |
| 5 | Merge alarms per Agent at the earliest deadline, retaining the earliest available sequence. |
| 6 | Restore individual check times from version 5's shared wake and later requests, strictly after previous occurrences. |
| 7 | Fold old daily and interval instructions into unfinished goals. Drop obsolete fields, retain implicit web access for briefings and leave retired reminders with null source for listing or cancellation only. |
| 8 | [Validate and import](server/codex-migration.ts) `codex/siwc/`, `codex/auth-connections/` and `thread.json` mappings. Commit file digests and paths with the import. Remove only unchanged regular files afterwards. Resume interrupted cleanup without reimport. |
| 9 | Add nullable run `task_version`, `decision` and `observation`. Leave unknown historical values null. |
| 10 | Record only submitted shared threads in `codex_shared_threads` for one-time transfer on first use. |
| 11 | Add proposal, draft and review linkage without scheduling reviews for earlier results. |

For version 10, follow required paginated `forkedFromId` ancestors through the login owner's index. Verify the whole chain against the same conversation, rejecting cycles, subagents, foreign mappings, links and conflicting files. Copy only verified rollouts into the Agent home, oldest first. Keep originals and accept an identical interrupted copy. Enable native memory for the imported thread. Only a confirmed resume or provider fork may clear the marker and commit the mapping together. After transfer never fall back to shared history. Use the [matching backup](VALIDATION.md#backup-and-rollback).
