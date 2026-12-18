# Family Agents architecture

Family Agents runs one Node.js process per private data directory. It serves the React panel and Hono API, runs the actor host on SQLite, and supervises one Matrix Gateway and one Codex App Server. The Matrix client remains the conversation interface.

```text
  Owner's Matrix client                     Private panel
           ↕ E2EE                                 ↕ HTTP
  Existing homeserver                         Hono API
           ↕                                      ↕
  Rust Gateway ← JSONL → Matrix actor  ↔  Agent per assistant  ↔  Codex actor ← RPC → App Server
                             ↑                   ↕
                             └─── outbox ──── Tasks per Agent
                                                 ↑ timed wake
                        SQLite state and pending actor messages
```

The arrows show logical communication. Node supplies the selected account credentials at startup. Only the Gateway authenticates with Matrix, manages devices and performs E2EE. The Codex adapter owns the private App Server connection, native history, tool registrations and authentication changes. Codex chooses when to check each task. Each Agent has one wake at the earliest pending check.

## Actor, message and transaction

[`actor-host.ts`](server/actor-host.ts) provides durable mail, synchronous transactions, transient command serialization and activation tracking. An address pairs a kind with a stable logical ID. An actor's private state lives in its existing domain tables or in the active protocol session. [`family.ts`](server/family.ts) connects the actors to the panel, supplies the Agent factory, serializes global settings writes and coordinates shutdown.

| Actor | Identity and state | Inputs and results |
| --- | --- | --- |
| [Task](server/task-actor.ts) | Agent ID for the wake, task IDs for `schedules` and `schedule_runs` | Owner commands, room eligibility and results. Commits progress, notifications and the next Agent wake. |
| [Agent](server/agent-actor.ts) | Agent ID, configuration, `inbox`, active turn token and cancellation signal | Owner events, checks, control commands and correlated model results. Commits replies or passes the decisions for a scheduled turn to Task. |
| [Codex](server/codex-actor.ts) | One shared process, private native thread mappings and active thread/turn pairs | RPC submissions, early notifications, tool calls, interrupts, timeouts, authentication changes and disconnects. Returns a result to the initiating Agent. |
| [Matrix](server/matrix-actor.ts) | One Gateway, connections and `outbox` ordered per Agent account | Admits verified events, validates routes, controls typing, sends encrypted messages and attachments, and acknowledges delivery. |

A durable receive is a short synchronous step. Read the pending envelope, consume it by its sequence and address, update state, and post outgoing messages or retire an address in one SQLite transaction. An exception rolls back the entire transition. Nested storage operations use savepoints. A handler can post more work, including a future message to itself. The next receive runs after the current step. All network, subprocess and model operations run outside these transactions.

The host stores only pending work in `actor_messages(seq, actor, target, key, at, body)`. Immediate messages use `at = 0`. A scheduled message has a UTC deadline in milliseconds. The same table holds all three durable paths.

| Address | Message key | Durable data |
| --- | --- | --- |
| `agent`, Agent ID | Matrix event ID | Captured route plus a reference to the immutable inbox payload |
| `task`, Agent ID | `wake` | The earliest unreserved check in `actor_messages.at`. The body is empty. |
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

Codex checks `task_list` before creating a new goal. Each pending task has a `next_check` and a `local_time`. When two goals can share work and the owner’s timing permits, Codex can copy the first task’s exact `next_check` into `at` on `task_create`. Each goal keeps its own ID, instructions, completion criteria and progress.

The shared `agent_wake` is `min(schedules.next_run)` over pending tasks without a reservation for that Agent. If two inbox checks are due together and a third task is due tomorrow at 08:00, only the inbox checks enter the scheduled prompt. When both finish, the alarm moves directly to 08:00. If no checks remain, the mailbox has no wake.

On a late wake, all overdue tasks in a compatible scope can share one turn. Each task carries its own `scheduled_for` and saved progress. Codex can share a lookup and report a finding once. It returns one decision per exact ID in `tasks`, each with its own `next_check`.

| Codex decision | Task state | Effect |
| --- | --- | --- |
| `done` | `done` | Retain the result and omit the task from future wakes |
| `continue` | `pending` | Save its next check and include the task when due |
| `ask` | `needs_attention` | Deliver the question and wait for the owner |
| `blocked` | `needs_attention` | Save progress and any explanation until the owner resumes the task |

A null progress field preserves the previous value. A null message keeps that task silent. For `continue`, Codex can request the next available turn with zero, a whole-second delay or a future timestamp with a UTC offset. Equal delays in one reply stay aligned. All other decisions require a null `next_check`. The Host never infers a recurrence, a match between goals or a completion rule.

## Conversation and permission boundaries

Owner messages and wakes enter the same [Agent execution path](server/agent-actor.ts). Each compatible group uses one ordinary `turn/start`. Different rooms, Matrix threads, public web access and private mailbox grants require separate turns in the original conversations. Those turns run serially within the same wake. Tasks in other scopes keep their own deadlines even as each turn commits.

The [Codex adapter](server/codex-actor.ts) accepts results for the active thread and turn. Each turn can use several tools and holds an execution slot and process lease for up to ten minutes, including native helpers. The shared process and thread feature overrides disable Goals and Sleep. Codex can read the clock. Between wakes the Agent handles ordinary messages.

Invalid results pause all still-active tasks in that turn without publishing a partial answer. Every continuation receives a fresh occurrence and transaction ID. Web activity limits subsequent tool access in the same turn. Codex judges the evidence needed for completion.

