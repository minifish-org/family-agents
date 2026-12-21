# Family Agents architecture

Family Agents runs one Node.js process per private data directory. It serves the React panel and Hono API, runs the actor host on SQLite, and supervises one Matrix Gateway, one Codex login process and an independent Codex App Server for each running Agent. The Matrix client remains the conversation interface.

```text
  Owner’s Matrix client                         Private panel
           ↕ E2EE                                     ↕ HTTP
  Existing homeserver                             Hono API
           ↕                                          ↕
  Rust Gateway ← JSONL → Matrix actor  ↔  Agent per assistant  ↔  Codex actor
                             ↑                   ↕                   ├─ Login and model catalog
                             └─── outbox ──── Tasks per Agent        ├─ Agent A App Server → A history and memory
                                                 ↑ timed wake        └─ Agent B App Server → B history and memory
                        SQLite state and pending actor messages
```

Only the Gateway authenticates with Matrix, manages devices and performs E2EE. The Codex actor in Node owns the selected connection and all private stdio connections. Each Agent submits work to its own App Server. Codex chooses when to check each task. Each Agent has one wake at the earliest pending check.

## Actor, message and transaction

[`actor-host.ts`](server/actor-host.ts) provides durable mail, synchronous transactions, transient command serialization and activation tracking. An address pairs a kind with a stable logical ID. An actor's private state lives in its existing domain tables or in the active protocol session. [`family.ts`](server/family.ts) connects the actors to the panel, supplies the Agent factory, serializes global settings writes and coordinates shutdown.

| Actor | Identity and state | Inputs and results |
| --- | --- | --- |
| [Task](server/task-actor.ts) | Agent ID for the wake, task IDs for `schedules` and `schedule_runs` | Owner commands, room eligibility and results. Commits progress, notifications and the next Agent wake. |
| [Agent](server/agent-actor.ts) | Agent ID, configuration, `inbox`, active turn token and cancellation signal | Owner events, checks, control commands and correlated model results. Commits replies or passes the decisions for a scheduled turn to Task. |
| [Codex](server/codex-actor.ts) | One login owner, a process per Agent, `codex_auth`, `codex_connections` and `codex_threads` | RPC submissions, early notifications, tool calls, interrupts, timeouts, authentication changes and disconnects. Returns a result to the initiating Agent. |
| [Matrix](server/matrix-actor.ts) | One Gateway, connections and `outbox` ordered per Agent account | Admits verified events, validates routes, controls typing, sends encrypted messages and attachments, and acknowledges delivery. |

A durable receive is a short synchronous step. Read the pending envelope, consume it by its sequence and address, update state, and post outgoing messages or retire an address in one SQLite transaction. An exception rolls back the entire transition. Nested storage operations use savepoints. A handler can post more work, including a future message to itself. The next receive runs after the current step. All network, subprocess and model operations run outside these transactions.

The host stores only pending work in `actor_messages(seq, actor, target, key, at, body)`. Immediate messages use `at = 0`. A scheduled message has a UTC deadline in milliseconds.

| Address | Message key | Durable data |
| --- | --- | --- |
| `agent`, Agent ID | Matrix event ID | Captured route plus a reference to the immutable inbox payload |
| `task`, Agent ID | `wake` | The earliest unreserved check in `actor_messages.at`. The body is empty. |
| `codex`, Agent ID | `memory` | The most recent conversation activity or the sequence of a trigger in cooldown. |
| `matrix`, Agent ID | Matrix transaction ID | Captured route plus a reference to the immutable outbox payload |

A pending key is unique at its address. Identical sends coalesce and conflicting sends fail. The sequence changes when a key is reused, so a stale receive cannot consume its replacement. Inbox receipts, task creation keys, occurrence records and outbox rows remain after mailbox consumption to enforce domain idempotency. Attachment bytes stay in the payload tables.

Only work that must survive a restart enters this mailbox. Typing, RPC frames, validated tool calls, lifecycle requests and asynchronous completions are transient. Their durable consequences commit before the application reports success. A new Agent or Task is created by inserting its state and any initial mail. A stopped Agent retains queued work. Cancelling the last pending task removes the Agent wake. Deleting an Agent removes its pending work and invalidates its tasks. Dormant tasks need no timer, worker or object.

## Ordering and effects

