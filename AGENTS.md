# Family Agents

Family Agents gives each family member private AI assistants in their existing Matrix client. Keep the LAN panel limited to configuration and read-only status. It has no login, roles, chat, task editor or session controls. Write source, comments, UI, documentation and commits in English. Keep private data and credentials out of Git.

## Architecture boundaries

Read [Architecture and recovery](ARCHITECTURE.md) before changing execution, persistence or routing.

- One Node.js process serves Hono and React, hosts SQLite actors and the shared clock, and supervises the children. Keep [ActorHost](server/actor-host.ts) independent of Matrix, Codex and task policy. Wire actors in [FamilyAgents](server/family.ts). Reuse the mailbox and domain tables without adding brokers, schedulers or workflow engines.
- One Rust Gateway uses the official Matrix SDK for all accounts, devices, encryption, sync, profiles and media. Keep application logic in Node and follow the [Gateway protocol](gateway/PROTOCOL.md).
- Keep [the runtime interface](server/runtime.ts) independent of native protocol types. Use only Codex. Share one connection selection, model, thinking level and login owner. Isolate each running Agent in its own App Server. Leave history, compaction and memory to Codex.

## Invariants

- Each Person has a unique full Matrix ID. Each Agent has one owner and a dedicated account. Accept only the verified owner's decrypted input. Revalidate the encrypted one-to-one DM before execution and every send. Derive routes on the server and keep all output in the original room and thread.
- Serialize work per Agent. Each synchronous SQLite step consumes the exact mailbox sequence and commits related state and outgoing mail atomically. Run external effects between transactions. Recheck identity, versions, leases and turn tokens after awaits. Interrupt only the matching turn. Never replay uncertain inference. Retry committed delivery with its original transaction ID.
- Only the panel writes Agent Instructions. Manage tasks through explicit natural-language owner requests. Keep the [tool catalog and permissions](ARCHITECTURE.md#application-tools) fixed in code. Limit Gmail to confirmed read-only access. Keep Calendar out of scope.
- Fail closed on [isolation](ARCHITECTURE.md#process-isolation). Never run model commands or follow model-supplied paths in Node or Rust. Keep credentials out of diagnostics and API responses. Never switch connections automatically.

## Verification and release

Use the [repository checks](VALIDATION.md#repository-checks) and [isolated acceptance tests](VALIDATION.md#isolated-acceptance). Follow the [Docker release procedure](VALIDATION.md#docker-release) for staging, backup, rollback and verification. Ship Node and the Gateway together. Never modify or restart the external Tuwunel homeserver.
