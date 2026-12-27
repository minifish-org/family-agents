# Verification and release

Use an isolated checkout, temporary data and local test peers for repeatable checks. Production deployment and live account acceptance are separate operations. Never use the family installation for fault injection.

## Repository checks

Start from a clean checkout with the [build tools and full Codex package](README.md#installation), Make, Clippy, rustfmt and `unshare`. In the project root, set `CODEX_DIST` to the unpacked distribution for the target architecture. The [Makefile](Makefile) checks both Node and Rust.

```sh
export CODEX_DIST=/absolute/path/to/codex-package
export CODEX_BIN="$CODEX_DIST/bin/codex"
export GATEWAY_BIN="${CARGO_TARGET_DIR:-$PWD/gateway/target}/release/family-matrix-gateway"
test "$("$CODEX_BIN" --version)" = "$(head -n 1 server/generated/codex/VERSION)"
unshare -Ur unshare -Ur true
npm ci
make check
cargo fmt --check --manifest-path gateway/Cargo.toml
make build
make test
git diff --check
env -u CODEX_BIN docker compose -f deploy/compose.yaml config --quiet
```

- `make check` runs `npm run check` and Clippy on all targets with warnings denied. This extra command checks tests excluded by the [server configuration](tsconfig.server.json).
  ```sh
  npx tsc --ignoreConfig --noEmit --strict --target ES2024 --module NodeNext --moduleResolution NodeNext --types node --skipLibCheck server/*.ts
  ```
- `make build` runs `npm run build` and `cargo build --locked --release --bins --manifest-path gateway/Cargo.toml`. This produces the server, panel, source archive, Gateway and test probe.
- `make test` runs `npm test` and `cargo test --locked --manifest-path gateway/Cargo.toml`. Check for skips. Omitting either binary variable skips its integration tests. The real binaries use dummy credentials and local peers. These checks cover transport, isolation and configuration. They cannot establish remote entitlement, speech recognition, memory quality or model judgment.

When upgrading Codex, run `npm run codex:generate` with the target `CODEX_BIN` in a clean tree. [Generation](scripts/generate-codex.mjs) replaces the checked-in bindings. Review the [version](server/generated/codex/VERSION), protocol diff, effective permissions and actual tool declarations before accepting the upgrade.

For development, start `DATA_DIR="$(mktemp -d)" npm run dev` and, in another terminal, `npx vite --host 127.0.0.1`. [Vite](vite.config.ts) proxies `/api` to `127.0.0.1:18090`. Rebuild the Gateway after Rust changes.

### Regression coverage

| Area | Checks to preserve |
| --- | --- |
| [Mailbox](server/actor-host.test.ts), [delivery](server/family.test.ts) and [feedback](server/family-feedback.test.ts) | Crash on either side of commit, queued Stop, delayed acknowledgements, typing cleanup, transport recovery, independent errors, stable delivery IDs |
| [Upgrade](server/migration.test.ts) and [storage](server/store.test.ts) | Reopen twice, fail midway, retry cleanup, preserve keys, mappings, device fixtures, task deadlines and order |
| [Scheduling](server/schedules.test.ts) and [wake execution](server/family-schedules.test.ts) | Controlled clock across DST and fractional offsets, shared alarms, separate review, cancellation, lease invalidation, downtime and interrupted claims |
| [Tool bridge](server/runtime-tool-server.test.ts), [native catalog](server/runtime-tools-native.test.ts) and [Gmail](server/gmail.test.ts) | Change permissions on a saved thread, reject helpers and stale IDs, verify empty and shared searches, malicious mail, disconnect and replacement grants |
| [SIWC](server/chatgpt-auth.test.ts), [native login](server/codex-native-login.test.ts) and [search](server/codex-search.test.ts) | Callback validation, simultaneous 401s, rotation and rollback, provider fork without replay, independent search authorization |
| [Native work](server/codex-native-work.test.ts), [images](server/codex-native-image.test.ts) and [calls](server/voice.test.ts) | Offline Shell, no local uploads, clock, helper cleanup, paginated transfer, extraction and consolidation, call admission and teardown |

## Isolated acceptance

### Startup and source download

After building, choose an unused loopback port. In the shell with the binary paths above, start with a fresh data directory.

```sh
export DATA_DIR="$(mktemp -d)" HOST=127.0.0.1 PORT=18091
echo "$DATA_DIR"
npm start
```

In a second terminal at the project root, verify readiness, the panel and the corresponding source.

```sh
base=http://127.0.0.1:18091
curl -fsS "$base/api/health"
curl -fsS "$base/" >/dev/null
check=$(mktemp -d)
curl -fsS "$base/source.tar.gz" -o "$check/source.tar.gz"
cmp dist/source.tar.gz "$check/source.tar.gz"
tar -tzf "$check/source.tar.gz" | LC_ALL=C sort > "$check/actual"
git ls-files | LC_ALL=C sort > "$check/expected"
diff -u "$check/expected" "$check/actual"
```

Expect `ready` and `gateway:true` with no source differences. [Packaging](scripts/source.mjs) uses an allowlist, rejects links and special files, and requires tracked files in Git. Check that no private data, local configuration or build output ships. Unpack into an empty directory outside Git and repeat the [build](README.md#build-and-start) through `npm run gateway:build`.

Stop with Ctrl+C, rerun only `npm start` in the first terminal to reuse the data, recheck health and stop again. Check lock release, permissions and SQLite. Expect `700` for the directory, `600` for both files, the [current schema](ARCHITECTURE.md#schema-upgrades), `ok` and no foreign key violations.

```sh
test ! -e "$DATA_DIR/.service-lock"
stat -c '%a %n' "$DATA_DIR" "$DATA_DIR/application.sqlite" "$DATA_DIR/credentials.key"
node --input-type=module <<'JS'
import { DatabaseSync } from "node:sqlite"
const db = new DatabaseSync(process.env.DATA_DIR + "/application.sqlite", { readOnly: true })
for (const name of ["user_version", "integrity_check", "foreign_key_check"])
  console.log(name, db.prepare("PRAGMA " + name).all())
db.close()
JS
```

### Panel and live integrations

Use synthetic panel data or authorized disposable accounts. Keep each integration result separate.

| Area | Procedure and expected result |
| --- | --- |
| Panel | Check desktop and 320–390 px layouts, empty and unavailable models, stale saves in two tabs and both draft choices. Expand and refresh Memory while editing. Verify plain text, no cross-Agent late response or background summary fetch, and no new model request. Check standalone installation when offered. |
| Matrix | Use the [probe](gateway/PROTOCOL.md#disposable-probe) with an existing DM and a direct invite. Verify missing direct-index repair, encrypted thread targets and rejection of outsiders, groups, third-party invites and file captions. Compare marked and unmarked audio. Interrupt a turn, restart and check for device continuity and no replay. |
| Tasks | Create a follow-up in a thread. List and reschedule it by description in the same DM. Restart and check that the saved time survives. Verify that a completion draft stays private until review and that only the reviewed reply arrives in the original thread. Cancel a second task and check that no later result is sent. |
| Model and mail | Test live search separately from a successful model turn. Check a direct HTTPS source and report authorization failures under the selected connection. Verify actual image generation separately. Follow [Gmail setup](README.md#gmail) with test mail, read a known message after token renewal, then disconnect and check that pending mail cannot be delivered. |
| Calls | Follow [Element X setup](README.md#voice-calls-in-element-x). Verify two-way audio through membership renewal, mute, hangup and redial. Check busy handling, rejection of video and shutdown on lost room eligibility. A simulated microphone cannot verify a physical phone. |

### Destructive Docker driver

**Use only on a disposable Docker installation.** [`scripts/live-e2e.mjs`](scripts/live-e2e.mjs) creates rooms and a temporary Person and Agent, changes the test profile, clears its avatar, restarts the container, kills its Gateway and deliberately corrupts the temporary crypto database twice. Expect one archived reset and then a terminal error. Cleanup cannot undo all remote changes.

Start with exactly one other running Agent, a working image-capable model and three separate test accounts on the configured homeserver. The driver expects `gateway/target/release/matrix-probe`, host access to the data and Gateway PID, and noninteractive `sudo -n docker top` and `restart`. Put `probe-owner.json`, `probe-agent.json` and `probe-outsider.json` in a private directory using the probe format. Never enable registration or change real account credentials for a test.

```sh
LIVE_CONTAINER=isolated-test LIVE_API=http://127.0.0.1:18092 \
LIVE_DATA_DIR=/absolute/test/data LIVE_RECOVERY_DIR=/absolute/test/probes \
node scripts/live-e2e.mjs
```

Inspect the private `live-e2e-results.json` in `LIVE_RECOVERY_DIR`, including cleanup. Keep it outside Git.

## Docker release

Build for the target Linux architecture and compatible glibc. Use Node 24, Docker Compose v2.20.2 or later and [Engine 25 or later for the health check start interval](https://docs.docker.com/reference/dockerfile/#healthcheck). The host needs nested unprivileged user namespaces and enforced AppArmor with an ABI 4.0 parser.

Keep the [Compose template](deploy/compose.yaml), [seccomp policy](deploy/agent-seccomp.json) and [AppArmor profile](deploy/family-agents.apparmor) together. Seccomp permits nested Bubblewrap. With `systempaths=unconfined`, AppArmor replaces Docker's system path masks so private procfs mounts work. Preserve the startup enforcement check, read-only root, empty capabilities and no-new-privileges setting. The [runtime image](deploy/Dockerfile) includes Git and runs as `abc` (UID 1000).

### Stage and install

Complete the [repository checks](#repository-checks) first. These commands assume a builder with UID 1000 and a service directory outside the checkout. [Stage](deploy/stage-runtime.sh) compiled output, production dependencies, matching source, Gateway and the clean Codex distribution in a **new** directory. Keep credentials out of `CODEX_DIST`.

```sh
service="$HOME/services/family-agents"
install -d -m 0700 "$service" "$service/config" "$service/data"
deploy/stage-runtime.sh "$service/runtime.next"
unset CODEX_BIN
```

The checkout stays unmounted. Compose reads `config/` on the host, mounts `runtime/` read-only at `/opt/family-agents` and mounts `data/` writable at `/var/lib/family-agents` by default. Keep private overrides in `config/.env`. Preserve `CONTAINER_DATA_DIR` (the absolute **container** path), `FAMILY_TIME_ZONE`, `FAMILY_PORT` and `PUBLIC_ORIGIN` across upgrades. The container's default `CODEX_BIN` is `/opt/family-agents/codex/bin/codex`. An exported host path would override it.

- For a **first install**, copy the template with `install -m 0600 deploy/compose.yaml "$service/config/"`. Set any private overrides before starting.
- For an **upgrade**, [stop and back up](#backup-and-rollback) the existing service. Merge the Compose changes into the local file, preserving private overrides. Move the stopped release to an unused sibling, for example `mv -T "$service/runtime" "$service/runtime.previous"`.

For either path, run these commands from the checkout after preparing the configuration.

```sh
docker build -t family-agents-runtime:node24.22.3 deploy
install -m 0600 deploy/agent-seccomp.json "$service/config/"
sudo install -m 0644 deploy/family-agents.apparmor /etc/apparmor.d/family-agents
sudo apparmor_parser -r /etc/apparmor.d/family-agents
mv -T "$service/runtime.next" "$service/runtime"
cd "$service/config"
docker compose config --quiet
docker compose up -d --force-recreate --wait
```

### Verify the release

```sh
docker top family-agents -eo uid,pid,comm
docker exec family-agents cat /proc/self/attr/current
curl -fsS http://127.0.0.1:18090/api/health
```

Adjust the port for `FAMILY_PORT`. Verify Node and the Gateway both run as UID 1000, the profile reports `family-agents (enforce)`, health reports `ready` and the intended Agent states are present. Check the panel and `/api/health` through the private HTTPS route too. Retain the previous release and backup until verification succeeds. Use `docker compose restart` only for an unchanged configuration.

### Backup and rollback

Stop Family Agents before replacing executables or copying data. From the checkout, run `(cd "$service/config" && docker compose stop)`. Preserve the running image under a separate tag before rebuilding. Back up all of `data/` alongside the matching private configuration, profiles and release. Treat the entire backup as sensitive. Stored messages and native history can contain plaintext. Use `0700` for private directories and `0600` for private files.

| Under `DATA_DIR` | Preserve together |
| --- | --- |
| `application.sqlite` and `credentials.key` | All Host records, queued content, receipts, grants, credentials and bindings with their separate master key |
| `matrix/<id>/` and `matrix-archives/` | [Device state and recovery files](gateway/PROTOCOL.md#device-and-sync-recovery) and stores archived after identity changes |
| `codex/home/` and `codex/host-home/` | Native login cache, process home and pre-upgrade shared history |
| `codex/agents/<id>/` | Private `home/`, `host-home/` and `threads/<hash>/` path identities, histories, artifacts and memories |
| `pi/` and `agents/<id>/sessions/` | Preserved legacy data |

Allow space for both copies during [history transfer and schema upgrades](ARCHITECTURE.md#schema-upgrades). Never delete device stores or replace a missing signing identity to fix a login error.

If migration fails, address the reported cause before retrying. To roll back, stop the service and keep the failed installation separately. Restore the previous image, release, configuration, profiles and **entire matching pre-upgrade data directory** at the original path and ownership. Reload the restored AppArmor profile, recreate the container and [verify it](#verify-the-release).