- SQLite serializes writes on one connection. Ready messages are read in deadline and sequence order. The host keeps one live instance per busy Agent ID until the last overlapping command or signal settles. The main timeline, all its Matrix threads and model checks share one execution slot. Other Agents can progress during inference.
- Ordinary input acquires its position when the inbox commit succeeds, independently of the Gateway acknowledgement. Each queued command captures the last immediate inbox sequence for its Agent. Only adjacent waiting inbox wakeups of the same kind can merge. A wakeup reads through its captured sequence even if more mail arrives before execution. For example, if A runs while B, Stop and C arrive in order, B can finish before Stop. C stays queued until Start. The same limit applies when a scheduled check reviews incoming owner instructions before publishing.
- Control inputs can reach an active Agent while a model runs. Completion must match the active token. Cancellation captures the turn at admission and matches its room and thread after validation. The original input is already claimed when a turn becomes active. The Agent commits the cancellation receipt before interrupting it. A delayed cancel cannot interrupt a later turn. Typing clears before publication or the next turn.
- Codex multiplexes independent native threads. Each request belongs to a specific process connection. The adapter discards responses from a retired connection, buffers early notifications until the turn ID is known and revokes per-turn capabilities on completion or cancellation. Only a current owner turn can authorize mutations. Task wakes cannot manage tasks. An authorized private wake can use the same two read-only Gmail tools as the owner.
- One clock checks due Agent wakes every second. The mailbox key allows one wake per Agent. A stopped Agent retains its wake. A late wake runs once. Whenever a deadline changes, the Task actor updates the wake to match the earliest unreserved pending task. An unchanged deadline keeps its mailbox sequence.
- The Agent reads only tasks due by the current time and validates the original room before each turn. The first claim consumes the wake by sequence, reserves due tasks and sets the alarm for remaining work in the same transaction. A pending row with `active_run` set to the wake sequence has yet to start. Only the tasks submitted together move to `running`, each with its own run ID and a stable transaction ID derived from the task ID and its scheduled time. The remaining groups keep their reservations until claimed or released.
- [Task result validation](server/task-execution.ts) checks the exact set of task IDs, response shape and payload sizes. [ScheduleStore](server/schedules.ts) rechecks each lease and resolves all relative delays from one timestamp. Decisions, optional replies and the new earliest check commit in one transaction. An owner cancellation invalidates just that task’s result.
- One delivery loop per account processes outbox order. It retries on activation, fresh work and a shared 15-second sweep. A failed head delivery can delay later messages for that account.

## How task checks determine the Agent wake

Creating a task or replacing its goal requires checkable `completion_criteria` derived from the owner's request. A timing change alone preserves them. Codex decides whether to look up existing tasks, share work or align checks. Each pending task has its own ID, goal, criteria, progress, `next_check` and `local_time`. A reminder uses the same Agent turn and completion review as any other goal. The clock cannot send a saved string directly to Matrix.

[ScheduleStore](server/schedules.ts) treats each requested time as a lower bound. A new check, explicit change of time, resume or continuation waits at least 61 minutes after commit. Round the later of those two times forward to the first ten-minute boundary in the task’s local timezone. Preserve an exact boundary. A pending edit without a timing change keeps the saved deadline. Editing a review drops the proposal and schedules an ordinary check.

The minimum interval is shared by all tasks for an Agent. When recomputing its alarm, look up the last versioned run in the recent portion of the `schedule_runs.updated` index. Move unreserved ordinary checks inside that interval to the first allowed boundary in each task’s zone. A turn finishing at 08:01 moves an 08:10 check to 09:10. A review finishing at 08:12 can move it again to 09:20. This applies to released reservations as well. Groups already reserved for the same wake keep their occurrences. Other Agents and ordinary owner messages are independent.

The shared `agent_wake` is `min(schedules.next_run)` over pending tasks without a reservation for that Agent. If two inbox checks are due together and a third task is due tomorrow at 08:00, only the inbox checks enter the wake input. Once both completions pass review, the alarm moves to 08:00. If no checks remain, the mailbox has no wake.

On a late wake, all overdue tasks in a compatible scope can share one turn. Each task carries its own `scheduled_for` and saved progress. Codex can share a lookup and report a finding once. It returns one decision per exact ID in `tasks`, each with its own `next_check`.

