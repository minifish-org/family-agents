# Validation records

See [Matrix voice messages](#matrix-voice-messages) and [Matrix attachments](#matrix-attachments) for the current input behavior. The [deployment instructions](README.md#docker-deployment) cover installation and updates. Earlier entries describe previous revisions, starting 5 November 2026.

## Background memory sessions

On 21 December 2026, 344 Node tests passed with Codex CLI 0.177.3 and the release Gateway. All 37 Rust tests passed. TypeScript checks, a separate strict check including server tests and the production build passed. Two starts on loopback with disposable data returned ready, kept schema version 11, passed SQLite integrity and foreign key checks and released the process lock.

The [native clock test](server/codex-native-work.test.ts) used an isolated App Server, synthetic activity times and local scripted model responses. A cold resume moved the idle deadline. The first background request contained Codex's own environment and one empty text item. The single main conversation reached extraction, consolidation and the read-only panel. Its original ID survived restart, native search recovered the preference and the reused background thread remained excluded from extraction. This checks the pinned binary and local protocol. Live provider acceptance of empty text and the quality of learned memories were not tested.

The [clock](server/family-schedules.test.ts), [storage](server/store.test.ts) and [adapter](server/codex-actor.test.ts) tests covered foreground priority, cooldowns, stale results, interruptions, restart, failed scheduling writes and the absence of Matrix output or application tool access.

## Read-only Agent memory

On 21 December 2026, all 335 Node tests passed with the release Gateway and Codex CLI 0.177.3. All 37 Rust tests passed. TypeScript checks and the production build passed. A disposable installation started on loopback and reported ready.

The [native test](server/codex-native-work.test.ts) consolidated two synthetic conversations. The panel read the resulting summary and count from a loaded Matrix thread while the main conversation was unloaded. The loaded set and model request count stayed unchanged. A second Agent reported zero sessions and no profile. The [adapter tests](server/codex-actor.test.ts) covered redaction, empty templates, unavailable values, linked files, changed mappings and late responses. A [timed-out read](server/codex-client.test.ts) left the process connected.

Chromium exercised the built panel with synthetic data at 1250, 375 and 320 pixels. Expanding and refreshing memory preserved an unsaved Instructions draft. A delayed response could not appear under a different Agent. The list refresh did not fetch summaries and a version change closed the view. HTML in a summary remained plain text. The [API tests](server/family.test.ts) verified read-only access and uncached responses.

## Tool visibility in saved conversations

On 21 December 2026, a [native regression](server/runtime-tools-native.test.ts) with Codex CLI 0.177.3 checked the tool declaration sent to the model before its first call. With deferred discovery, a scripted call could list and use an authorized tool even when the declaration omitted it. Disabling deferral for the local bridge exposed the allowed names immediately. The test checks the latest declaration after a change of permissions, including a mail wake, a completion review and a disconnect.

In a disposable thread, resuming without developer instructions left the previous developer message in the active context. One native `thread/compact/start` followed by a restart preserved the thread and earlier user input, with the obsolete developer message absent from the new context. The compaction endpoint and model replies were simulated.

## Agent wake timing and native memory

On 20 December 2026 UTC, 329 Node tests and 36 Rust tests passed with the release Gateway and Codex CLI 0.177.3. TypeScript checks and the production build passed. A disposable installation returned `ready` on two starts. SQLite quick checks and foreign key checks passed both times.

[Schedule tests](server/schedules.test.ts) checked the 61-minute minimum, exact boundaries, millisecond rounding, midnight, daylight saving time and a 45-minute UTC offset. An 08:01 completion moved the same Agent’s 08:10 check to 09:10 and left another Agent’s 08:10 check untouched. The immediate review finished just after 08:09 and moved the next ordinary check to 09:20. [Actor tests](server/family-schedules.test.ts) verified separate review turns after downtime, recovery after short and long interruptions, and stable deadlines across repeated restarts.

The [native memory test](server/codex-native-work.test.ts) used synthetic threads idle for 70, 61 and 59 minutes. The first two reached extraction and consolidation. The [native tool test](server/runtime-tools-native.test.ts) checked the saved time returned for a short request, immediate review of one mail task and the later continuation of another. Both used local scripted responses.

## Panel-only Instructions and native memory

On 20 December 2026 UTC, 325 Node tests and 36 Rust tests passed with the release Gateway and Codex CLI 0.177.3. The TypeScript checks and production build passed. [Native tool tests](server/runtime-tools-native.test.ts) checked the tools exposed in a resumed conversation, including voice messages and Gmail access. [Actor tests](server/family-schedules.test.ts) rejected obsolete instruction edits and confirmations. A panel edit or clear reached messages, checks and completion reviews without a Matrix reconnect.

Chromium opened the built panel on loopback with a disposable database and a stopped Agent. It saved multiline instructions at 1280 pixels and cleared them at 375 pixels. The form fit both widths and the cleared value and version persisted after reopening the database.

[Native memory tests](server/codex-native-work.test.ts) used a real Codex process, synthetic histories and scripted local model responses. A direct note was searchable across threads without changing panel Instructions. For a separate startup probe, the idle times of four synthetic threads were set to 425, 370, 335 and 10 minutes. Only the first two reached extraction and both summaries reached one consolidation pass. These tests verify selection, isolation and data flow. They do not measure how well a live model learns or applies preferences.

## Task completion review

On 20 December 2026 UTC the Linux Codex 0.177.3 binary used a local scripted Responses endpoint. The owner turn supplied completion criteria through `task_create`. Two aligned mail tasks shared a lookup. Only the task proposing completion entered the next turn, with the same native thread ID, a new turn ID and the same two read-only tools. Only the revised final message reached the simulated Matrix thread. The other task kept its chosen deadline.

SQLite and actor tests cover the version 10 upgrade, restart between proposal and review, rejected proposals, fresh reviews after corrections, silent approval, questions, blockers, invalid replies, cancellation, grant changes, transaction rollback and interrupted review. The tests exercise the protocol and persistence. They do not evaluate a live model's judgment.

TypeScript checks, the production build, 330 Node tests and 36 Rust tests passed. A disposable data directory started with the release Gateway and returned `ready` from `/api/health`. SQLite reported version 11, a successful quick check and no foreign key violations.

## Element X voice calls

On 19 December 2026 UTC a disposable encrypted owner DM used Tuwunel, MatrixRTC authorization and LiveKit. A Chromium client ran Element Web with the Element Call widget and the same `start_call_dm_voice` intent used for a new voice call in Element X. These tests used synthetic microphone input. No physical phone was tested.

- The release Gateway ran under UID 1000 with the deployment image, AppArmor, seccomp, a read-only root and no capabilities. An independent WebRTC peer sent and received audio across two minutes, membership renewal, mute and unmute. Service shutdown cleared both memberships.
- The selected Codex Native Login established Realtime v3 audio through an isolated Agent. Test calls in English and Mandarin produced spoken replies. A Mandarin phrase was misheard. Subsequent arithmetic and seasons questions were transcribed and answered correctly. The browser measured inbound audio energy, hangup closed Realtime and redial reused one native main history.
- A video ring started no session. Removing the invite-only room policy during a live audio call stopped media. Simulated login failure produced an encrypted decline and a safe message in the same DM. The SQLite inbox contained completed call receipts without session descriptions.
- [Voice tests](server/voice.test.ts) cover admission, stop, crash, busy handling, replay and routing changes. [Codex tests](server/codex-actor.test.ts) cover connection selection, correlation, shutdown, delegation and deadlines. [Gateway tests](gateway/src/calls/) cover ring and membership validation, transport discovery, command identity and bidirectional Opus audio.

## Paginated history transfer

On 19 December 2026 UTC all 309 Node tests passed with Codex CLI 0.177.3 and the release Gateway. All 20 native Codex tests passed with CLI 0.179.0.

- [Native history transfer](server/codex-native-work.test.ts) reproduced a resume failure when only the latest rollout of a paginated fork was present. The corrected import recovered the entire conversation through two forks, retried after an interrupted resume and retained the same mapped thread. No request was replayed.
- [Actor tests](server/codex-actor.test.ts) rejected a foreign directory, an ancestor mapped to another conversation and a cycle before copying any files. [Store tests](server/migration.test.ts) verified that a conflicting fork mapping leaves the transfer marker intact.

## Native memory and per-turn context

On 19 December 2026 UTC all 308 Node tests passed with Codex CLI 0.177.3 and the release Gateway. All 20 optional Codex tests passed with CLI 0.179.0. Type checks, all 30 Rust tests, formatting, Clippy and the release Gateway build passed. The native tests used isolated homes, dummy credentials and local model responses.

- [Memory tests](server/codex-native-work.test.ts) checked native extraction and consolidation. A new thread saw the native summary once. A thread opened earlier could search the extracted information without receiving the new summary on a message, task wake or restart. A second Agent saw neither marker.
- [Native turn tests](server/runtime-tools-native.test.ts) confirmed that changing the clock and editing or clearing Instructions kept a single copy of fixed guidance in the model input. The current scope followed the actual owner message, attachment or task wake. The same thread kept its history across changes.
- [Cancellation tests](server/codex-actor.test.ts) reproduced two simultaneous interrupts when a failed renewal was followed by Stop. The corrected implementation shares one interrupt and waits for the matching terminal event. Four concurrent local login fixtures passed on each CLI version.
- Two loopback starts with the same disposable data returned HTTP 200 from `/api/health`. SQLite integrity, foreign keys, private modes and lock release passed. The source archive omitted the obsolete summary request and response types.

## Restricted native Shell

On 18 December 2026 UTC all 307 Node tests passed with the release Gateway, Codex CLI 0.177.3 and the [deployment seccomp rules](deploy/agent-seccomp.json) applied to the test processes. The 20 optional Codex tests also passed with CLI 0.179.0. All 30 Rust tests, formatting, Clippy, type checks and both release builds passed.

- [Native work](server/codex-native-work.test.ts) ran commands in owner turns, Matrix threads, task wakes, helpers and after restart. Calculations and pipes worked. Commands could not reach a loopback listener, inherit provider credentials, write scratch files or access Host storage, Matrix data, the shared login, another Agent or a former workspace. A request for elevated execution was declined.
- For native Memory, a stopped fixture was aged to make its history eligible. The real consolidation process read its change list and rollout summaries through Shell. A scripted model used the extracted value to write the combined summary. Later turns and wakes received that summary only in the same Agent. Writes outside the memory directory failed.
- [Image tests](server/codex-native-image.test.ts) verified generation and inline edits. Attempts to stage a local image with Shell or upload private paths, links and renamed files produced no image API requests.
- [Search and history](server/codex-search.test.ts) verified a Shell calculation and native search through a local search endpoint in the same turn. Switching providers preserved the original history without repeating the owner request. The fixture counts background consolidation separately.
- An offline Linux VM ran Docker 29.10.2 and Compose with a disposable image, the deployment security settings and the real Codex binaries. The container ran as UID 1000 with no effective capabilities, no new privileges, seccomp, enforced AppArmor and a read-only root. A mismatched profile stopped startup. The correct profile blocked access to `/proc/keys` and allowed private procfs mounts. The Shell, escalation, Memory and image regressions passed inside that container.
- The staged Node service and Rust Gateway started and shut down in the VM’s Docker container. Its health endpoint returned HTTP 200. Two separate loopback starts using disposable data also returned HTTP 200. Source archive contents, private modes, SQLite integrity, foreign keys and lock release passed.
- One intermediate full run reported a native `-32600` rejection in the [shared login regression](server/codex-native-login.test.ts). The next full run passed. A further 24 isolated repetitions with diagnostic logging and up to six concurrent fixtures all passed. The original rejection remains unexplained.

These checks used dummy credentials and local model responses. They did not exercise a live model, an owner DM or the production container.

## Per-Agent Codex processes and native Memory

On 18 December 2026 UTC, all 304 Node tests and 30 Rust tests passed with Codex CLI 0.177.3, the release Gateway, disposable data and local authentication, model and search fixtures. An earlier isolated experiment with OpenAI verified one Native Login, two external-token workers, a requested renewal and four real replies across restarts. The integrated tests use synthetic credentials.

- [Native login](server/codex-native-login.test.ts) ran three real App Servers. Concurrent 401s caused one rotation and Codex retried each request within its original turn. A late 401 reused the newer token. A failed refresh and a nine-second rotation both stopped the affected turns. Fresh work recovered without replay. Changing to an API key and back preserved both conversations. The worker homes contained no `auth.json` or literal fixture credentials.
- [Lifetime tests](server/codex-actor.test.ts) covered identity mismatch, concurrent initialization, logout and shutdown during renewal, a disconnected worker awaiting authentication, and independent failure and recovery of one Agent. The login owner persisted an outstanding rotation before shutdown.
- [Memory tests](server/codex-native-work.test.ts) wrote a note through the native memory tool, found it immediately in another Matrix thread and read it from a task after restart. The other Agent could not retrieve it. Aging only a stopped fixture exercised native extraction. A separate search found the extracted information without depending on the combined summary. Independently scripted consolidation checked delivery of an updated summary to new and existing histories and exclusion of internal citations from the reply.
- With Shell disabled, the pinned consolidation worker exposed `apply_patch` but no tool for reading its source files. The scripted summary write verifies the output path. Autonomous production of a useful combined summary remains unverified. Direct native notes and search over extracted rollout summaries work without Shell.
- [Upgrade tests](server/migration.test.ts) covered version 10 markers, interruption before commit, conflicting files and links. A real App Server resumed the original main timeline and transferred a dormant Matrix thread to a running Agent. Removing the transferred history failed closed while its earlier shared copy remained intact.
- A staged release started twice on loopback. Both health checks returned HTTP 200. SQLite integrity, foreign keys, schema version, file modes and lock release passed. Chromium at 1280, 375 and 320 pixels showed the Agent memory and Gmail consent text without horizontal overflow. Only the displayed Agent status was simulated to open the Gmail form.

## Live instructions and task corrections

On 18 December 2026 UTC, 291 Node tests passed with the release Gateway and Codex CLI 0.177.3. The 14 native integration tests also passed with Codex CLI 0.179.0. All 30 Rust tests passed. The native tests use dummy credentials and a local model endpoint with scripted responses. They verify the protocol and persistence. The quality of a model's proposed changes still depends on its judgment.

- [Native tool tests](server/runtime-tools-native.test.ts) exercised a thread containing an old developer preference, replaced and cleared the current instructions, saved a new line and confirmed a proposed one through the scoped bridge. A different Matrix thread picked up both lines on a task wake after Codex restarted. The original thread IDs and histories survived.
- [Agent tests](server/family-schedules.test.ts) checked concurrent edits, voice proposals, confirmation after restart, wrong rooms and threads, pending deliveries, invalidated versions, cancellation, retrieval and failed reply storage. A simulated release check corrected a mistaken assumption and continued through two restarts using only its latest summary.
- [Migration tests](server/migration.test.ts) opened a version 8 installation twice without changing prior transactions or inferring historical decisions. [Storage tests](server/schedules.test.ts) checked atomic publication and [Gmail tests](server/gmail.test.ts) checked private summaries and lookup restrictions.
- Chromium with a simulated panel API at widths of 1280, 375 and 320 pixels checked automatic refresh, stale saves, draft review, both conflict choices and clearing. Two isolated starts verified readiness, source archive contents, lock release, file modes and SQLite integrity.

## Node Host storage

On 18 December 2026 UTC, all 281 Node tests and 30 Rust tests passed with the release Gateway and Codex CLI 0.177.3. All 14 native integration tests also passed with Codex CLI 0.179.0. These checks used temporary data, dummy credentials and a local model endpoint.

- [Upgrade tests](server/migration.test.ts) checked encrypted storage for all three connections, stable host identity, thread bindings, key loss and mismatch, invalid files, links, transaction rollback and interrupted cleanup. The tests checked that native history, Matrix device files and legacy Pi data stayed unchanged.
- [Login tests](server/chatgpt-auth.test.ts) verified that a failed connection selection rolls back the new registration. [Actor tests](server/codex-actor.test.ts) checked inactive credential redaction, per-method encryption and failure before model submission. [Store tests](server/store.test.ts) verified that deleting an Agent and its mappings rolls back together.
- A rehearsal with commit `785f106` created a version 6 installation with three login methods, two tasks sharing one wake and two separate native histories. Version 8 opened it twice. Both task IDs, their deadlines and the shared wake were unchanged. Each conversation resumed its own history. Six owner inputs across the three starts produced six model requests.
- Two isolated `npm start` runs on the same fresh directory returned HTTP 200 from `/api/health`, released the lock on shutdown and left SQLite integrity checks clean. The data directory had mode `0700` and the database and separate master key had mode `0600`.

## Task storage cleanup

On 18 December 2026 UTC, all 273 Node tests and 30 Rust tests passed with the release Gateway and Codex CLI 0.177.3.

- [Migration tests](server/migration.test.ts) verified the same 24 task columns for new installations and upgrades from versions 0 through 6. They checked that earlier timing instructions survive a second open, a stale mail configuration cannot replace a current grant and the two due tasks retain their shared alarm and run history.
- A deliberately conflicting index prevented the last column removal. SQLite rolled back the earlier column removals, task text changes, index removal and schema version together. After the conflict was removed, the upgrade preserved a full-length task description and allowed the owner to reschedule it.

## Per-task check times

On 18 December 2026 UTC, all 270 Node tests and 30 Rust tests passed with the release Gateway and Codex CLI 0.177.3. The 14 native integration tests also passed with Codex CLI 0.179.0. The tests used temporary data, local service fixtures and scripted model responses.

- The [native tool test](server/runtime-tools-native.test.ts) created two inbox checks in separate turns. The second used `task_list` and copied the first check’s exact timestamp into `task_create`. The real App Server sent both tasks in one turn with one search. Each task received its own decision.
- The [Gmail tests](server/gmail.test.ts) advanced a controlled clock through two shared checks and a restart. Equal delays stayed aligned. A third task due at 08:00 stayed out of both prompts and had no run record until its own deadline. After both checks finished, the single alarm moved to 08:00.
- [Storage tests](server/schedules.test.ts) checked edits, cancellations, stale claims, late wakes and released reservations. [Migration tests](server/migration.test.ts) kept previously aligned version 5 checks together, preserved later deadlines and recovered unsubmitted work without replaying interrupted turns.

## One wake per Agent

On 18 December 2026 UTC, 264 Node tests and 30 Rust tests passed with the release Gateway and Codex CLI 0.177.3. The 14 native integration tests also passed with Codex CLI 0.179.0. Both runs used temporary data, local services and scripted responses.

- The [native tool test](server/runtime-tools-native.test.ts) created two mail goals from separate Matrix events in one thread. The real App Server submitted both IDs in one turn, searched the local Gmail fixture once and read the matching message. One goal finished with a reply to its original event. The other kept its progress and the Agent’s next wake.
- [Agent tests](server/family-schedules.test.ts) checked early and deferred work, independent thread and web permissions, cancellation during a shared turn and the rejection of missing, repeated or unknown task IDs. [Gmail tests](server/gmail.test.ts) exercised shared queries, grant revocation and unrelated work surviving disconnect.
- [Migration tests](server/migration.test.ts) merged staggered version 4 alarms at the earliest time per Agent, preserving history and unrelated mailbox entries across reopen. [Storage tests](server/schedules.test.ts) verified rollback on a second delivery failure and recovery of pending work without replaying an uncertain turn.

## Codex task decisions

On 18 December 2026 UTC, 256 Node tests and 30 Rust tests passed with the release Gateway and Codex CLI 0.177.3. The 14 native integration tests also passed with Codex CLI 0.179.0. The tests used scripted model responses and local service fixtures.

- [Agent tests](server/family-schedules.test.ts) kept the same progress for 32 continuations, alternating zero delay with a timestamp 17 seconds ahead. Each continuation left one wake, including after a restart at turn 30. The model ended the task silently on turn 33. Both public and private tasks accepted the model's completion decision.
- [Task tools](server/app-tools.test.ts) accepted deadlines over a year away at creation, on edit and after a turn. [Storage tests](server/schedules.test.ts) rejected invalid times and stale leases. An [upgraded task](server/migration.test.ts) continued immediately with 29 previous checks and two unchanged results. The old counters stayed untouched.
- [Native tool tests](server/runtime-tools-native.test.ts) exercised immediate continuation and private completion with explicit criteria. A silent pause retained progress for the owner's next request. [Gmail tests](server/gmail.test.ts) verified that a blocked wake delivered the model's explanation in the original conversation and kept it out of task listings.

## Conversations without local file access

On 18 December 2026 UTC, 252 Node tests and 30 Rust tests passed with the release Gateway and Codex CLI 0.177.3. The 14 native integration tests also passed with Codex CLI 0.179.0. Both versions used temporary data and local scripted providers.

- [Native conversation tests](server/codex-native-work.test.ts) created a draft under the earlier writable configuration and resumed the same thread with empty runtime roots and no execution environment. History survived another restart. The draft remained intact. Codex still listed `apply_patch`, but calls by the owner turn, a task wake and native helpers failed without writing files.
- [Session tests](server/codex-actor.test.ts) verified recovery without the old directory, rejection of copied mappings and unexpected roots, and independent main and Matrix thread histories.
- [Native images](server/codex-native-image.test.ts) worked with inline inputs. Local paths failed before upload. [Search](server/codex-search.test.ts), [Task and Gmail tools](server/runtime-tools-native.test.ts), provider changes, cancellation and delegation remained functional.

## Matrix voice messages

On 18 December 2026 UTC, the release Gateway, [probe](gateway/src/bin/matrix-probe.rs) and compiled application ran against loopback Synapse 1.167.0 with temporary accounts. Real Codex App Servers 0.177.3 and 0.179.0 used a local provider that recorded requests and returned scripted answers. These checks verified transport and permissions. They did not assess speech recognition or the entitlements of a live account.

- Encrypted Ogg/Opus input arrived byte for byte as `input_audio` with both Codex versions. A caption stayed with the recording, a filename never became a prompt and the threaded reply targeted the original voice event. The pinned version also passed M4A, WebM/Opus, MP3 and WAV checks. An 8 MiB WAV reached the provider intact. Adding a single byte produced an encrypted notice without starting a turn.
- A model without audio support received no request. The Agent sent one encrypted notice and continued handling text. [Admission tests](server/family-feedback.test.ts) covered duplicate messages and rejected audio.
- In the same encrypted thread, both versions received identical Ogg bytes without a caption. With `org.matrix.msc3245.voice`, the scripted model created, updated and cancelled a task through the native tool bridge. Without the marker, the same actions were denied and Gmail tools were absent. [Inbox recovery tests](server/family-schedules.test.ts) confirmed a duplicate event could not upgrade an older upload.
- In a confirmed conversation, marked voice messages could search and read a fixture mailbox. The bridge blocked task changes after retrieval. Disconnecting removed both Gmail tools on the next voice turn. [Gmail tests](server/gmail.test.ts) also covered other rooms, other Agents and confirmation codes in captions.
- In a separate adapter test, three 8 MiB WAV messages previously exceeded the 32 MiB response limit on the next resume. With metadata-only recovery, each resume response was under 3 KB. Two subsequent text turns after restarting Codex retained all three audio inputs on both versions. A live in-progress turn returned its correct ID without returning its items.

All 250 Node tests and 30 Rust tests passed without skips. The 13 native checks also passed with Codex 0.179.0. TypeScript checks included test sources. Release builds, Rust formatting, Clippy and Settings checks at 390 and 1,200 pixels passed.

## Matrix attachments

On 18 December 2026 UTC, direct `turn/start` calls to Codex App Server 0.177.3 and 0.179.0 rejected both `file` and `input_file` as unknown variants. Both versions matched the checked-in [input types](server/generated/codex/v2/UserInput.ts). A separate experiment stored a unique marker with `thread/attachment/add` on an existing thread. The marker appeared in `thread/attachment/list` and was absent from the next provider request on both versions.

The compiled application, release Gateway and [disposable probe](gateway/src/bin/matrix-probe.rs) used temporary accounts on loopback Synapse 1.167.0. A local test server supplied model responses. With both Codex versions, six encrypted messages produced two turns, one for a photo and one for pasted text. CSV, TXT, PDF and XLSX uploads received notices. Only the photo triggered a download by the Agent. The CSV notice retained its Matrix thread and reply target. The file caption and bytes stayed out of the model requests.

All 245 Node tests and 29 Rust tests passed without skips. The [recovery tests](server/family.test.ts) cover both old Gateway spools and queued documents, including a failed notice commit. The 13 native checks also passed on 0.179.0. TypeScript checks, release builds, Rust formatting, Clippy, an isolated startup health check and Settings checks at 390 and 1,200 pixels passed. No production service or personal account was used.

## Earlier document reader and image delivery checks

On 18 December 2026 UTC, the compiled application, release Gateway, [disposable probe](gateway/src/bin/matrix-probe.rs) and Codex App Server 0.177.3 ran against a loopback Synapse 1.167.0 server with temporary accounts. Local test doubles supplied account data, model responses and image bytes.

- An encrypted photo reached Codex as inline image input and received a text reply. A CSV sent in a Matrix thread reached the model as text. The reply contained a random code found only in the CSV and retained the thread root and owner event.
- A document without a caption requested a summary. A ZIP file produced a rejection in the encrypted conversation without a model request. The workspace contained no original uploads.
- Native generation and editing each delivered one encrypted image with the expected output bytes in the source thread. The input image had different bytes. [Reply tests](server/family-feedback.test.ts) also covered mixed file and image order, invalid attachments and delivery retries.
- A separate upgrade test created and used the original image tool with the previous adapter. On both 0.177.3 and 0.179.0 the new adapter resumed the saved thread, rejected a stale call and completed a task lookup and text reply in the same turn. The history remained intact.

All 251 Node and 30 Rust tests passed with no skips. The 13 native tool, search, image and work checks also passed on Codex 0.179.0. TypeScript checks, release builds, Rust formatting, Clippy and an isolated startup health check passed. No live model, personal account or production service was used.

## Ordinary turns and task wakes

Verified locally on 18 December 2026 UTC using the release Gateway, Codex 0.177.3 and the matching Code Mode host. The model, search and Gmail peers were scripted.

- All 251 Node tests and 30 Rust tests passed without skips. TypeScript also checked test files. Rust formatting and Clippy passed.
- [Native work](server/codex-native-work.test.ts) verified clock reads, a rejected Sleep call on a resumed wake and the absence of Goal tools. Codex offered collaboration by default for the `gpt-6.1-terra` fixture. Helpers respected workspace and tool restrictions. A helper could not read mail with the active wake’s credentials. The main turn could use the tools.
- Separate upgrade checks resumed conversations that had used Sleep or had an active native Goal. New messages and wakes kept their history. The old work did not replay and Sleep calls were rejected.
- [Native tool integration](server/runtime-tools-native.test.ts) verified that a task could request an immediate wake, then a delay, then ask a question. The three turns used the same thread and distinct transaction IDs. Only the question produced a delivery.
- [Gmail tests](server/gmail.test.ts) verified that a private task could skip mail, choose a query, handle an empty search, read a message and finish. A cancelled lease prevented a lookup, owner cancellation aborted an active request and disconnect invalidated pending replies. A replacement mailbox did not inherit the previous grant’s tasks.
- Isolated stores created with `1ef3ac9` and the version 3 code upgraded to version 4. The original deadlines, wake order, filters, prior check times, transaction IDs and queued deliveries survived two opens. Interrupted work stayed paused. A new delay replaced the earlier timing preference.
- Two synthetic accounts exchanged encrypted messages on isolated Synapse 1.167.0. The owner confirmed a test grant in the DM. The first wake skipped the tools and chose immediate continuation. The next searched an empty inbox and chose eight seconds. After restart the Agent used a different query, read a matching message and chose an absolute time to finish. Results arrived in the original thread. An invalid response and an interrupted request each paused one occurrence. A second restart accepted fresh input without replay.
- Chromium verified the consent, connected, expired and disconnect states at 390 and 1280 pixels with simulated panel responses.

### Dynamic tools on saved threads

On 18 December 2026 UTC, isolated tests ran Codex App Server 0.177.3 and 0.179.0 with their matching Code Mode hosts, scripted Responses and synthetic mail. The tests checked `ALL_TOOLS` and actual `item/tool/call` requests.

- A new thread registered all four Task and both read-only Gmail functions through `thread/start.dynamicTools`. They created, listed, updated and cancelled a SQLite task and searched and read a fixture message.
- A thread created with only `send_image` kept that catalog after restart, resume and fork. Supplying new definitions to `thread/resume`, `thread/settings/update`, `turn/start` or `thread/fork` did not add the tools. Both legacy and paginated history retained the original definitions on resume.
- A thread created with all six functions kept advertising them when a wake supplied only the Gmail pair or an empty list. The host could reject the calls, but the model could still request them.

The [native integration test](server/runtime-tools-native.test.ts) checks the required behavior on one saved thread. A private wake sees only the authorized Gmail pair. The next owner turn regains task management. Disconnecting Gmail removes both mail tools while preserving task access and the thread ID.

## Agent task wakes

Verified locally on 17 December 2026 UTC using the release Gateway, Codex CLI 0.177.3 and the matching Code Mode host.

- All 247 Node tests and 30 Rust tests passed without skips. TypeScript also checked test files. The Rust formatting and Clippy checks passed.
- [Task](server/schedules.test.ts) and [Agent](server/family-schedules.test.ts) tests covered immediate work, relative delays, explicit offsets, independent notifications, owner questions, research evidence, conflicting edits, cancellation, lease recovery and delivery retries. [Gmail tests](server/gmail.test.ts) covered empty results with and without a delay, checkpoint recovery and grant isolation.
- A synthetic installation built from `1ef3ac9` created eight tasks. Upgrading it preserved committed deliveries, transaction IDs, deadlines, progress and mailbox order. Fixed reminders lost their wakes and could only be listed or cancelled. A completed Agent check with an old daily preference did not repeat.
- A temporary Synapse 1.167.0 instance and two synthetic accounts exchanged encrypted Matrix messages through the Rust probe and Gateway. An owner delegated a goal in a thread without specifying a time. The actual App Server called `task_create`. The initial wake chose an eight-second delay without sending a message. After a service restart, the Agent delivered a draft and chose an absolute time. It delivered the final result to the same thread, leaving three distinct completed runs and no pending mail.
- The staged service started twice on the same private directory. Health, file permissions, graceful shutdown, the process lock, SQLite integrity and the source archive were checked. Chromium verified Settings at 390 and 1440 pixels wide.

The tests used local scripted model, search and Gmail responses. They did not use production accounts or test remote model behavior.

## Private workspaces and native Codex tools

Verified locally on 17 December 2026 UTC with Codex CLI 0.177.3, its matching Code Mode host and the release Gateway.

- All 241 Node tests and all 30 Rust tests passed without skips. TypeScript checks included test files. Regenerating the 197 protocol files reproduced the adapter's types.
- [Native Codex tests](server/codex-native-work.test.ts) ran a goal across two turns, used Sleep, delegated work and returned one final answer. Two Agents used same-named helpers concurrently. Cancelling a waiting helper left the other conversation intact. Nested delegation, helper reuse, denied application tools and recovery from an interrupted goal were also exercised.
- [Workspace tests](server/codex-actor.test.ts) rejected links, copied mappings and incorrect effective roots. The real App Server allowed a text patch inside the conversation and rejected writes to sibling workspaces and project configuration. [Image tests](server/codex-native-image.test.ts) verified that even a deeply nested image with a text extension could not be uploaded. Inline image editing still worked.
- An isolated Synapse 1.167.0 instance, two synthetic Matrix accounts, the Rust Gateway and probe, and the built service exchanged four encrypted replies. A goal returned only its final answer to the original Matrix thread. Cancellation stopped the sleeping helper. A fresh message resumed the same history without replay, extra deliveries or a new scheduled task.
- The staged release started twice on one test data directory. Health, private permissions, graceful shutdown, lock release and SQLite integrity all passed. The downloaded source archive matched the working files.

Local peers supplied scripted model and search responses. These checks used no personal accounts, remote inference or production services.

## Application tools

Verified locally on 17 December 2026 UTC after removing document export and Python analysis. The default tool set contains four task operations. Confirmed Gmail conversations add two read-only operations on owner text turns.

- All 227 Node tests and 30 Rust tests passed with no skips. The checks used the release Gateway, Codex 0.177.3 with local test peers, the Python standard library and Poppler. They covered document extraction, native image delivery, task and Gmail tool isolation, cancellation and retry of stored file deliveries.
- TypeScript checks, the production build, Rust formatting, Clippy and the locked release build passed. The staged service passed its health check and served a source archive matching the working files. Chromium verified the Settings page at desktop and mobile widths.
- The Compose configuration passed validation. No Docker image was built and no live accounts or production services were changed.

## Actor ordering and recovery

Verified locally on 17 December 2026 UTC against the implementation based on `9e23b0a`.

- A clean npm install, TypeScript checks including tests, the production build and all 236 Node tests passed without skips. Rust formatting, Clippy with warnings denied, all 30 Gateway tests and the locked release build passed.
- [Host tests](server/actor-host.test.ts) cover sequence limits, key reuse, overlapping commands and signals, activation retirement and recovery after a rejected command. [Owner input](server/family-feedback.test.ts) and [scheduled checks](server/family-schedules.test.ts) cover a queued Stop, delayed spool acknowledgement, rejected input rollback and recovery during initial connection or runtime startup.
- [Agent tests](server/family.test.ts) check health during a model turn, late start acknowledgements, overlapping failures with identical diagnostics and delivery with the original transaction ID. [Gmail tests](server/gmail.test.ts) verify that a failed task retirement rolls back the grant, pending wake and active lease together.
- A local concurrency check used the compiled host, SQLite and simulated peers. It submitted 1,024 distinct owner requests and 112 duplicates to 16 Agents, delayed some acknowledgements and queued Stop at a different position for each Agent. All 16 progressed concurrently. Each Agent ran one turn at a time, observed its Stop position and delivered each reply once in order after resuming. Both mailboxes drained.
- An isolated loopback network ran Synapse 1.167.0, two synthetic accounts, the Rust Gateway and probe, the compiled application, Codex CLI 0.177.3 and its matching Code Mode host. With A running, B and C entered the inbox before Stop and D entered after it. A, B and C finished in order. The service reopened the same data directory and processed D only after Start. The Matrix device stayed the same. Terminating the test Gateway during a fifth turn left the Agent offline with a queued reply. Recovery delivered that reply once without repeating inference.
- Two `npm start` runs on one private test directory verified readiness, the panel, the source archive, file permissions, child process identity, graceful shutdown, lock release and SQLite integrity at schema version 2.

A local Responses peer supplied scripted replies. Google access was simulated. These checks used no personal accounts, external homeserver, remote inference or production deployment.

## Read-only Gmail verification

Verified locally on 16 December 2026 UTC against the actor host at `51f58f6`.

- A clean npm install, TypeScript checks including tests, production build and all 220 Node tests passed without skips. Rust formatting, Clippy with warnings denied, all 30 Gateway tests and the locked release build passed. A staged release started twice with a private data directory. Health, the source archive, permissions and lock release were checked.
- [Gmail tests](server/gmail.test.ts) use a simulated Google service and controlled clock. They cover one-time OAuth state and browser binding, PKCE, read-only scopes, offline renewal, rotation, revocation, same-mailbox recovery, encrypted credential storage, Person isolation, room checks, cancellation, MIME parsing, incomplete pages, atomic checkpoints, empty runs and restart deduplication. [Migration tests](server/migration.test.ts) cover databases from before and after the actor refactor.
- Chromium exercised the personal client JSON import, redirect mismatch, consent, simulated callback, confirmation in the selected DM, Person switching, reconnect and disconnect. Layout checks included a 375-pixel viewport.
- An isolated loopback network ran Synapse 1.167.0, two synthetic accounts, the Rust probe and Gateway, the compiled application, Codex CLI 0.177.3 and its matching Code Mode host. The application bound a grant in an existing encrypted conversation. The native tools searched and read a fixture email. An attempted task mutation after retrieval was denied. An encrypted thread request created a ten-minute task. An empty check made no model call. A restart preserved the Matrix device and grant. A new summary reached the original encrypted thread once. Disconnect retired the task.

Google OAuth and Gmail responses were simulated. A local Responses peer supplied scripted model output. The tests did not use personal mail, remote inference, the family homeserver or the production deployment. For live acceptance, follow [Gmail setup](README.md#connect-your-gmail-account), check a known message and verify a new delivery after access-token renewal with an authorized account.

## Architecture and deployment

- Replaced the Go backend and removed its source, schemas, dependencies, generated artifacts, and s6 service definition.
- Preserved the pre-rewrite Git checkpoint and a stopped-data recovery archive outside the repository before removal.
- The deployed application has one Node.js 24 backend and one supervised Rust Gateway, with Hono, React/TypeScript, official Pi 1.5.0 `ModelRuntime`, matrix-rust-sdk 0.19.1, and SQLite.
- Tuwunel stayed running and its configuration was not modified. Registration remains disabled. Existing inactive Matrix accounts were used for isolated acceptance rooms.
- Node runs as UID 1000 with a loopback listener inside the existing container. The private HTTPS endpoint was reachable.
- The root-owned launcher is installed in the existing persistent custom-service mount. Node supervises/restarts the Rust child; s6 supervises Node. Graceful restart, normal Matrix device continuity, and forced Gateway crash recovery were checked.
- Private files/directories use 0600/0700 permissions. The process lock is atomic and heartbeated. SQLite uses WAL, foreign keys, transactions, unique event IDs, and optimistic editable-record versions.

## Automated checks

- `npm run check`: frontend and backend TypeScript passed.
- `npm test`: 14 tests passed, including real Pi SDK execution against a streaming model fixture, persistent and independent sessions, full native configuration/schema, secret masking, native authentication prompts, capability-driven Max/clamping, stale writes/lifecycle operations, SQLite recovery, owner/group filtering, stable outbound retries, and IPC child termination.
- `npm run build`: backend, production React assets, and downloadable corresponding-source archive built.
- `cargo test --locked --manifest-path gateway/Cargo.toml`: 12 tests passed, including owner/group/invitation policy, media validation, protocol readiness, profile fallback, bounded reset classification, durable spool acknowledgments, and arrival-order replay.
- `cargo clippy --locked --manifest-path gateway/Cargo.toml --all-targets -- -D warnings`: passed.
- `cargo fmt --check --manifest-path gateway/Cargo.toml` and `git diff --check`: passed.
- `cargo build --locked --release --bins --manifest-path gateway/Cargo.toml`: production Gateway and test probe built.
- `npm audit --omit=dev`: zero vulnerabilities.

## Browser checks

Live production HTTPS was exercised at desktop and mobile widths, with no browser exceptions or horizontal overflow. Verified no login, cached Matrix person names, final Add Person dropdown option, immediate Agent filtering, Running status, exactly five Agent fields, blank edit password, native provider JSON with masked credentials, built-in authentication controls, and capability-derived thinking levels. An available model with native Max support showed Max; an Off-only model removed it and clamped correctly. Mock-browser tests additionally covered CRUD, lifecycle, deletion confirmation, and conflict handling without discarding unsaved instructions.

## Live encrypted acceptance

The final deployed backend/Gateway passed the complete live driver twice. The driver used isolated rooms and dedicated existing test accounts, then restored provider/global settings and removed temporary local records.

1. Public Matrix profile lookup populated the Person display name.
2. Two Agent accounts operated concurrently in one Gateway.
3. An authorized owner's encrypted DM executed the actual Pi SDK against the real configured DeepSeek provider and returned a decrypted encrypted response.
4. After a full main-service restart, Pi recalled an exact random token and both Matrix device IDs were unchanged.
5. Stranger invitations/messages, group rooms, and a third-party invitation to a previously valid DM caused no Pi execution or response.
6. Blank-password edits retained authentication; Matrix display name and avatar upload/removal synchronized without changing the device.
7. Native custom providers/models, Max thinking mappings, capability clamping, and stale settings conflicts worked through the HTTP API.
8. An encrypted image traversed the real Matrix Gateway and actual Pi SDK, then the fixed safe tool returned a byte-identical encrypted image. A local streaming vision fixture controlled model output for this transport test.
9. Killing the Gateway restored both accounts, retained devices and session state, and did not replay completed Pi turns.
10. Deliberately corrupting only the temporary Agent's crypto database caused one archived, controlled reset and a new device.
11. A second corruption reported Error and did not enter a reset loop.

The reusable operator driver is `scripts/live-e2e.mjs`. It requires private external `probe-owner.json`, `probe-agent.json`, and `probe-outsider.json` files containing dedicated test-account credentials and separate stores; set `LIVE_RECOVERY_DIR` to their directory. It temporarily changes global provider/model settings, restarts the application, and deliberately corrupts only its newly created temporary Agent's crypto database. Its default API target and service commands match this deployment. No test credentials are included in source.

The actual configured owner account also sent an encrypted DM to existing Dot. Dot returned the exact requested `FAMILY-V2-ONLINE` marker in an encrypted reply. The usable DM was retained; the temporary owner test device was logged out and its stored password, token, and crypto store were deleted.

## Practical limits

- Native OAuth flows are implemented and interactive prompt handling is tested, but a complete external-provider OAuth sign-in has not been performed with a real subscription account.
- Image transport and the actual SDK image/tool path were initially verified using a controlled vision fixture. Production image understanding depends on the selected global model's native input capabilities. Model selection and thinking level remain user-managed.
- Automatic compaction is enabled through Pi's native settings. A real-provider conversation was not extended to its full context limit solely to force compaction.
- Unrecoverable credentials and a second corrupt-store failure require correcting credentials/configuration or recreating the affected Agent; they remain visible Error states.

## Existing-DM and device-verification regression (5 November 2026)

The initial new-room-only acceptance missed an existing-conversation regression. The Agent-side direct index contained only the newly created test DM, and the replacement device lacked a signature from the account's existing self-signing key.

The gateway now discovers existing joined DMs only after checking the current owner/Agent pair, invite-only encryption, and direct membership evidence. It merges missing routing entries without weakening group/outsider rejection. Native signing secrets are kept separately from the crypto DB and must match the existing server identity before import and device signing.

Live checks cryptographically verified the unchanged original master → self-signing → current Dot device chain. The actual pre-existing owner room received an encrypted `ORIGINAL-DM-OK` response through Pi and the configured provider; no new room or replacement device was created. Temporary owner test credentials were logged out and deleted. Regression tests cover direct evidence, group denial, and wrong signing-key rejection.

## Official provider cleanup (5 November 2026)

The temporary application-branded DeepSeek alias was removed from deployment configuration. Its key now belongs to Pi's built-in DeepSeek provider, using the official endpoint and native catalog without custom model definitions. An isolated real SDK call using the built-in DeepSeek model returned `DEEPSEEK-OFFICIAL-OK`. The user's current global model selection was preserved. The duplicate Add API Key and Provider Setup actions were replaced with one Configure Provider action using native prompts; supported OAuth Sign In remains separate.

Live desktop/mobile checks confirmed a single connected DeepSeek entry, one Configure Provider action, a masked native key prompt, successful cancellation, no browser errors or overflow, and an unchanged global model selection.

## Advanced provider presentation and redaction (5 November 2026)

Custom provider/model JSON is now behind a default-collapsed Advanced Provider Configuration section with a plain description of when it is needed. The full native editor and schema reference remain available. Credential matching distinguishes secret token fields from ordinary token-limit metadata: `maxTokensField` remains readable, while API keys, access/refresh tokens, token arrays, command-backed values, and custom headers remain masked. Regression checks use the real SDK configuration round trip.

Live desktop/mobile checks confirmed that the editor and save controls are hidden until expanded, the complete editor and schema reference remain accessible, normal provider setup remains visible, and opening the section does not change settings. After deployment, the original owner DM still received an encrypted response and the existing device signature chain remained valid.

## Configured-model selector (5 November 2026)

The Default Model dropdown filters Pi's native catalog by actual SDK availability instead of displaying unconfigured providers. The complete registry remains available to backend configuration code. An unavailable saved choice is preserved with a clear message, and an empty list points to provider setup and disables invalid saves. Provider changes reload the available list. During this check, the native catalog contained 1,592 models, while the two connected providers supplied 46 available models.

Live desktop/mobile browser checks matched the dropdown options exactly to SDK-available models, preserved the saved default, exercised the empty/unavailable state, reloaded after provider changes, included an available custom model, and verified native thinking levels. No settings were saved or changed during these checks.

## Thin Agent Runtime implementation (5 November 2026)

Implemented a shared application-facing interface, an embedded Pi adapter, and a supervised Codex App Server adapter. Existing databases upgrade additively to Pi by default, retain all People/Agents/passwords, and preserve independent runtime defaults. Pi's native providers, tools, sessions, thinking levels, and compaction remain intact. Runtime switching drains or cancels active execution, keeps verified incoming events durable, restores target sessions, and rolls back failed preparation without restarting Matrix clients. Combined homeserver/runtime changes isolate old-server work before queue resumption; Gateway restoration waits for runtime transitions.

Validation for this change:

- Frontend/backend TypeScript checks and all 45 Node tests passed. Tests include real Pi SDK fixture execution, JSONL framing/request correlation, safe approvals, process crashes/reconnection without replay, bounded shutdown, thread persistence/isolation, image input/output, dynamic reasoning metadata, optimistic authentication updates, device-code login notifications, early streaming/tool events, cancellation, runtime switching, rollback, inbox deduplication, and legacy database upgrades.
- All 14 Rust Gateway tests, Clippy with warnings denied, and Rust formatting checks passed. Gateway source and protocol were unchanged.
- The production build, including the corresponding-source archive, passed in a separate temporary source/build directory. The running deployment's executables and service were not replaced or restarted.
- Headless Chromium checks with mocked APIs passed runtime draft/save behavior, per-runtime defaults, Pi provider visibility, API-key login/logout, browser/device-code sign in and cancellation/polling, and dynamic thinking options with no browser errors.
- Installed `codex-cli 0.166.0` passed isolated native initialization, `account/read`, `model/list` (nine discovered catalog models), `config/read`, and `thread/start` with the fixed dynamic image tool. The actual CLI accepted read-only sandbox/network restrictions and live web-search configuration. It requires `on-request` approval policy even though generated types also list `untrusted`; unsupported requests are declined by the client.
- Real native startup confirmed that empty threads have no persistent rollout until their first turn. New Agent threads are therefore deferred until first input. Atomic mappings distinguish never-submitted threads from submitted conversations; submitted history is always resumed and never silently replaced.

No existing desktop Codex credentials were read or reused. Real provider login, billed Codex inference, image understanding, live web search, and encrypted Matrix delivery through Codex have not been performed with live credentials for this change. Account/model entitlement and compaction behavior remain native to the runtime. Direct source links are preserved; opaque native citation markers are not resolved, so Agent instructions request ordinary Markdown source links.

## Runtime deployment (5 November 2026)

Deployed the validated runtime build with the matching standalone `codex-cli 0.166.0` in persistent storage. No existing Codex account credentials were copied. The launcher and unrelated services, including Tuwunel, were unchanged.

Stopped only Family Agents, backed up the stopped data directory and previous production build privately, replaced `dist`, and restarted through s6. Both Node and the Matrix Gateway run as UID 1000. The loopback and existing tailnet HTTPS `/api/health` endpoints report ready, Pi remains selected, and the original Agent is Running without an error. Existing Matrix session and signing-secret files are byte-identical across the restart.

The production frontend serves the new runtime selector and device-code sign-in controls. The actual service successfully launched its isolated Codex App Server: `account/read` reports unauthenticated and `model/list` discovers nine models with native reasoning metadata. No login or inference was initiated; the user will test Codex authentication and encrypted conversations from the existing control panel and Matrix client.

## Sign in with ChatGPT migration (5 November 2026)

Replaced the Codex adapter's legacy managed ChatGPT login with the current open-source Sign in with ChatGPT flow, while retaining native API-key login. Installed Pi 1.5.0 is also the current npm release and already supports the new OpenAI flow and a pasted full callback URL; the Codex adapter now follows the official registration and verified-identity contract using an independent credential store. Pi's providers and credentials were not changed.

`ChatGptAuth` persists a stable host ID and separate verified account/client registrations, supports loopback and pasted callback completion, reuses issued client IDs, verifies state/PKCE/JWT signature/issuer/audience/expiry/nonce and plan-use scopes, and serializes rotating refresh tokens with private atomic writes. Sign-out attempts renewable-session revocation and clears tokens while retaining registration metadata. Failed or cancelled attempts preserve a working connection. Existing legacy credentials do not authorize inference through the new flow.

The Codex child receives the access token only in its isolated environment and uses the documented Responses provider at `https://api.openai.com/v1`. Token replacement waits for live execution leases to finish before restarting the shared process and resuming persistent threads. Internal cancellation continues to work while a token replacement is queued. Authentication completion restores desired Agents without replacing existing Matrix clients.

Validation:

- All 68 Node tests and frontend/backend TypeScript checks passed, including 15 SIWC tests with locally signed JWTs and mocked OpenAI endpoints. Coverage includes full callback exchange, real loopback callback delivery, malformed requests, signature/nonce/identity/scope rejection, immediate cancellation during listener startup, cancellation during exchange/commit, expired grants, saved/new registrations, client-ID reuse after a failed code exchange, serialized refresh rotation, revoked refresh grants, and unconfirmed remote revocation.
- Runtime/client tests verify token isolation from process arguments, old-login rejection, two concurrent Agents during token replacement, cancellation and shutdown without process resurrection, callback-driven Agent recovery, and API-key success after a failed SIWC attempt.
- All 14 unchanged Rust Gateway tests passed.
- Headless Chromium with mocked APIs passed new authorization-link, pasted-URL, pending-flow reload, automatic completion, cancellation, invalid/stale callback, saved-account/new-account, plan-use notice, and retained API-key flows with no browser errors.
- The actual installed Codex 0.166.0 accepted the custom Responses provider, environment-only dummy token, native model discovery, explicit per-thread provider selection, dynamic image tool, read-only permissions, and live-search configuration in an isolated smoke test. No real SIWC login or model inference was performed; the user will test those after deployment.

Deployed this migration to the existing s6-managed service after backing up the stopped data and previous build. The loopback and existing tailnet HTTPS health endpoints report ready; Node and Gateway still run as UID 1000. The selected runtime, saved defaults, native thread history, and original Matrix session/signing files were retained. The earlier native ChatGPT connection is explicitly reported as legacy and requires new authorization; the Agent shows an authentication error until that authorization succeeds, then the authentication callback restores it automatically.

Live production smoke checks verified the new authorize endpoint, dynamic client registration, direct-plan scopes/resource, PKCE/nonce, stable host ID, manual callback prompt, and rejection/redaction of a synthetic invalid callback. The synthetic attempt was cancelled without exchanging or replacing credentials. The production frontend serves Continue with ChatGPT and Final Browser URL controls; legacy device-code controls are removed. API-key login is retained. Real sign-in and conversation testing are left to the user as requested.

The user subsequently completed the new Sign in with ChatGPT authorization and reported successful testing. Read-only production checks confirmed `auth_method: siwc`, `authenticated: true`, and the original Agent Running without an error.

## Native web-search diagnosis (5 November 2026)

The user's current-news question received a response claiming internet access was unavailable. The matching native thread contained no search calls. Its raw assistant reply had valid Markdown links; the existing Matrix path sends plain text, so the client could reinterpret those links when displaying or copying them.

Two configuration gaps were found with actual Codex 0.166.0 protocol probes: custom SIWC providers need `supports_standalone_web_search=true` to advertise native search, and Responses Lite's `functions.exec` wrapper needs `features.code_mode_host=true` to invoke it. The corresponding companion binary is required. Retained `features.code_mode=false` and all existing shell/browser/computer-use restrictions and read-only permissions. Updated the assistant instructions to attempt native search for current information, distinguish search permission failures from general connectivity, and emit plain source URLs for Matrix.

The optional `server/codex-search.test.ts` drives the actual installed binary against a local fake Responses/search server with dummy credentials. It verifies `functions.exec` → native `web__run` → `/v1/alpha/search` → model output, `external_web_access: true`, and no exposed shell/browser/computer-use execution tools. Enable it by setting `CODEX_BIN` when running tests.

The live authorized SIWC probe reached native search, which returned HTTP 401 with `error.type: rejected_by_hardened_oauth_boundary`, `error.code: hardened_oauth_rule_missing`, and the message that the ChatPass credential is not authorized for the requested operation. The same current token was used, without changing its scopes or stored credentials. This is a separate remote authorization boundary from successful Responses inference. Search remains unavailable for the observed SIWC grant; tool configuration and local sandbox changes cannot grant that endpoint access.

All 69 Node tests passed with `CODEX_BIN` set, including the actual-binary search regression; frontend/backend TypeScript checks and the production build passed. The native regression also passed in the application container as the service user after installing the version-matched Code Mode host companion. Deployed the configuration/instruction corrections through the existing stopped-data backup and s6 restart process. Both health endpoints report ready, SIWC remains authenticated, the original Agent is Running, and Matrix session/signing files are byte-identical. The production process has the tool-host and provider-search capability flags enabled; remote search authorization is still denied for the current grant.

## Explicit new/native/API-key connections (5 November 2026)

The user requested retaining both ChatGPT login methods after the new grant's search authorization failed. The existing application-owned native ChatGPT access token was still valid. A native Codex search request, generated through the actual installed binary and forwarded to `https://chatgpt.com/backend-api/codex/alpha/search`, returned HTTP 200 and search results. The emitted Bearer token matched the original cache and the native account header was present; this check did not rotate the stored credentials. A local synthetic model response triggered the real search operation, without running a new remote model turn or sending a Matrix message. This establishes search access for the observed native grant, separately from the earlier new-flow denial.

Added explicitly selected **Sign in with ChatGPT (New)**, **Codex Native Login**, and **API Key** connections. The upgrade preserves the active new connection and makes retained native credentials available for **Use Connection**. Native browser/device authorization and refresh remain Codex-owned. Independent private caches preserve other connections during setup, switching, and active-only sign-out. No search error automatically switches credentials. Pending native login blocks new turns, and cancelled or failed setup restores the previous connection.

Installed Codex 0.166.0 rejects `thread/resume` across provider IDs with the documented `modelProviderMismatch` discriminator. The adapter handles only that discriminator by creating a native `thread/fork` from stored history and atomically saving its new mapping; arbitrary resume failures still preserve the existing mapping and fail without replay. The actual-binary regression verifies the fork retains the full earlier turn and dynamic image tool and performs no model execution until fresh input arrives.

All 82 Node tests passed with `CODEX_BIN` set, including both actual-binary regressions and the new connection lifecycle/concurrency cases. Frontend/backend TypeScript checks passed. New coverage includes all three credentials coexisting, selected-only sign-out, restart persistence, early/foreign native completion events, cancellation after native `notFound`, timeout/crash/deactivation restoration, expired-SIWC recovery through other login methods, failed-commit recovery, no search fallback, and model discovery concurrent with credential commit. Chromium mocked flows passed all three methods, explicit cached switches, callback/device/browser polling and reload, cancellation, stale-write recovery, and independent model defaults without browser exceptions.

Deployed the production build through the existing s6 service after backing up the previous build and stopped data. Both loopback and tailnet HTTPS health endpoints report ready, the original Agent is Running without error, SIWC remains authenticated and selected, and the retained native connection is available. The native credential snapshot is byte-identical to the pre-deploy cache and private (0600 under 0700); Matrix session and signing files are byte-identical. Both native protocol regressions also pass inside the service container as its service user. A real Chromium production check verified all three methods, an available saved-native **Use Connection** action, no browser exceptions, and that changing the draft selector alone does not activate a connection. The user can now explicitly select the native connection and test current-news replies in Matrix.

## Native history recovery after connection switch (5 November 2026)

The user reported no Matrix reply after explicitly selecting the saved native connection. Production checks confirmed native authentication and inbound delivery, but three inbox entries failed before the native thread mapping changed; no model turn or outbound reply had been created. Native startup omitted the public SIWC provider definition. Codex therefore rejected the stored SIWC thread with `modelProviderNotConfigured` before the documented mismatch/fork recovery could run. The earlier native fixture kept both provider definitions present and did not cover that production startup condition.

The SIWC provider definition now remains registered across authentication choices; its token is still supplied only when SIWC is selected, with native mode using the built-in OpenAI provider and its native credentials. The actual-binary regression now uses the production transition from SIWC to built-in OpenAI with the SIWC environment token absent, verifies the mismatch, forks full saved history, and confirms no old inference is replayed. Gateway Running events also retain existing runtime/session errors so a connected Matrix client cannot hide a failed reply. New Manager regressions cover failure visibility, fresh-message recovery, explicit session recovery, and terminal failed inbox entries.

All 83 tests, frontend/backend TypeScript checks, and the production build passed. Both actual-binary regressions also passed inside the service container. A separate real native model turn in that container used only the existing native access token through Codex's external-token API (no refresh token copied or rotated), invoked live search, and completed with a nonempty answer and HTTPS source URL. It sent no Matrix message and used no private conversation history.

Redeployed and restarted the existing service with the user's selected native connection retained. Production startup successfully forked the previously saved SIWC conversation into a native continuation; the original history remains on disk. The Agent is Running without error, both new/native credentials remain configured, and Matrix session/signing files are byte-identical. The three failed inbox entries remain terminal and no reply was automatically re-executed; a fresh Matrix message is required.

## Family assistant tools, documents, and generated images (5 November 2026)

The user requested webpage/weather/market utilities, calculations/time, document processing, and image generation. The actual installed tool inventory already includes native web search/page reading/PDF screenshots/image search/weather/finance/sports, plus isolated JavaScript Math/Date/Intl and the local clock. Updated assistant instructions to use those tools and explain a specific failed capability rather than claiming all tools are unavailable. A real SIWC model turn through an authorized Responses relay emitted one custom tool call and its output, completed the correct arithmetic, and returned the native clock result. The original native connection stayed selected; no token refresh or credential mutation was performed. This confirms the earlier native search 401 is not a general tool prohibition. Current official SIWC preview limitations exclude hosted image generation, file search, and Code Interpreter.

The Matrix Gateway now accepts supported encrypted `m.file` attachments after owner/direct-room checks, rejects unsupported or oversized documents with an acknowledged terminal record, and sends only bounded decrypted bytes through IPC. Node validates canonical encoding and file metadata, extracts plaintext locally with fixed stdin-only parsers, preserves the owner caption, marks document content as untrusted, limits the combined model input, and revalidates the room after extraction. Text/code/CSV, selectable-text PDF, DOCX, and XLSX work for both adapters without changing the runtime interface or adding dependencies. Local extraction does not execute document code or macros; ZIP/XML and parser resource limits are covered by fixtures.

Native image generation is enabled outside SIWC, subject to SDK model/account gates. The native `family_agent` permission profile denies all local-file reads and writes with command network disabled, and is applied to defaults, thread start/resume/fork, and every turn. Text generation and conversation-image editing remain available, while arbitrary local image paths and symlinks are rejected before upload. The app validates and deduplicates completed image results, restricts artifact fallback to the exact private native thread/item path, and limits each reply to four generated images and 8 MiB total. A real native model turn in the service container generated a PNG of 991,642 bytes and the production image collector accepted it for delivery. The probe used access-only external authentication, isolated temporary history, and no Matrix message.

All 99 Node tests passed inside the service container as `abc`, including actual Codex search/history/image regressions and real local PDF/Office fixtures. All 15 Rust tests passed, frontend/backend TypeScript checks passed, and the new Gateway was built in a separate target directory and smoke-tested inside the container without touching the running executable. Native image fixtures cover generation, inline-image edits, denied repository/sibling/symlink reads even beneath a Git parent, SIWC image-tool absence with clock/calculation retained, output bounds, ownership, cancellation, and duplicate notifications.

Deployed the new Node build and staged Gateway together through the existing s6 service after backing up the stopped data, prior build, and prior Gateway. The selected native connection and existing conversation resumed successfully under the new permission profile. Both health endpoints report ready, the Agent is Running without error, Node/Gateway/Codex run as UID 1000, and Matrix session/signing files are byte-identical. No failed inbox entry was replayed. A production Chromium check verified document help, updated connection capabilities, unchanged active authentication when only the draft selector changes, no browser exceptions, and no desktop/mobile horizontal overflow. The SIWC live clock/calculation proof was repeated successfully under the final deny-all profile.

## Persistent family tools and local Python (6 November 2026)

Added eight fixed application tools for one-time reminders, daily briefing subscriptions, CSV/PDF export, and local Python statistics and plots. Both adapters use the same application-owned definitions and callbacks. Pi registers explicit SDK tools. Codex uses a process-local loopback MCP transport with a separate, revocable bearer capability for each active run; no third-party server, extension discovery, generic execution, or filesystem permissions are enabled. The installed App Server ignores resumed dynamic-tool changes and cached MCP header changes. Native unsubscribe/unload/resume therefore reloads the current run's tools and token on the same saved thread, preserving history without replay.

Schedules and occurrence leases live in additive SQLite tables. Jobs are scoped to the Agent, owner, Matrix identity, homeserver, and originating room. One-time reminders need no inference and do not wait behind a long model reply. Stopped Agents pause delivery. Safe reminder recovery retains the original outbound transaction; uncertain interrupted briefings pause for review instead of repeating inference. Daily times use IANA timezone rules, including DST gaps and folds, and skip missed bursts. Runtime initialization failure still permits Matrix reconnection and delivery of saved reminders without clearing the model error. Daily briefings require the explicitly selected native Codex connection and a completed native search result before delivery; scheduled input cannot create or cancel schedules.

Exports are encrypted Matrix files with validated PDF/CSV metadata, contents, canonical encoding, and stable delivery transactions. CSV exports preserve Chinese and spreadsheet quoting while neutralizing formula cells. The local worker accepts bounded table data and named descriptive/group/correlation operations, with optional bar, line, scatter, or histogram plots. It runs a fixed Python program with a private temporary directory, sanitized environment, process limits, and cancellation; arbitrary programs, local paths, and network instructions are not accepted. Matplotlib 3.11.2 and ReportLab 5.1.0 are pinned in the service's persistent private virtual environment. Matrix now receives typing indicators, one delayed progress notice, explicit failure notices, and cancellation feedback; late artifacts are discarded after cancellation.

Validation for this change:

- All 147 Node tests passed inside the service container as `abc`, with the installed Codex binary and real Python graphics/PDF dependencies enabled; no tests were skipped. Coverage includes existing-history tool upgrades, concurrent Agent isolation, retired-token rejection, duplicate-call protection, cancellation, schedule scope/timezone/lease recovery, independent reminder delivery, unavailable model authentication after restart, verified-search gating, and encrypted file delivery validation. The eight artifact tests were rerun after tightening early CSV control-character validation and passed.
- Frontend and backend TypeScript checks passed. The real worker generated extractable Chinese PDF text and actual PNG charts, and calculated missing-value statistics, grouped aggregates, and paired correlations correctly.
- All 17 Rust Gateway tests passed, along with Rust formatting and Clippy with warnings denied. The release Gateway was rebuilt in its isolated staging target directory without replacing the running executable.
- An isolated live native model conversation retained the same thread while creating a reminder and daily subscription, exporting CSV and PDF, and returning a Python-generated PNG chart. Both inbox turns completed successfully. A second isolated due-job check delivered a saved reminder without inference and a real live-search briefing, completed both occurrence records, and scheduled the next daily run. These checks used an access-only copy of the application's existing native connection, could not rotate its renewable grant, and sent no messages to real Matrix rooms.
- The production build and corresponding-source archive passed in a separate staging directory. Deployed Node, the rebuilt Gateway, and the Python/timezone launcher together through the existing s6 service after backing up the old executables, launchers, and stopped data. Loopback and tailnet HTTPS health checks report ready, the original Agent is Running without error, and Node/Gateway/Codex each run as UID 1000. The new Python interpreter and default timezone are active. Matrix session/signing files and the native thread mapping are byte-identical; inbox states remain unchanged with no failed execution replayed.
- A read-only production Chromium check verified the new reminder/briefing and CSV/PDF/Python help, all three retained authentication methods, the still-active native connection, and unchanged authentication when choosing only a draft connection. Desktop/mobile layouts have no horizontal overflow and no browser exceptions. Recoverable backups remain outside the checkout; temporary old executables were removed after comparing them with those backups.

The current production connection and conversation are retained. Real encrypted Matrix acceptance testing of the new requests is left to the owner.

## Installable control panel and project introduction (6 November 2026)

Added a same-origin web app manifest with a stable root identity, standalone launch mode, application colors, and 192/512 PNG icons rendered from the existing SVG brand mark. Assets use the existing `/assets/*` static route. A small React component exposes Install App only after Chrome supplies an install event, opens the browser confirmation on a user click, consumes each event once, and hides the action when installed or running standalone. Installation uses the existing service; no service worker, offline cache, API cache, or additional runtime is introduced.

The README now describes the current Matrix, runtime, authentication, scheduling, document, and data features and explains Chrome installation over trusted HTTPS or localhost. GitHub's repository description was updated and read back successfully. Chrome controls installation eligibility and prompt timing; a manifest does not force an automatic native dialog on every visit.

Frontend/backend TypeScript checks, the production build, and the diff check passed. A fresh persistent Chromium 156 profile loaded the staged production assets through the actual Hono static route: the manifest MIME type is `application/manifest+json`, both PNG icons decode at their declared sizes, and native CDP manifest/installability checks report no errors.

All 14 browser checks passed. Full Chromium, using a fresh persistent profile with foreground interaction, emitted a trusted `beforeinstallprompt` after 31 seconds and displayed the actual Install App action. Separate synthetic-event checks verified single use, dismissal, duplicate-click protection, installed/standalone suppression, and a safe failure hint. Home and Settings layouts fit 1280, 390, and 320 pixel viewports with no horizontal overflow, no JavaScript errors, and no backend writes. The lightweight headless shell did not emit the event; the full browser did, so the real-event result does not rely on synthetic dispatch.

Published the static assets and entry page atomically after backing up the previous frontend and source offer, retaining older asset hashes for open tabs. The backend process continued running. The actual tailnet HTTPS service passed the same native CDP manifest/installability checks and emitted a real install event in full Chromium. Read-only production checks preserved the active native login, reported no browser errors or horizontal overflow, and made no backend writes. The Agent remains Running without error; Matrix device/signing files and the native thread mapping are unchanged.

## Automatic Matrix reconnection (7 November 2026)

Reproduced a temporary sync failure leaving an Agent permanently Stopped: the later running event was rejected because the transport error was mistaken for an independent runtime failure. The Manager now tracks transient connection errors separately, clears only the matching transport status on recovery, and immediately drains queued work through its existing serial queue. Model, session, interrupted-reply, and delivery errors remain visible. Gateway status strings retain their redacted diagnostic text instead of becoming the generic Operation failed message.

The Gateway no longer abandons synchronization after eight temporary network or homeserver failures. It keeps the existing capped backoff and original device, and separates network failures from inbound persistence failures. Authorization failures, repeated inbound persistence failures, and sync-cursor write failures retain their terminal behavior. Interrupted or failed inference is never replayed.

All 157 Node tests passed in the service container with native Codex and the configured Python interpreter enabled, with no skips. New Manager regressions first failed against the old behavior and now cover automatic processing without another incoming message, preservation of independent errors, and diagnostic redaction. All 24 Rust tests, Clippy with warnings denied, Rust formatting, frontend/backend TypeScript checks, and the diff check passed. Rust regressions cover more than eight temporary failures, bounded backoff, saturation, and terminal authorization failures. The Node build and source offer were prepared outside the running checkout.

The staged release Gateway passed a real process readiness/shutdown check. After backing up the prior executables and stopped private data, installed only the changed Manager output, Gateway, and corresponding-source archive through the existing s6 service. Both configured Agents now report Running without errors through loopback and tailnet HTTPS; Node, Codex, and Gateway run as UID 1000. All ten saved Matrix identity/session and Codex thread-mapping files are byte-identical; only the two normal sync cursors advanced. All 34 inbox states are unchanged and no reply is awaiting delivery. No new encrypted owner DM was sent during deployment; a fresh owner message remains the live reply acceptance check.

## Silent waiting and typing lifecycle

Removed the automatic slow-reply progress message and its timer/configuration. The Manager keeps one pending typing update per turn, refreshes every eight seconds, and uses idempotent asynchronous cleanup. Completion waits for any active typing request and the final stop before publishing the answer or beginning a queued turn. Cancellation and shutdown trigger the same cleanup immediately; error notices and scheduled briefings also wait for it. Saved reminders do not modify an active chat's typing indicator.

The Gateway now sends the native Matrix typing endpoint explicitly for both states instead of relying on the SDK's local typing timestamp, which could suppress a stop after a delayed start. Active typing expires after 15 seconds. Each operation, including account-lock acquisition and authoritative owner-room validation, has a 1.5-second deadline; the typing HTTP request has a one-second timeout without retries. Optional typing errors return to the caller without changing Agent health. Existing room encryption, membership, direct-conversation checks, history, and durable reply delivery are preserved.

All 165 Node tests passed in the service container with native Codex and the configured Python interpreter enabled, with no skips. New behavioral regressions fail against the old Manager and pass with the fix, including silent slow replies, delayed requests, coalesced refreshes, consecutive turns, cancellation, model errors, shutdown, and briefing completion. Cancellation and shutdown also remain effective after model completion while the final typing clear is pending. All 27 Rust tests, Clippy with warnings denied, formatting, frontend/backend TypeScript checks, and the production Node build passed. Native HTTP tests cover explicit stop after the old cache-expiry interval, bounded typing lifetime, no retry, rejected third-party membership, lock deadlines, and cancellation of slow validation before any late typing send. The old SDK wrapper fails the new HTTP regression.

The staged release process passed readiness, optional typing failure without an Agent status event, and clean shutdown. Backed up prior executables and stopped private data, then installed the changed Manager output, Gateway, and source offer through the existing s6 service. Loopback and tailnet HTTPS health report both Agents Running without errors. All ten saved Matrix identity/session and Codex thread-mapping files and all 70 inbox states are unchanged; no delivery is pending. Installed executables match the staged artifacts and the waiting-message text is absent from the running Manager build. No new encrypted owner message was sent during deployment; live client confirmation remains with the owner.

## Codex and unified tasks, local verification on 16 December 2026

These results cover the first three phases in [the development plan](PLAN.md). They were obtained with isolated test data. Historical deployment entries above describe earlier releases.

- A clean npm install, TypeScript checks including the test files, the production build and all 173 Node tests passed with no skips. This included the pinned PDF and plotting packages, Poppler with CJK maps and the real Codex CLI 0.177.3 with its matching Code Mode host. All 27 Rust tests, formatting, Clippy with warnings denied and the locked release build passed.
- A local Responses/search peer and dummy credentials exercised the native App Server, four task tools, saved thread reuse, structured check results and restoration of ordinary replies. Inspecting native tool discovery caught a partial thread feature override that reset process restrictions. The regression now checks the actual offline tool list for unwanted command, web, image, goal and application tools.
- Isolated databases created with the previous store and scheduler at `6da8f19` covered both active Pi and Codex configurations. Old due times, queued transaction IDs and original Matrix thread routes survived. Interrupted model work paused. Legacy Pi files remained unchanged, including after Agent deletion. SQLite integrity and foreign key checks passed.
- Controlled-clock tests cover multi-step monitoring with two restarts and no prior model context, owner-confirmed refunds, silent checks, bounded continuation, cancellation during execution, stale deliveries, membership checks, invalid model output and uncertain execution recovery.
- Chromium exercised the loopback service on desktop and mobile with the real Gateway. With a fresh data directory, the panel offered three Codex connections and no runtime selector. Mocked catalog and settings responses exercised unavailable model handling, selection, thinking level changes and saving.

No production deployment, remote account sign-in, live model inference, external search entitlement check or encrypted owner message was performed for this change.

## Actor host verification

Verified locally on 16 December 2026 UTC against `68606c6`. The [architecture guide](ARCHITECTURE.md) describes ordering, transaction boundaries, restart behavior and upgrade precautions.

### Before and after

The previous 987-line Manager coordinated three Serial queues, separate due scans, busy sets, active turns and the Gateway. The new host has one pending-message table for immediate requests, scheduled wakes and outbound work. A 107-line kernel implements delivery, synchronous transactions and tracking of external work. The 201-line application entry point connects the actors and serializes settings changes. Each task owns its schedule and occurrence state. Each busy Agent owns one model slot. Matrix delivery and native Codex sessions progress independently.

| Physical source lines | Previous | Actor host | Change |
| --- | ---: | ---: | ---: |
| Server TypeScript, excluding tests | 5,278 | 5,633 | +355 (6.7%) |
| Server TypeScript tests | 5,080 | 6,007 | +927 (18.2%) |
| Gateway implementation before the test module | 1,402 | 1,490 | +88 |
| Gateway main file including tests | 2,143 | 2,334 | +191 |

Counts include blank lines and comments in direct `server/*.ts` files and `gateway/src/main.rs`. They exclude generated bindings, UI, probes and build output. Server implementation files increased from 18 to 25. The split reduces the number of responsibilities in one component, with additional code for atomic migration, lifecycle recovery, stale reply checks and protocol validation. The deployment still uses one Node process, SQLite and the two existing children. Removing the direct Rust tracing subscriber dependency also removed three unused locked packages.

### Automated checks and packaging

- Node 24.22.0, npm 11.19.1, Rust 1.100.1, Codex CLI and Code Mode host 0.177.3, Python 3.13.5 with the pinned PDF and plotting dependencies, and Poppler 25.03.0 were used.
- A clean `npm ci`, `npm run check`, strict TypeScript checking of the test files with unused locals and parameters flagged, `npm test` and `npm run build` passed. The baseline passed 173 Node tests. The actor host passed 202 with no skips, including the native binary fixtures enabled by `CODEX_BIN` and `GATEWAY_BIN`. Repeats with test file concurrency set to 2, 6 and 12 also passed.
- All 30 Rust tests passed. Formatting, Clippy across all targets with warnings denied, the locked release build of both binaries and `git diff --check` passed.
- Faults included real process kills before and after SQLite commit, a failed migration, failed outbox inserts, stale task leases, cancellation while preparing a document, shutdown during typing cleanup, delayed Codex acknowledgements, reconnects and identity replacement. Controllable clocks exercised scheduled checks and bounded drain timeouts.
- Reopened three synthetic installations built with the actual previous stores at `6da8f19` (Pi and Codex) and `68606c6` (Codex with adaptive progress). Encrypted credentials, legacy files, settings, device and history fixtures, pending work, task progress, occurrence IDs and transaction IDs survived. Interrupted fixed reminders obtained a new lease. Uncertain model work paused. SQLite integrity and foreign key checks passed.
- The downloadable source archive contained 266 allowlisted files. Each matched its source. A clean rebuild outside Git reproduced the manifest. The Compose template passed `docker compose config --quiet`. The staged release started with and without Codex, served the expected archive and health endpoint, retained a stopped Agent across restart and released its process lock on SIGTERM. Chromium checked the panel and Settings at 1440 × 960 and 390 × 844.
- A loopback login rejection reflected a synthetic password in the old Gateway's diagnostics. The new Gateway suppresses raw SDK tracing and reports a safe login error. The regression checks both stderr and IPC. The staged service also kept the value out of the HTTP API and logs.

### Isolated encrypted acceptance

An additional disposable Linux network namespace contained only loopback. It ran Synapse 1.167.0 with synthetic accounts, the compiled Matrix probe and Gateway, the application actors, and the pinned native App Server and Code Mode host. A local Responses peer supplied deterministic replies and tool calls. The Matrix traffic, encryption, native thread storage, tool calls, SQLite commits and child process failures were real. This fixture adds no production dependency.

- Started the Node and Rust code from `68606c6`, created two Agents and exchanged encrypted owner messages. Upgraded with two unacknowledged spool entries, one pending reply, one queued request and a threaded reminder. The saved reply arrived first. Both events retained their original thread targets, each model input ran once, and both device IDs, credential bytes, conversation history and task deadline survived.
- Delivered the restored reminder during a held native turn, cancelled that turn, and confirmed a personal follow-up only after an encrypted owner response. A lost acknowledgement after Matrix accepted a send led to a retry with the same transaction ID, one visible event and no repeated inference.
- Killed the Gateway and sent an encrypted message during recovery. Both devices resumed. Killed Codex during a thread turn, verified the encrypted failure notice and confirmed that only fresh input restarted it.
- Verified existing-DM discovery and repair of missing direct account data, outsider and group exclusion, rejection during a pending third-party invitation, avatar changes, byte-identical encrypted image return, and delivery of a CSV and Python chart in the original thread.
- Replaced an Agent account with both an unacknowledged event and a future task. Neither crossed identities. A damaged disposable crypto database was archived and recovered once using the saved signing identity. A second fault stopped the client as expected.

### Limits

This was local verification. No production container, family account or external Tuwunel service was changed. The destructive Docker driver, remote sign-in, paid or hosted inference, remote image generation and search entitlement were not exercised. SQLite commits are atomic, while external delivery relies on Matrix transaction deduplication. A blocked head delivery can delay later deliveries for that account. Cancellation cannot retract an accepted send. An uncertain model execution requires fresh owner input.
