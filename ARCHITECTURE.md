# Family Agents architecture

Family Agents runs one Node.js process per private data directory. It serves the React panel and Hono API, runs the actor host on SQLite, and supervises one Matrix Gateway and one Codex App Server. The Matrix client remains the conversation interface.

```text
  Owner's Matrix client                     Private panel
           ↕ E2EE                                 ↕ HTTP
  Existing homeserver                         Hono API
           ↕                                      ↕
  Rust Gateway ← JSONL → Matrix actor  ↔  Agent per assistant  ↔  Codex actor ← RPC → App Server
                             ↑                   ↕
                             └─── outbox ──── Task per ID
                                                 ↑ timed wake
                        SQLite state and pending actor messages
```

The arrows show logical communication. Node supplies the selected account credentials at startup. Only the Gateway authenticates with Matrix, manages devices and performs E2EE. The Codex adapter owns the private App Server connection, native history, tool registrations and authentication changes. A Task wakes its Agent and commits the Agent’s decision, including any outbound reply.

## Actor, message and transaction

[`actor-host.ts`](server/actor-host.ts) provides durable mail, synchronous transactions, transient command serialization and activation tracking. An address pairs a kind with a stable logical ID. An actor's private state lives in its existing domain tables or in the active protocol session. [`family.ts`](server/family.ts) connects the actors to the panel, supplies the Agent factory, serializes global settings writes and coordinates shutdown.

| Actor | Identity and state | Inputs and results |
| --- | --- | --- |
| [Task](server/task-actor.ts) | Task ID, `schedules` and `schedule_runs` | Owner commands, wakeups, eligibility and leased results. Holds at most one next wake for the Agent. |
| [Agent](server/agent-actor.ts) | Agent ID, configuration, `inbox`, active turn token and cancellation signal | Owner events, checks, control commands and correlated model results. Commits replies or delegates a result to the originating task. |
| [Codex](server/codex-actor.ts) | One shared process, private native thread mappings and active thread/turn pairs | RPC submissions, early notifications, tool calls, interrupts, timeouts, authentication changes and disconnects. Returns a result to the initiating Agent. |
| [Matrix](server/matrix-actor.ts) | One Gateway, connections and `outbox` ordered per Agent account | Admits verified events, validates routes, controls typing, sends encrypted messages and attachments, and acknowledges delivery. |

A durable receive is a short synchronous step. Read the pending envelope, consume it by its sequence and address, update state, and post outgoing messages or retire an address in one SQLite transaction. An exception rolls back the entire transition. Nested storage operations use savepoints. A handler can post more work, including a future message to itself. The next receive runs after the current step. All network, subprocess and model operations run outside these transactions.

The host stores only pending work in `actor_messages(seq, actor, target, key, at, body)`. Immediate messages use `at = 0`. A scheduled message has a UTC deadline in milliseconds. The same table holds all three durable paths.

| Address | Message key | Durable data |
| --- | --- | --- |
| `agent`, Agent ID | Matrix event ID | Captured route plus a reference to the immutable inbox payload |
| `task`, task ID | `wake` | Task version at the deadline in `schedules.next_run` |
| `matrix`, Agent ID | Matrix transaction ID | Captured route plus a reference to the immutable outbox payload |

A pending key is unique at its address. Identical sends coalesce and conflicting sends fail. The sequence changes when a key is reused, so a stale receive cannot consume its replacement. Inbox receipts, task creation keys, occurrence records and outbox rows remain after mailbox consumption to enforce domain idempotency. Attachment bytes stay in the payload tables.

Only work that must survive a restart enters this mailbox. Typing, RPC frames, validated tool calls, lifecycle requests and asynchronous completions are transient. Their durable consequences commit before the application reports success. A new Agent or Task is created by inserting its state and any initial mail. A stopped Agent retains queued work. Cancelling a task retires its wake. Deleting an Agent removes its pending work and invalidates its tasks. Dormant tasks need no timer, worker or object.

## Ordering and effects

- SQLite serializes writes on one connection. Ready messages are read in deadline and sequence order. The host keeps one live instance per busy Agent ID until the last overlapping command or signal settles. The main timeline, all its Matrix threads and model checks share one execution slot. Other Agents can progress during inference.
- Ordinary input acquires its position when the inbox commit succeeds, independently of the Gateway acknowledgement. Each queued command captures the last immediate inbox sequence for its Agent. Only adjacent waiting inbox wakeups of the same kind can merge. A wakeup reads through its captured sequence even if more mail arrives before execution. For example, if A runs while B, Stop and C arrive in order, B can finish before Stop. C stays queued until Start. The same limit applies when a scheduled check reviews incoming owner instructions before publishing.
- Control inputs can reach an active Agent while a model runs. Completion must match the active token. Cancellation captures the turn at admission and matches its room and thread after validation. The original input is already claimed when a turn becomes active. The Agent commits the cancellation receipt before interrupting it. A delayed cancel cannot interrupt a later turn. Typing clears before publication or the next turn.
- Codex multiplexes independent native threads. Each request belongs to a specific process connection. The adapter discards responses from a retired connection, buffers early notifications until the turn ID is known and revokes per-turn capabilities on completion or cancellation. Only a current owner turn can authorize mutations. Task wakes cannot manage tasks. An authorized private wake can use the same two read-only Gmail tools as the owner.
- One clock checks due wakes every second. A task has at most one current wake or running lease. Paused Agents retain deadlines. A late wake runs once. The goal, bounded progress and next deadline stay in [`ScheduleStore`](server/schedules.ts) across restarts and conversation compaction.
- A claim checks the captured route, wake sequence, version and occurrence, then consumes the wake while recording a fresh run ID and stable transaction ID. A stale result cannot update a new lease. [Task result validation](server/task-execution.ts) checks the response shape and payload sizes. [ScheduleStore](server/schedules.ts) resolves any requested time and commits progress, the optional outbox row and the optional next wake together.
- One delivery loop per account processes outbox order. It retries on activation, fresh work and a shared 15-second sweep. A failed head delivery can delay later messages for that account.