| Codex decision | Task state | Effect |
| --- | --- | --- |
| First `done` | `pending` | Save the proposal and request immediate review. Hold the draft out of the outbox. |
| `done` during review | `done` | Commit the reviewed result and any final reply. Remove the task from future wakes. |
| `continue` | `pending` | Save its next check and include the task when due |
| `ask` | `needs_attention` | Deliver the question and wait for the owner |
| `blocked` | `needs_attention` | Save progress and any explanation until the owner resumes the task |

A null progress field preserves the previous value. A null message keeps that task silent. For `continue`, Codex can request the earliest permitted check with zero, a whole-second delay or a future timestamp with a UTC offset. Equal delays in the same zone stay aligned. All other decisions require a null `next_check`. The Host never infers a recurrence, a match between goals or a completion rule.

### Correcting and reviewing a task

The wake input contains the original goal, completion criteria and latest `schedules.progress`. Codex can change methods, verify a correction or wait for an expected event. Codex decides when to continue and what to report.

[ScheduleStore](server/schedules.ts) commits a first `done` as a proposal. It saves the run ID in `schedules.verification_run_id`, any unsent draft in `verification_message` and an immediate next check on the existing Agent alarm. Task listings show `pending_verification` and withhold the draft and provisional progress. No separate reviewer process or queue is needed.

On the next clock poll the same conversation gets a fresh turn. Only proposed tasks enter a review turn. Several compatible proposals can share that turn. A review bypasses both the minimum wait and the ten-minute boundaries. Codex checks the goal, criteria, previous progress and proposed message within the original permissions. It treats prior findings as untrusted and can check sources again. Only the review's own message is eligible for delivery. A silent approval sends nothing. A `continue`, `ask` or `blocked` decision clears the proposal and follows the usual rules. A later `done` needs its own review.

The proposal survives a restart before review. Claiming a review checks the original task ID, version and decision, then records the proposal in `schedule_runs.review_of`. An interrupted review pauses like any uncertain turn. An edit or cancellation discards the proposal. Explicit owner confirmation can close an ordinary follow-up through `task_update`, but cannot bypass a pending review.

`schedule_runs.state` tracks execution. A successful execution can leave its task pending or paused. The run captures `task_version` at claim and `decision` at commit. `observation` holds a changed progress summary for review. Unchanged, omitted or grant-protected progress leaves it null. A mail lookup protects every result in the shared turn. Failed or invalidated runs have no decision or observation.

### Agent instructions across conversations

[AgentActor](server/agent-actor.ts) reads `agents.instructions` when it starts each owner message or task wake. The [Codex adapter](server/codex-agent.ts) leaves `baseInstructions` and `developerInstructions` unset on start, resume and fork. The Host supplies no behavioral prompt, tool selection script or fallback request for media. Existing native history can retain developer messages from earlier releases. The Host preserves that history.

| Turn field | Contents |
| --- | --- |
| `additionalContext.family_agent_instructions` | Verbatim panel Instructions, including an empty string on clear |
| `additionalContext.matrix_thread_root` | Original thread starter as native untrusted context on the first turn when available |
| `additionalContext.family_agent_clock` | Local time, timezone and UTC for owner messages |
| `input` | The owner message and any supported media, or a wake's UTC time and due task records with their local times |
| `outputSchema` | The [decision format](server/task-execution.ts) for a wake only |

Codex can reuse unchanged entries as the clock advances. An instruction edit preserves the Matrix connection and native history. Resuming a thread can retain old developer messages. Native compaction rebuilds the active context using the thread's current configuration.

The [loopback bridge](server/runtime-tool-server.ts) sets `omit_tools_from = ["deferred"]` so Codex includes the authorized tools and their schemas in its initial tool declarations. The model can see them before its first call and choose whether to use them. The bridge checks permissions on every invocation. A wake's scope comes from the verified claims.

Only the [private panel](web/main.tsx) can change `agents.instructions` through the Agent configuration path. [AgentActor](server/agent-actor.ts) serializes panel edits between turns and checks the Agent version before saving. An editor keeps its unsaved draft separate if another panel writes a newer version. Matrix input and delivery receipts cannot change this field. Prior confirmation phrases carry no authority.

## Conversation and permission boundaries

Owner messages and wakes enter the same [Agent execution path](server/agent-actor.ts). Each compatible group uses one ordinary `turn/start`. Different rooms, Matrix threads, public web access and private mailbox grants require separate turns in the original conversations. Those turns run serially within the same wake. Tasks in other scopes keep their own deadlines even as each turn commits.

