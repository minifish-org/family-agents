# Family Agents development plan

The owner can say “Follow up on my refund until I confirm the money arrived.” The Agent chooses when to start and when to check again. It can use the same mechanism to watch a connected Gmail inbox for mail that needs attention.

Keep the single service, SQLite, the Rust Matrix gateway and the private Tailscale panel without login. Use natural language in existing encrypted Matrix conversations for all task management. Keep the panel for configuration. Defer a task editor, Calendar, Gmail writes, mailbox mirroring, push infrastructure, arbitrary cron, custom memory and workflow engines.

Product phases 1–4 are implemented. Deployment and live account acceptance are separate release steps.

## Actor host refactoring

All four implementation phases are complete. Task state and wakeups use the existing schedule tables and shared SQLite mailbox. Agent actors own conversational execution. The Codex and Matrix actors handle child processes and external results. See [architecture and recovery](ARCHITECTURE.md) and [validation records](VALIDATION.md).

## 1. Simplify to Codex

- Remove Pi dependencies, provider settings, API routes, runtime selection and switching. Keep one selected Codex connection and login owner. Give each Agent its own App Server, native history and memory. Preserve native compaction, separate Matrix thread histories, permission restrictions and all three explicit Codex connections.
- Preserve Pi files and saved settings on disk. Never convert or replay old conversations. On a Pi installation, require explicit Codex configuration before inference. Keep the panel available while model authentication is unavailable.
- Verify fresh setup and upgrades from both runtimes. Test restart, thread isolation, credentials, tools, image delivery and live search. Keep native login for public web tasks and disable web search for private tasks.

## 2. Unify task management

- Reuse `ScheduleStore`, `schedules`, `schedule_runs` and the durable outbox. Keep one next wake per Agent and one stable ID per task. Give each task its own lease and delivery transaction at a wake. Preserve existing rows, due times, routing and cancellation. Retire fixed reminders without converting literal text into model input.
- Use `task_create`, `task_list`, `task_update` and `task_cancel`. Resolve requests against saved tasks, clarify ambiguous matches and confirm only committed changes. Require an explicit owner request for mutations.
- Let Codex choose each task’s next check within the owner's constraints. Run messages and wakes through the same Agent execution path. Use one ordinary Codex turn per model request. Present only due goals in each authorized conversation and permission scope. Commit one decision per task and keep one Agent wake at the earliest pending check. Preserve timezone, quota, leases and delivery retries.
- Verify that an owner can create, reschedule, list and cancel by description without commands or IDs. Test restart, concurrent cancellation and delivery in the originating room or thread.

## 3. Add ongoing follow-up

- Save each goal, completion criteria, next check and concise progress outside conversation history. Let Codex align compatible checks, share work and avoid duplicate updates.
- Let Codex judge completion and choose whether to continue, ask for input or report a blocker. Notification is independent of continuation. Validate the result format, time representation and current lease before committing progress, the next state and any outbound message together.
- Limit decisions to the tasks in the current turn and their original scope. Scheduled runs cannot create other tasks, change goals or cancel tasks. Never replay uncertain model work.
- Verify immediate and delayed continuations, unchanged progress across restarts, completion without mandatory evidence and requests for owner input. Cancellation during a check prevents further runs and stale notifications.

## 4. Offer read-only Gmail tools in the confirmed conversation

- Each Person sets up their own [Google OAuth client](README.md#connect-your-gmail-account). Validate the callback and offline refresh early. Bind each account to its Person and explicitly authorized Agent through the verified owner conversation. Protect credentials, support disconnect and invalidate pending access on identity changes.
- Request only `gmail.readonly` for mail. Expose `gmail_search` and `gmail_read`. Explain model processing before enabling access. Minimize content sent to Codex and treat retrieved mail as untrusted data.
- Give eligible task wakes the same two read-only tools. Allow a single lookup to serve multiple authorized tasks. Codex decides whether to search or read mail, what to report and when to continue. Keep inbox polling and mail filters out of the scheduler.
- Verify grant isolation, cancellation, delivery after restart, malicious email content, empty searches and a wake that skips both tools.

## Release checks

Use isolated data, a controlled clock and fake peers for repeatable scenarios. Run the repository checks and builds for each release. Before deployment, back up private data and keep the previous release available. Verify health, process identities, private access and encrypted owner delivery after restart. Validate live integrations separately with authorized test accounts.
