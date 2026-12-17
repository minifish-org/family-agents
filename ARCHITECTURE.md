# Family Agents architecture

Family Agents runs one Node.js process per private data directory. It serves the React panel and Hono API, runs the actor host on SQLite, and supervises one Matrix Gateway and one Codex App Server. The Matrix client remains the conversation interface.

```text
  Owner's Matrix client                     Private panel
           ↕ E2EE                                 ↕ HTTP
  Existing homeserver                         Hono API
           ↕                                      ↕
  Rust Gateway ← JSONL → Matrix actor  ↔  Agent per assistant  ↔  Codex actor ← RPC → App Server
                             ↑                   ↕
                             └── fixed sends ─ Task per ID
                                                 ↑ timed wake
                        SQLite state and pending actor messages
```

The arrows show logical communication. Node supplies the selected account credentials at startup. Only the Gateway authenticates with Matrix, manages devices and performs E2EE. The Codex adapter owns the private App Server connection, native history, tool registrations and authentication changes. Fixed reminders have a direct path from Task to Matrix.

## Actor, message and transaction

[`actor-host.ts`](server/actor-host.ts) provides durable mail, synchronous transactions, transient command serialization and activation tracking. An address pairs a kind with a stable logical ID. An actor's private state lives in its existing domain tables or in the active protocol session. [`family.ts`](server/family.ts) connects the actors to the panel, supplies the Agent factory, serializes global settings writes and coordinates shutdown.

| Actor | Identity and state | Inputs and results |
| --- | --- | --- |
| [Task](server/task-actor.ts) | Task ID, `schedules` and `schedule_runs` | Owner commands, wakeups, eligibility, and leased results. Can post a new wake to itself, request a check or enqueue a fixed delivery. |
| [Agent](server/agent-actor.ts) | Agent ID, configuration, `inbox`, active turn token and cancellation signal | Owner events, checks, control commands and correlated model results. Commits replies or delegates a result to the originating task. |
| [Codex](server/codex-actor.ts) | One shared process, private native thread mappings and active thread/turn pairs | RPC submissions, early notifications, tool calls, interrupts, timeouts, authentication changes and disconnects. Returns a result to the initiating Agent. |
| [Matrix](server/matrix-actor.ts) | One Gateway, connections and `outbox` ordered per Agent account | Admits verified events, validates routes, controls typing, sends encrypted messages and attachments, and acknowledges delivery. |

A durable receive is a short synchronous step. Read the pending envelope, consume it by its sequence and address, update state, and post outgoing messages or retire an address in one SQLite transaction. An exception rolls back the entire transition. Nested storage operations use savepoints. A handler can post more work, including a future message to itself. The next receive runs after the current step. All network, subprocess, parsing and model operations run outside these transactions.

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
- Control inputs can reach an active Agent while a model runs. Completion must match the active token. Cancellation captures the turn at admission and matches its room and thread after validation. If the request is still being prepared, accepting its cancellation consumes both inbox messages atomically. A delayed cancel cannot interrupt a later turn. Typing clears before publication or the next turn.
- Codex multiplexes independent native threads. Each request belongs to a specific process connection. The adapter discards responses from a retired connection, buffers early notifications until the turn ID is known and revokes per-turn capabilities on completion or cancellation. Only a current owner turn can authorize mutations. Scheduled turns have no application tools.
- One clock checks due wakes every second. A task has at most one current wake or running lease. Paused Agents retain deadlines. A late fixed reminder is marked delayed after a minute. Daily tasks skip missed bursts. Timing and progress stay in [`ScheduleStore`](server/schedules.ts), independent of conversation history.
- A claim checks the captured route, wake sequence, version and occurrence, then consumes the wake while recording a fresh run ID and stable transaction ID. A stale result cannot update a new lease. [Task result validation](server/task-execution.ts) checks progress, notification, completion evidence and continuation bounds. A valid result, its optional outbox row, and the next wake commit together.
- One delivery loop per account processes outbox order. It retries on activation, fresh work and a shared 15-second sweep. A failed head delivery can delay later messages for that account. Fixed messages bypass model execution but still require a connected Matrix account, room validation and this delivery loop.