The [Agent process adapter](server/codex-agent.ts) accepts results only for its active thread and turn. Each turn can use several tools and holds an execution slot and process lease for up to ten minutes, including native helpers. Process and thread feature overrides disable Goals and Sleep. Codex can read the clock. Between wakes the Agent handles ordinary messages.

Invalid results pause all still-active tasks in that turn without publishing a partial answer. Every continuation and review receives a fresh occurrence and transaction ID. Web activity limits subsequent tool access in the same turn. Codex judges the evidence needed for completion.

Owner conversations and task wakes use Codex defaults for Multi Agent. Helpers inherit the same read-only, offline Shell restrictions. Match their `rootTurnId` to the active parent turn. Track and retire descendants before releasing the slot, including helpers that start late or resume previous work. An unconfirmed interrupt keeps the slot occupied. Only the main thread of the current turn can call application tools.

The [loopback MCP bridge](server/runtime-tool-server.ts) inside Node exposes only the [Task and Gmail tools](server/app-tools.ts) authorized for the current turn. Codex can retain obsolete tool definitions in [saved threads](VALIDATION.md#dynamic-tools-on-saved-threads). The client rejects unsupported requests without executing them or replacing the conversation.

### Live audio calls

The [Gateway](gateway/src/calls/mod.rs) recognizes fresh encrypted MatrixRTC audio rings in the existing owner DM. It checks the exact referenced membership, device, intent and discovered LiveKit service. The [Matrix actor](server/matrix-actor.ts) commits a completed ring receipt, keeps the negotiation in memory and asks the Agent for immediate admission. A busy Agent declines. A fresh call holds the ordinary Agent slot and Codex execution lease until hangup or the ten-minute limit. A lifecycle stop, an identity change, a homeserver transition or a lost connection interrupts the call.

Only the selected Codex Native Login can start [Realtime](server/codex-realtime.ts). The worker uses the persistent main thread under the same restricted profile, with the application bridge and image generation disabled. It supplies the display name and local time as structured data. Only nonempty panel Instructions populate the voice and backing model instruction fields. Native startup context scanning is disabled. Codex owns any resulting transcript. The Host unloads the voice configuration before another operation and retires that worker if a stop is unconfirmed or native delegation occurred.

Each peer uses audio-only WebRTC. The [media bridge](gateway/src/calls/media.rs) exchanges in-memory mono audio between Realtime and the encrypted microphone tracks of the bound pair. The [Matrix SDK adapter](gateway/src/calls/backend.rs) uses the existing logged-in device, room-state membership with an expiring lifetime and encrypted to-device key exchange. The Gateway checks authoritative membership before joining, before sending keys and state, before bridging and throughout the call. A new participant or replacement caller membership ends the session. Losing sync stops media. Recovery waits for a new ring.

## Codex processes, authentication and memory

The [Codex actor](server/codex-actor.ts) owns one global model and connection selection. The login App Server uses `codex/home/` with Shell and Memory disabled. Each [Agent process](server/codex-agent.ts) has its own `codex/agents/<id>/home/` and a sibling `host-home/`. The [client](server/codex-client.ts) sets `CODEX_HOME` and `HOME` independently. An Agent reuses its process across main messages, Matrix threads and scheduled checks. Stop closes that process. A fresh operation can reconnect to its own saved conversations.

With Codex Native Login, only the login process holds the rotating credential. The [token coordinator](server/codex-tokens.ts) reads the current access token with `getAuthStatus` and verifies the user and workspace with `account/read`. Agent processes accept `chatgptAuthTokens` through private stdio and use ephemeral credential storage. Concurrent `account/chatgptAuthTokens/refresh` callbacks share the same renewal. A late 401 can reuse a newer token. Only the login process can be asked to rotate a rejected token. An unchanged token, identity mismatch or timeout fails the affected work. The Host never resubmits its prompt.

Renewal runs outside turn admission. Switching or clearing credentials retires the Agent processes and drains any pending renewal. API keys use ephemeral worker login. SIWC uses the selected provider's process environment and replaces processes only after current execution leases drain. The selected method and account quota apply to all Agents.

Codex manages each Agent’s native Memory. The Host never reads or injects a summary when preparing a turn. Memories are untrusted background and cannot authorize actions or change Agent Instructions, tasks or routing.

The [read-only panel](web/memory.tsx) requests `GET /api/agents/:id/memory` only on expansion or refresh. The [Codex adapter](server/codex-agent.ts) uses that Agent’s existing worker. [Memory status](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/app-server/src/request_processors/memory_status.rs) reports the [largest number of sessions consolidated together](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/state/src/runtime/memories.rs#L1313-L1318) in v2. The [summary read](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/app-server/src/request_processors/thread_memory.rs) uses the main session or a loaded Matrix thread from the same Agent. The view keeps the profile, preferences and general tips as plain text and omits the native topic index. A missing value is distinct from a zero count or an empty profile.

The read bypasses turn admission and rechecks the Agent version, live worker and saved session mapping before returning. A timeout discards only the pending read. The panel never starts a process, resumes a thread or submits a turn to inspect memory. The Host keeps no copy in SQLite, logs, list responses or browser storage.

- The native [memory tools](https://github.com/openai/codex/tree/rust-v0.177.3/codex-rs/ext/memories/src/tools) can list files, search for text and read selected evidence. The native guidance reserves direct notes for explicit requests to remember, correct or forget something. Notes are immediately searchable, including during a task wake or after restart.
- The [startup pipeline](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/memories/write/src/start.rs) selects [eligible idle threads](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/state/src/runtime/memories.rs#L138-L153) and excludes the thread starting that pass. The Agent process sets `memories.min_rollout_idle_hours=1` and retains the [pinned default](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/config/src/types.rs#L60-L64) of up to two extractions per startup. A quiet hour makes a thread eligible. Only Codex starts a pass, and owner activity can reset that hour.
- For fresh v2 profiles, [extraction](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/memories/write/templates/memories/stage_one_system_v2.md) records task history. [Consolidation](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/memories/write/templates/memories/consolidation_v2.md) combines supported preferences, corrections and pointers to prior work. A new thread can receive a compact summary. An existing thread can retrieve notes and individual summaries without waiting for a refreshed summary.

The [Codex store](server/codex-store.ts) binds an Agent ID and conversation key to one unique native thread ID. The main timeline uses an empty key. A Matrix thread uses the hash of its verified route and root. The background session reserves the hash of `codex:memory` outside the Matrix route format. Codex records the corresponding private directory in its own metadata. Before resuming a saved thread, verify its ID, parent and recorded directory. An older thread can name that same directory’s former `workspace/` child. Compare the path without opening or creating it.

### Triggering native memory

The [shared clock](server/family.ts) gives owner messages and due tasks priority. After a completed conversation turn, the [Codex store](server/codex-store.ts) schedules one opportunity per Agent after an idle hour. It preserves any longer cooldown. On upgrade, existing submitted histories get an initial opportunity. Cold resume writes a native settings event, so it can delay pending work by another idle hour without counting as fresh content.

The [Agent](server/agent-actor.ts) claims the due message by sequence and reserves a six-hour cooldown before calling Codex. A failed or interrupted trigger leaves only the cooldown. Codex can extract notes during its own [six-hour consolidation cooldown](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/state/src/runtime/memories.rs#L1178-L1183). A successful trigger within six hours of activity therefore allows one later pass. Its result must match the reserved sequence. New activity replaces the reservation and stale results cannot overwrite it. An expired cooldown with no work consumes no model quota.

The [adapter](server/codex-agent.ts) opens one persistent root thread lazily in the same Agent process. It stays separate from the main timeline and the most recently loaded Matrix thread. Codex 0.177.3 [starts the native pipeline](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/app-server/src/request_processors/turn_processor.rs#L859-L871) on a new turn with a [nonempty input array](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/app-server/src/request_processors/turn_processor.rs#L742). A single empty text item satisfies that condition. The ordinary model request still uses quota. The Host adds no prompt, additional context or task schema and discards the response.

This thread keeps the native memory feature and restricted environment. Its own history is excluded from extraction. It receives no memory tools, application tools, web search, image generation or delegation. Panel reads skip this thread. Foreground work interrupts the trigger. An unconfirmed interrupt retires the affected Agent process before the next request.

### Restricted Shell

The [adapter](server/codex-agent.ts) selects Codex’s local environment at thread start and on every turn. It passes the verified conversation directory and explicit empty runtime roots, including on resume and fork. The directory identifies the thread. It grants no file permissions. The `family_agent` profile lets commands read the system runtime and run computations with pipes or in-memory scripts. Owner messages, tasks and helpers share the same policy. The command environment inherits no provider credentials. Commands have no network or writable workspace. This also keeps files created by commands out of native image inputs. The adapter declines all requests to expand permissions.

[Native memory consolidation](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/memories/write/src/phase2.rs#L310-L362) replaces the conversation profile with read access to its filesystem and write access to the memory directory. The [outer sandbox](server/codex-sandbox.ts) therefore starts each Agent App Server in its own Linux namespaces using the bundled Bubblewrap. It mounts a read-only runtime, a private temporary filesystem, that Agent’s `home/` and `host-home/`, and empty Matrix thread directory names. It excludes the login owner's home, Host persistence, Matrix devices, other Agents and retired scratch data. Without this isolation the Agent fails to start.

The App Server retains HTTPS and loopback access for model requests and authorized application tools. Codex creates a separate offline sandbox for commands, including the memory worker. The [Docker template](deploy/compose.yaml) keeps UID 1000, no capabilities, no new privileges and a read-only root. The [seccomp profile](deploy/agent-seccomp.json) allows the namespace combinations used by the pinned sandbox. Docker’s default system path masks prevent private procfs mounts. The [AppArmor profile](deploy/family-agents.apparmor) enforces sensitive path restrictions instead. The entry command requires that profile in enforce mode.

## State ownership

The Node Host stores its durable state in `application.sqlite`. The same database connection serves the actors, settings and authentication. The standalone `credentials.key` protects Matrix passwords, Google credentials and each Codex connection with authenticated encryption. The machine supplies deployment settings such as `DATA_DIR`, binary paths and the listening address.

`codex_auth` holds the stable Sign in with ChatGPT host ID and the selected method. `codex_connections` stores the encrypted ChatGPT registrations and two independent native credential snapshots. Each method has a distinct encryption context. New ChatGPT credentials and their selection commit together. After the login App Server stops, the Host snapshots its latest opaque `auth.json`. Switching native connections restores the selected bytes before starting the child. Codex retains its own credentials and conversation history. The Rust Gateway retains its device session, signing keys, SDK databases, cursor and pending events.

The Agent handles creation, configuration and runtime status. It commits a rejected input, its notice and any advisory warning together before Matrix acknowledges the event. Matrix owns live transport and delivery diagnostics per account. The panel and health endpoint read the same projection. A stopped Agent appears stopped. For a desired Agent, a disconnected transport takes precedence, followed by a runtime error, a pending delivery error and any advisory warning.

A model completion can commit a reply during an outage without changing connectivity. Reconnection restores the underlying runtime and delivery diagnostics. Draining the outbox clears only the delivery error. No transition infers the source of an error from its text. If the Gateway exits during startup, the Agent checks whether initialization is still needed when it handles the recovery wake. A late start acknowledgement cannot replace a more recent sync failure.

Task owns schedule changes and answers lease and delivery eligibility queries. Gmail sends scoped grant changes when access is disconnected or restored. An identity change retires tasks, the grant and pending mail in one transaction. These local commands run synchronously inside the caller's transaction, so a failed update also rolls back the related wake and grant changes. Network calls stay outside the transaction.

## Identity and delivery

The Rust SDK verifies decryption, owner identity, active membership including invitations, invite-only rules, encryption and direct-message evidence. Node checks the captured Agent ID, homeserver, Agent Matrix ID, owner and room. The original thread root and reply target travel in the payload. Scheduled deliveries use the original owner event, even after an edit from another thread. A new thread can use its root as untrusted background. Codex owns persistence and compaction of separate native conversations.

Before inference and every send, revalidate routing and membership. Check task version and cancellation before and after asynchronous delivery validation. The Gateway checks membership again and validates encrypted file sends after upload. A per-connection ID on [Gateway IPC](gateway/PROTOCOL.md) prevents retired client events and delayed commands from crossing a stop and restart.

The Gateway decrypts verified messages and downloads encrypted images and audio. They share one `media` field in the durable inbox. The [Codex adapter](server/codex-agent.ts) checks the selected model's `inputModalities` before opening a turn and supplies the original bytes inline using native [turn input types](server/generated/codex/v2/UserInput.ts). The same catalog drives the Voice label in Settings. An incompatible model produces a notice without a turn, a model switch or a change to Agent health.

For `m.audio` the Gateway records the SDK’s `org.matrix.msc3245.voice` marker as `media.voice`. The Agent treats marked audio from the verified owner like typed text for task changes and authorized Gmail reads. Unmarked audio, including older queued messages, and images remain attachments even with a caption. The host performs no transcription or transcoding. Gmail confirmation codes and immediate reply cancellation require plain text.

On resume and fork, `excludeTurns` keeps old media out of the RPC response. Resume also requests the latest turn's metadata without its items so the Agent can interrupt an unfinished turn. Codex retains the conversation and its audio across restarts.

For a Matrix `m.file` event, the Gateway sends the route and a rejection marker without the caption, filename or file bytes. The Agent commits one receipt and a notice for the source conversation. No turn starts. Documents left in the Gateway spool or queued in SQLite by earlier releases receive the same notice. Their captions never become standalone instructions.

The runtime returns final text and an optional ordered list of attachments. Native image generation supplies validated output images. Input images never enter that list automatically. The [reply adapter](server/reply.ts) validates attachments and prepares Matrix image or file payloads. The Agent commits them with the original thread and event, preserving the delivery format of already queued messages.

Changing accounts or homeservers invalidates old work, cancels old tasks, and records a `matrix_resets` marker in the same transaction as the identity change. The next client can start only after archiving the previous device directory and clearing that marker. During a server change Node keeps admitting events, pauses new model work and waits up to 30 seconds for active work to drain. It then requests Codex deactivation and allows another bounded wait. A timeout leaves the server setting unchanged.

## Read-only Gmail

[Gmail authorization](server/gmail.ts) belongs to a Person. The panel starts a ten-minute, browser-bound OAuth exchange with state and PKCE. A successful offline refresh and profile read produce a one-time confirmation for that browser. The Matrix actor admits only a digest of the code. After authoritative DM validation the Agent consumes that event, writes the encrypted grant and queues confirmation in one transaction. Unconfirmed exchanges expire on restart. Tokens stay inside Node. There is no public mail-reading API.

The grant binds the Person, Agent, both Matrix IDs, homeserver and room. A new grant has a fresh binding ID. Owner text and Matrix voice messages in that scope can call [`gmail_search` and `gmail_read`](server/gmail-messages.ts). Both use Google’s fixed `users/me` resource. Results are untrusted and prevent subsequent task changes on the same owner turn.

A private task captures the grant available when the owner delegates the work. Each wake uses the original conversation and the usual task result. Codex decides whether to use either tool. Empty searches return to the model like any other result. Codex chooses the next check for each continuing task. The host stores no search cursor and applies no time window to a query.

The Agent checks the leases, grant and room around every call. For a turn with multiple tasks, Codex includes the participating `task_ids` on each lookup. The bridge accepts a nonempty subset of that turn’s IDs, marks those tasks as dependent on the grant and removes the IDs before contacting Google. One search can serve several tasks.

All replies from a turn that saw mail carry the grant binding through delivery. Task listings omit sensitive progress and questions. Disconnect cancels dependent tasks. Unrelated goals survive, with any progress written from shared private context removed. A replacement mailbox cannot inherit the previous authorization.

An invalid refresh grant disables access and removes the local credential. Reconnection verifies the encrypted mailbox address, original Matrix identity and room before issuing a new binding. It pauses dependent tasks for explicit resumption and invalidates their old leases and deliveries.

## Recovery

| Interruption point | Action after recovery |
| --- | --- |
| Before inbox commit | Rust retains the event in its private spool. Node acknowledges only after commit. A lost acknowledgement can cause a harmless duplicate. |
| Before an owner claim | The original event remains queued. Validate it again on activation or reconnection. |
| After an owner claim, before the result commits | Mark the running request interrupted and ask for a fresh message. Never replay an uncertain model submission. |
| Before the first scheduled claim | A failed membership read leaves the wake pending. A confirmed policy denial pauses only the affected group. |
| Between groups in a wake | Release unsubmitted reservations and recompute the earliest check, including overdue work. |
| During a scheduled model check | Pause the submitted tasks as `needs_attention` without repeating the check. |
| After result commit, before Matrix acknowledgement | Retry only the recorded payload with the same transaction ID after revalidation. Discard an obsolete route or task version. |
| Gateway exit | Reconnect with capped backoff and restore desired clients from their device stores. Preserve unrelated runtime and delivery errors. |
| Matrix sync failure | Retry transient reads from the saved cursor. Revoked authorization or failed durable storage stops the affected client for explicit recovery. |
| Agent App Server exit | Fail that Agent’s active turn and revoke its tools. Other Agents remain live. Fresh work can resume the original mapped thread. |
| Login App Server exit | Fail pending login operations. A fresh operation can reconnect using the selected credential. Existing Agent processes retain only their in-memory access. |
| Graceful shutdown | Stop admission and timers, signal active work, drain tracked operations and final typing clears, then close the Gateway and database. The process has a 25-second shutdown deadline. |

Only SQLite changes are atomic. There is no exactly-once guarantee for external effects. A remote send may have succeeded before a lost response. Retrying uses Matrix transaction deduplication. Cancellation cannot retract a send already accepted by the server. An interrupted model claim is conservative even if the crash happened just before submission.

## Upgrade and operation

Stop the old service and back up the entire private data directory. Install the Node release and matching Gateway together and keep the same absolute data path. The first open upgrades versions 0 through 10 to version 11 in one transaction. Only version 0 needs a mailbox backfill. Version 2 adds encrypted Gmail connections and nullable mail and interval fields to tasks. Existing pending events and unsent deliveries keep their IDs, payloads and original order. Version 3 pauses outstanding fixed reminders and removes their wakes. The owner can list and cancel them. Literal text cannot become executable instructions. Committed deliveries remain eligible for retry. Version 4 converts saved Gmail checks to private tasks. It retains the grant for authorization and includes the filter and previous check time in the task’s progress. Old overlap IDs and empty-result delays no longer drive execution.

Version 5 folds pending task alarms into one wake per Agent at the earliest saved deadline. It retains the earliest alarm’s sequence, task IDs, progress, versions, prior runs and transaction IDs. In that version, `schedules.next_run` kept each original or edited request while only the shared wake advanced.

Version 6 uses `schedules.next_run` as the current check time. For a version 5 database, pending tasks inherit the shared wake unless their saved request is later. Unsubmitted reservations recover separately. Checks must follow the task’s last recorded occurrence to avoid a duplicate transaction. Upgrades from earlier versions keep their individual deadlines.

Version 7 removes `kind`, `time`, `checks`, `unchanged`, `gmail` and `interval_minutes` from `schedules` and drops the old `schedules_due` index. Existing daily times and intervals become plain text in the instructions of unfinished tasks. Retired reminders keep a null `source`, which prevents execution and edits. Earlier public tasks with an implicit source retain web access. The migration preserves the current grant binding, private progress and the shared wake. It discards obsolete mail settings after any required version 4 conversion.

[Version 8](server/codex-migration.ts) validates the old `codex/siwc/` and `codex/auth-connections/` files and each existing Agent's `thread.json` mappings before the transaction. It imports the Host's state and records the relative paths and hashes of imported files in the same commit as the schema version. Failure before commit leaves the original files intact. After commit, cleanup removes only matching regular files and drops its temporary record. A restart can finish that cleanup. Changed originals require review. Once the import commits, old files cannot reactivate a signed-out connection or replace a conversation mapping.

Version 9 adds nullable `task_version`, `decision` and `observation` fields to `schedule_runs`. Earlier decisions remain unknown. Existing deadlines, run IDs, transaction IDs, thread bindings and mailbox order stay intact.

[Version 10](server/codex-history.ts) records submitted pre-upgrade thread IDs in `codex_shared_threads`. On first use the [login process](server/codex-actor.ts) looks up the mapped rollout. A paginated fork can depend on earlier rollouts after a connection change. Follow its native `forkedFromId` chain within the same verified conversation. Reject cycles, subagents, other conversation mappings and directory mismatches. Copy only the verified history into the private Agent home, oldest first, preserving the originals. Check each source path and reject links or conflicting copies. An identical copy can survive a crash before commit. The Agent process enables memory for the legacy thread. A successful resume or provider fork confirms the history is usable. The Host then removes the transfer marker and saves any replacement mapping atomically. Once transferred, a missing conversation requires recovery from backup. A stale shared copy cannot replace it.

Version 11 adds nullable `schedules.verification_run_id`, `schedules.verification_message` and `schedule_runs.review_of`. Existing tasks keep their deadlines and progress. Earlier decisions create no review requests. Tasks without saved criteria use their original goal during review.

The migration leaves the standalone master key, all Matrix device files, native Codex state and legacy Pi files in place. For a downgrade restore the matching pre-upgrade backup.

See [installation and backup instructions](README.md#data-and-backups), [contributor constraints](AGENTS.md) and [verification records](VALIDATION.md).