Persistent threads use Codex defaults for Multi Agent. Helpers inherit the same denial of local file access. Match their `rootTurnId` to the active parent turn. Track and retire descendants before releasing the slot, including helpers that start late or resume previous work. An unconfirmed interrupt keeps the slot occupied. Only the main thread of the current turn can call application tools.

The [loopback MCP bridge](server/runtime-tool-server.ts) inside Node exposes only the [Task and Gmail tools](server/app-tools.ts) authorized for the current turn. Codex can retain obsolete tool definitions in [saved threads](VALIDATION.md#dynamic-tools-on-saved-threads). The client rejects unsupported requests without executing them or replacing the conversation.

The [Codex client](server/codex-client.ts) starts the shared process in its private host home. The directory containing each `thread.json` identifies its conversation in Codex metadata. Before resuming a saved thread, verify its ID, parent and recorded directory. An older thread can name that same directory’s former `workspace/` child. Compare the path without opening or creating it.

The [adapter](server/codex-actor.ts) passes empty runtime roots on start, resume, fork and every turn. Omitting the list lets Codex select the working directory. It also selects an empty environment list at thread start and on every turn, including the first turn after a resume or fork. The `family_agent` profile denies filesystem access and command networking. Messages and task wakes use the same policy. Inline media, native tools and application tool calls remain available according to the turn’s scope.

## State ownership

The Agent handles creation, configuration and runtime status. It commits a rejected input, its notice and any advisory warning together before Matrix acknowledges the event. Matrix owns live transport and delivery diagnostics per account. The panel and health endpoint read the same projection. A stopped Agent appears stopped. For a desired Agent, a disconnected transport takes precedence, followed by a runtime error, a pending delivery error and any advisory warning.

A model completion can commit a reply during an outage without changing connectivity. Reconnection restores the underlying runtime and delivery diagnostics. Draining the outbox clears only the delivery error. No transition infers the source of an error from its text. If the Gateway exits during startup, the Agent checks whether initialization is still needed when it handles the recovery wake. A late start acknowledgement cannot replace a more recent sync failure.

Task owns schedule changes and answers lease and delivery eligibility queries. Gmail sends scoped grant changes when access is disconnected or restored. An identity change retires tasks, the grant and pending mail in one transaction. These local commands run synchronously inside the caller's transaction, so a failed update also rolls back the related wake and grant changes. Network calls stay outside the transaction.

## Identity and delivery

The Rust SDK verifies decryption, owner identity, active membership including invitations, invite-only rules, encryption and direct-message evidence. Node checks the captured Agent ID, homeserver, Agent Matrix ID, owner and room. The original thread root and reply target travel in the payload. Scheduled deliveries use the original owner event, even after an edit from another thread. A new thread can use its root as untrusted background. Codex owns persistence and compaction of separate native conversations.

Before inference and every send, revalidate routing and membership. Check task version and cancellation before and after asynchronous delivery validation. The Gateway checks membership again and validates encrypted file sends after upload. A per-connection ID on [Gateway IPC](gateway/PROTOCOL.md) prevents retired client events and delayed commands from crossing a stop and restart.

The Gateway decrypts verified messages and downloads encrypted images and audio. They share one `media` field in the durable inbox. The [Codex adapter](server/codex-actor.ts) checks the selected model's `inputModalities` before opening a turn and supplies the original bytes inline using native [turn input types](server/generated/codex/v2/UserInput.ts). The same catalog drives the Voice label in Settings. An incompatible model produces a notice without a turn, a model switch or a change to Agent health.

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
| Codex exit | Fail active turns and revoke their tools. Fresh operations may restart the process and resume mapped history. |
| Graceful shutdown | Stop admission and timers, signal active work, drain tracked operations and final typing clears, then close the Gateway and database. The process has a 25-second shutdown deadline. |

Only SQLite changes are atomic. There is no exactly-once guarantee for external effects. A remote send may have succeeded before a lost response. Retrying uses Matrix transaction deduplication. Cancellation cannot retract a send already accepted by the server. An interrupted model claim is conservative even if the crash happened just before submission.

## Upgrade and operation

Stop the old service and back up the entire private data directory. Install the Node release and matching Gateway together and keep the same absolute data path. The first open upgrades versions 0 through 5 to version 6 in one transaction. Only version 0 needs a mailbox backfill. Version 2 adds encrypted Gmail connections and nullable mail and interval fields to tasks. Existing pending events and unsent deliveries keep their IDs, payloads and original order. Version 3 pauses outstanding fixed reminders and removes their wakes. The owner can list and cancel them. Literal text cannot become executable instructions. Committed deliveries remain eligible for retry. Version 4 converts saved Gmail checks to private tasks. It retains the grant for authorization and includes the filter and previous check time in the task’s progress. Old overlap IDs and empty-result delays no longer drive execution.

Version 5 folds pending task alarms into one wake per Agent at the earliest saved deadline. It retains the earliest alarm’s sequence, task IDs, progress, versions, prior runs and transaction IDs. In that version, `schedules.next_run` kept each original or edited request while only the shared wake advanced.

Version 6 uses `schedules.next_run` as the current check time. For a version 5 database, pending tasks inherit the shared wake unless their saved request is later. Unsubmitted reservations recover separately. Checks must follow the task’s last recorded occurrence to avoid a duplicate transaction. Upgrades from earlier versions keep their individual deadlines.

The migration leaves credential files, Matrix device and crypto stores, native history, thread mappings and legacy Pi files in place. A failed migration rolls back. For a downgrade restore the matching pre-upgrade backup.

See [installation and backup instructions](README.md#data-and-backups), [contributor constraints](AGENTS.md) and [verification records](VALIDATION.md).