## How an Agent chooses its next wake

An owner delegates a goal in Matrix. Codex can do ordinary work in the same request. For work that needs a separate wake, Codex calls `task_create` with self-contained instructions, including any timing or notification constraints. It can choose a delay in seconds, an absolute time with a UTC offset, or the next available turn by omitting both. The shared clock never calls a model to decide which tasks are due.

The wake enters the same Agent slot as a conversation turn. Codex receives the saved goal, the scheduled time, the current clock, the timezone, progress and any completion criteria. It decides what evidence is sufficient and whether it needs input from the owner. The Host applies that decision directly.

| Codex decision | Task state | Next wake |
| --- | --- | --- |
| `done` | `done` | None |
| `continue` | `pending` | One delay from commit or a future timestamp supplied in `next_check` |
| `ask` | `needs_attention` | None, send the question to the owner |
| `blocked` | `needs_attention` | None, retain any progress and deliver any supplied explanation |

Zero seconds requests the next available turn. Repeated progress, elapsed time and prior run counts never change the decision. A null progress field keeps the last saved value. A null message keeps the wake silent. The Agent cannot change its authorization, rewrite the goal or create work for a different task.

## One turn per message or wake

Owner messages and task wakes enter the same [Agent execution path](server/agent-actor.ts). Each model request submits one `turn/start`. The [Codex adapter](server/codex-actor.ts) accepts results for that thread and turn. The turn can include many tool calls. It holds one execution slot and a process lease for up to ten minutes, including any native helpers. The shared process and thread feature overrides disable Goals and Sleep. Codex can read the clock. Only a saved task can schedule another wake.

Each wake holds one occurrence lease. Even an immediate wake gets a fresh occurrence, transaction ID and turn. Between wakes the Agent can handle other work. Invalid results pause the task. Web activity limits subsequent tool access in the same turn. The Host does not collect search URLs to judge task completion.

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

A private task captures the grant available when the owner delegates the work. Each wake uses the original conversation and the usual task result. Codex decides whether to use either tool. Empty searches return to the model like any other result. Only Codex chooses the next wake. The host stores no search cursor and applies no time window to a query.

The Agent checks the current lease and room around every call. The first use records the task’s dependency on that grant before the lookup. Task listings omit private progress and questions. Ordinary mail replies and results from tasks that used the grant carry its binding ID in the outbox. Delivery checks that binding again. Disconnect cancels only dependent tasks. Other tasks cannot inherit access to a replacement mailbox.

An invalid refresh grant disables access and removes the local credential. Reconnection verifies the encrypted mailbox address, original Matrix identity and room before issuing a new binding. It pauses dependent tasks for explicit resumption and invalidates their old leases and deliveries.

## Recovery

| Interruption point | Action after recovery |
| --- | --- |
| Before inbox commit | Rust retains the event in its private spool. Node acknowledges only after commit. A lost acknowledgement can cause a harmless duplicate. |
| Before an owner claim | The original event remains queued. Validate it again on activation or reconnection. |
| After an owner claim, before the result commits | Mark the running request interrupted and ask for a fresh message. Never replay an uncertain model submission. |
| Before a scheduled model claim | A failed membership read leaves the same wake pending. A confirmed policy denial pauses the task. |
| During a scheduled model check | Pause as `needs_attention` without repeating the check. |
| After result commit, before Matrix acknowledgement | Retry only the recorded payload with the same transaction ID after revalidation. Discard an obsolete route or task version. |
| Gateway exit | Reconnect with capped backoff and restore desired clients from their device stores. Preserve unrelated runtime and delivery errors. |
| Matrix sync failure | Retry transient reads from the saved cursor. Revoked authorization or failed durable storage stops the affected client for explicit recovery. |
| Codex exit | Fail active turns and revoke their tools. Fresh operations may restart the process and resume mapped history. |
| Graceful shutdown | Stop admission and timers, signal active work, drain tracked operations and final typing clears, then close the Gateway and database. The process has a 25-second shutdown deadline. |

Only SQLite changes are atomic. There is no exactly-once guarantee for external effects. A remote send may have succeeded before a lost response. Retrying uses Matrix transaction deduplication. Cancellation cannot retract a send already accepted by the server. An interrupted model claim is conservative even if the crash happened just before submission.

## Upgrade and operation

Stop the old service and back up the entire private data directory. Install the Node release and matching Gateway together and keep the same absolute data path. The first open upgrades versions 0 through 3 to version 4 in one transaction. Only version 0 needs a mailbox backfill. Version 2 adds encrypted Gmail connections and nullable mail and interval fields to tasks. Existing pending events and unsent deliveries keep their IDs, payloads and original order. Version 3 pauses outstanding fixed reminders and removes their wakes. The owner can list and cancel them. Literal text cannot become executable instructions. Committed deliveries remain eligible for retry. Version 4 converts saved Gmail checks to private tasks. It retains the grant for authorization and includes the filter and previous check time in the task’s progress. Old overlap IDs and empty-result delays no longer drive execution. Existing Agent tasks keep their deadlines, progress and prior timing preferences. The Agent decides whether to schedule another wake. The migration leaves credential files, Matrix device and crypto stores, native history, thread mappings and legacy Pi files in place. A failed migration rolls back. For a downgrade restore the matching pre-upgrade backup.

See [installation and backup instructions](README.md#data-and-backups), [contributor constraints](AGENTS.md) and [verification records](VALIDATION.md).