## Native work within one owner request

The [Codex adapter](server/codex-actor.ts) keeps a single Agent execution slot and process lease while Codex runs an explicit goal. An active goal can span multiple native turns. A continuation must match the original thread and `rootTurnId`. Intermediate messages stay private. The ten-minute request timeout and image limits cover the entire chain. Sleep consumes the same time allowance. The Task actor still owns future deadlines.

Helpers inherit the [conversation workspace](server/codex-workspace.ts). Codex can start a helper after its parent finishes, delegate again or wake an existing helper. Track those thread and turn IDs and interrupt and unload remaining descendants before releasing the slot. A failed interrupt keeps the slot occupied until confirmation or explicit recovery. The loopback bridge checks Codex's native thread and turn metadata before reusing any tool result. Only the initial owner turn can use application tools or return an input image.

Each conversation has a single workspace root next to its private thread mapping. Verify the stored thread's working directory before recovery and check the effective root and permission profile on start, resume and fork. Codex can restart an active goal on resume. Retire unfinished goals first to prevent uncertain work from running under a fresh owner message. Preserve native history and completed goals. Scheduled checks have no workspace permissions or native continuation tools.

## State ownership

The Agent handles creation, configuration and runtime status. It commits a rejected input, its notice and any advisory warning together before Matrix acknowledges the event. Matrix owns live transport and delivery diagnostics per account. The panel and health endpoint read the same projection. A stopped Agent appears stopped. For a desired Agent, a disconnected transport takes precedence, followed by a runtime error, a pending delivery error and any advisory warning.

A model completion can commit a reply during an outage without changing connectivity. Reconnection restores the underlying runtime and delivery diagnostics. Draining the outbox clears only the delivery error. No transition infers the source of an error from its text. If the Gateway exits during startup, the Agent checks whether initialization is still needed when it handles the recovery wake. A late start acknowledgement cannot replace a more recent sync failure.

Task owns schedule changes and answers lease and delivery eligibility queries. Gmail sends scoped disconnect and reconnection commands. An identity change retires tasks, the grant and pending mail in one transaction. These local commands run synchronously inside the caller's transaction, so a failed update also rolls back the related wake and grant changes. Network calls stay outside the transaction.

## Identity and delivery

The Rust SDK verifies decryption, owner identity, active membership including invitations, invite-only rules, encryption and direct-message evidence. Node checks the captured Agent ID, homeserver, Agent Matrix ID, owner and room. The original thread root and reply target travel in the payload. Scheduled deliveries use the original owner event, even after an edit from another thread. A new thread can use its root as untrusted background. Codex owns persistence and compaction of separate native conversations.

Before inference and every send, revalidate routing and membership. Repeat validation after parsing documents. Check task version and cancellation before and after asynchronous delivery validation. The Gateway checks membership again and validates encrypted file sends after upload. A per-connection ID on [Gateway IPC](gateway/PROTOCOL.md) prevents retired client events and delayed commands from crossing a stop and restart.

Changing accounts or homeservers invalidates old work, cancels old tasks, and records a `matrix_resets` marker in the same transaction as the identity change. The next client can start only after archiving the previous device directory and clearing that marker. During a server change Node keeps admitting events, pauses new model work and waits up to 30 seconds for active work to drain. It then requests Codex deactivation and allows another bounded wait. A timeout leaves the server setting unchanged.

## Read-only Gmail

[Gmail authorization](server/gmail.ts) belongs to a Person. The panel starts a ten-minute, browser-bound OAuth exchange with state and PKCE. A successful offline refresh and profile read produce a one-time confirmation for that browser. The Matrix actor admits only a digest of the code. After authoritative DM validation the Agent consumes that event, writes the encrypted grant and queues confirmation in one transaction. Unconfirmed exchanges expire on restart. Tokens stay inside Node. There is no public mail-reading API.

