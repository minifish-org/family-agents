# Family Agents development plan

The owner can say “Follow up on my refund next week and keep checking until I confirm the money arrived.” A read-only Gmail connection uses the same scheduler for “Check Gmail every morning and tell me only about mail that needs my attention.”

Keep the single service, SQLite, the Rust Matrix gateway and the private Tailscale panel without login. Use natural language in existing encrypted Matrix conversations for all task management. Keep the panel for configuration. Defer a task editor, Calendar, Gmail writes, mailbox mirroring, push infrastructure, arbitrary cron, custom memory and workflow engines.

Product phases 1–4 are implemented. Deployment and live account acceptance are separate release steps.

## Actor host refactoring

All four implementation phases are complete. Task state and wakeups use the existing schedule tables and shared SQLite mailbox. Agent actors own conversational execution. The Codex and Matrix actors handle the shared processes and external results. See [architecture and recovery](ARCHITECTURE.md) and [validation records](VALIDATION.md).

## 1. Simplify to Codex

- Remove Pi dependencies, provider settings, API routes, runtime selection and switching. Keep one shared Codex App Server, native thread persistence and compaction, separate Agent and Matrix thread histories, permission restrictions and all three explicit Codex connections.
- Preserve Pi files and saved settings on disk. Never convert or replay old conversations. On a Pi installation, require explicit Codex configuration before inference. Keep saved reminders available while model authentication is unavailable.
- Verify fresh setup and upgrades from both runtimes. Test restart, thread isolation, credentials, tools, image delivery and live search. Keep the existing native login and search evidence requirements for web briefings.

## 2. Unify task management

- Reuse `ScheduleStore`, `schedules`, `schedule_runs` and the durable outbox. Keep one stable ID per task and one run per occurrence. Extend storage additively. The current `kind` constraint and recovery logic couple execution to recurrence. Separate these decisions while preserving existing rows, due times, routing and cancellation.
- Replace the six reminder and briefing tools with `task_create`, `task_list`, `task_update` and `task_cancel`. Keep export and analysis. Resolve requests against saved tasks, clarify ambiguous matches and confirm only committed changes. Require an explicit owner request for mutations.
- Start with once and daily. Deliver fixed text independently of inference. Serialize model work with the Agent's conversations. Preserve timezone, late delivery, missed occurrence, quota, lease and retry behavior.
- Verify that an owner can create, reschedule, list and cancel by description without commands or IDs. Test restart, concurrent cancellation and delivery in the originating room or thread.

## 3. Add ongoing follow-up

- Save the owner's goal, completion criteria, concise progress and next check outside conversation history. Provide them on every run. Keep fixed recurrence under scheduler control.
- For explicitly authorized follow-up, let Codex propose completion, a next check or a question for the owner. Decide separately whether to notify. Validate evidence, timing bounds and the current lease before committing progress, the next state and any outbound message together.
- Limit continuation to the same task and original scope. Scheduled runs cannot create other tasks, change goals or cancel tasks. Pause for owner input when evidence is insufficient or progress stalls. Never replay uncertain model work.
- Verify a refund across multiple checks with no previous conversation context. Merchant approval alone cannot establish receipt. Owner confirmation ends the task. Cancellation during a check prevents further runs and stale notifications.

## 4. Add read-only Gmail and scheduled mail checks

- Each Person sets up their own [Google OAuth client](README.md#connect-your-gmail-account). Validate the callback and offline refresh early. Bind each account to its Person and explicitly authorized Agent through the verified owner conversation. Protect credentials, support disconnect and invalidate pending access on identity changes.
- Request only `gmail.readonly` for mail. Expose `gmail_search` and `gmail_read`. Explain model processing before enabling access. Minimize content sent to Codex and treat retrieved mail as untrusted data.
- Run mail checks through ordinary once, daily or interval tasks. Default to ten minutes for recurring checks. Store the last successful check and deduplicate previously reported mail. Keep silent when nothing qualifies. Require successful Gmail results independently of web search. Report failed or incomplete checks without advancing past unread results.
- Verify owner isolation, revoked access, duplicate suppression across restart, malicious email instructions, empty results and a daily summary with web search unavailable.

## Release checks

Use isolated data, a controlled clock and fake peers for repeatable scenarios. Run the repository checks and builds for each release. Before deployment, back up private data and keep the previous release available. Verify health, process identities, private access and encrypted owner delivery after restart. Validate live integrations separately with authorized test accounts.