The grant binds the Person, Agent, both Matrix IDs, homeserver and room. A new grant has a fresh binding ID. Owner text turns in that scope get two read-only tools. Lookup results are untrusted and prevent subsequent task mutations on the same turn. Every request uses Google’s fixed `users/me` resource. Lifecycle isolation removes old grants. Disconnect cancels just the related tasks. Both ordinary mail replies and scheduled summaries carry the binding ID in the private outbox for revalidation before delivery.

Mail checks use the existing Task wake, lease and Agent slot. The optional `schedules.gmail` column contains the binding ID, filter and checkpoint. This keeps the original `source` constraint intact. `interval_minutes` selects a fixed cadence and skips missed ticks. [Gmail lookup](server/gmail-messages.ts) pages through the bounded window before submitting any summaries. A successful empty check bypasses Codex. Nonempty batches use a fresh ephemeral thread without history, web search, image generation or application tools. The validated result, latest successful check time, IDs for the overlap, next wake and optional outbox item commit together. A partial or failed lookup leaves the previous checkpoint intact.

An invalid refresh grant disables access and removes the local credential. Reconnection checks the encrypted mailbox address, original Matrix identity and room before issuing a new binding. It preserves task checkpoints, increments task versions, retires old wakes and leaves the tasks paused for explicit resumption.

## Recovery

| Interruption point | Action after recovery |
| --- | --- |
| Before inbox commit | Rust retains the event in its private spool. Node acknowledges only after commit. A lost acknowledgement can cause a harmless duplicate. |
| Before an owner claim, including document parsing | The original event remains queued. Validate it again on activation or reconnection. |
| After an owner claim, before the result commits | Mark the running request interrupted and ask for a fresh message. Never replay an uncertain model submission. |
| During a fixed reminder claim | Re-arm the same occurrence with the original transaction ID. A retry obtains a new lease. |
| Before a scheduled model claim | A failed membership read leaves the same wake pending. A confirmed policy denial pauses the task. |
| During a scheduled model check | Pause as `needs_attention` without repeating the check. |
| After result commit, before Matrix acknowledgement | Retry only the recorded payload with the same transaction ID after revalidation. Discard an obsolete route or task version. |
| Gateway exit | Reconnect with capped backoff and restore desired clients from their device stores. Preserve unrelated runtime and delivery errors. |
| Matrix sync failure | Retry transient reads from the saved cursor. Revoked authorization or failed durable storage stops the affected client for explicit recovery. |
| Codex exit | Fail active turns and revoke their tools. Fresh operations may restart the process and resume mapped history. |
| Graceful shutdown | Stop admission and timers, signal active work, drain tracked operations and final typing clears, then close the Gateway and database. The process has a 25-second shutdown deadline. |

Only SQLite changes are atomic. There is no exactly-once guarantee for external effects. A remote send may have succeeded before a lost response. Retrying uses Matrix transaction deduplication. Cancellation cannot retract a send already accepted by the server. An interrupted model claim is conservative even if the crash happened just before submission.

## Upgrade and operation

Stop the old service and back up the entire private data directory. Install the Node release and matching Gateway together and keep the same absolute data path. The first open upgrades versions 0 and 1 to version 2 in one transaction. Only version 0 needs a mailbox backfill. Version 2 adds encrypted Gmail connections and nullable mail and interval fields to tasks. Existing pending events and unsent deliveries keep their IDs, payloads and original order. Pending tasks keep their original deadlines and progress. The migration leaves credential files, Matrix device and crypto stores, native history, thread mappings and legacy Pi files in place. A failed migration rolls back. For a downgrade restore the matching pre-upgrade backup.

See [installation and backup instructions](README.md#data-and-backups), [contributor constraints](AGENTS.md) and [verification records](VALIDATION.md).
