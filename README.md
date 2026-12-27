# Family Agents

Run personal AI assistants in your family's encrypted Matrix chats. Use the private web panel to set up accounts, then talk to an assistant, send photos or voice messages, or ask it to follow up on a task in your usual Matrix client.

> **Keep the panel private.** It has no login. Anyone who can reach it can change every Agent's settings, disconnect accounts and read memory summaries. Use loopback or a trusted private network. Never publish it on the public Internet.

Matrix encrypts the conversation between clients. The Agent decrypts accepted messages and sends relevant content to OpenAI through the selected Codex connection. All Agents share that connection, model, thinking level and quota. Each Agent has its own history and memory.

[Install](#installation) · [Docker](VALIDATION.md#docker-release) · [First conversation](#first-conversation) · [Tasks](#tasks) · [Gmail](#gmail) · [Troubleshooting](#troubleshooting)

## Installation

You need a reachable Matrix homeserver, an encrypted Matrix client and an existing Matrix account for each family member. Each assistant needs its own separate account and password.

Build on Linux with Node.js 24 or later, npm, Rust 1.96 or later, Cargo, a C compiler, Clang++ 21.1 or later, `pkg-config`, OpenSSL and GLib/GIO development headers, Git and `tar`. The first Gateway build fetches the pinned MatrixRTC sources and LiveKit WebRTC archive.

On Debian-based systems with LLVM 22 available, these commands install the native dependencies.

```sh
sudo apt-get update
sudo apt-get install build-essential pkg-config libssl-dev libglib2.0-dev clang-22 git tar
export PATH="/usr/lib/llvm-22/bin:$PATH"
clang++ --version
```

For model access, enable nested unprivileged user namespaces and unpack the full [Codex 0.177.3 Linux release](https://github.com/openai/codex/releases/tag/rust-v0.177.3) for your architecture. Choose `codex-package-<arch>-unknown-linux-musl.tar.gz`. Keep `bin/codex`, both companion executables, `codex-resources/bwrap`, `codex-path/rg` and `codex-package.json` together. Set `CODEX_BIN` to its `bin/codex` if it is off your `PATH`. Keep Git installed for memory processing.

### Build and start

Clone the [repository](https://github.com/minifish-org/family-agents) or unpack the panel's [source download](#source-and-license). Run the following in the project root.

```sh
npm ci
npm run build
npm run gateway:build
npm start
```

Node starts the Gateway. Open `http://127.0.0.1:18090`. Leave the service running and use Ctrl+C for a graceful stop. To reach a remote server, run `ssh -N -L 18090:127.0.0.1:18090 user@your-server` on your computer and open the same address.

Chrome may offer **Install App** on loopback or trusted HTTPS. The shortcut opens the same panel in a separate window. The server must stay online.

### Configuration

Set these variables in the service environment before startup. The application does not load `.env` files itself.

| Variable | Default | Use |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Panel listener |
| `PORT` | `18090` | Panel port |
| `DATA_DIR` | `data/` | Private storage relative to the working directory unless absolute |
| `GATEWAY_BIN` | `gateway/target/release/family-matrix-gateway` | Matrix Gateway executable |
| `CODEX_BIN` | `codex` | Linux Codex executable or a symlink to it |
| `FAMILY_TIME_ZONE` | `Asia/Singapore` | Clock and task default. Use `UTC` or an IANA zone such as `Europe/London`. |
| `PUBLIC_ORIGIN` | Unset | Exact browser origin behind a proxy, including scheme and nonstandard port, without a path or trailing slash |

For a persistent installation choose a private absolute data path outside the checkout and system directories. Use one instance per directory. Before upgrading, [back up the stopped service](VALIDATION.md#backup-and-rollback).

## First conversation

1. Open **Settings**. Enter your homeserver's base URL under **Matrix Server**, for example `https://matrix.example.org`.
2. In **Codex Authentication**, sign in using one of the [connections below](#codex-connections). Choose an available **Default Model** and supported **Thinking Level**, then **Save Settings**. Changes apply between turns.
3. Select **+ Add Person** and enter the owner's full Matrix ID, such as `@alice:example.org`. The panel looks up their display name. You never need the owner's password.
4. With that Person selected, choose **+ Add Agent**. Enter a different Matrix ID, its password and a display name. Optionally add an avatar and instructions. Choose **Create Agent** and wait for **Running**. A Person can have several Agents.
5. From the owner's account, send a message in an encrypted, invite-only direct chat with the Agent. An existing eligible DM works. Only those two accounts may be present, with no outstanding invitations or join requests.

### Codex connections

| Connection | How to use it |
| --- | --- |
| **Codex Native Login** | Sign in through a browser on the server or choose **Sign In with Device Code** on another machine. Required for scheduled web research and live voice calls. |
| **Sign in with ChatGPT (New)** | Choose **Continue with ChatGPT**. If the loopback callback cannot load, paste the entire final address into **Final Browser URL** and choose **Complete Sign In**. Keep that URL private. Image generation is disabled and search needs separate authorization. |
| **API Key** | Enter an OpenAI key and choose **Save API Key**. Model and tool access depend on that account. |

Each method has its own credentials, independent of desktop Codex. Choose **Use Connection** to activate a saved method. **Sign Out** clears only the active one. Switching preserves conversation history. A model listing or successful chat does not prove live search access. The service never switches methods after a failure.

## Using an Agent

- **Main timeline** messages share one conversation per Agent, even across DMs. **Reply in thread** starts a separate conversation with the starter as background when available. Replies stay in that thread. Edits do not start a new request. History survives restarts.
- To **interrupt a reply**, type `cancel` or `取消` in the same room and thread, or on the main timeline for a main reply. Saved tasks remain in place. Each Agent handles one request at a time, with up to ten minutes for a turn and its helpers. Other Agents can continue.
- To **pause an Agent**, open **Agent Details** and select **Stop**. Earlier messages finish first. Later requests and scheduled work wait for **Start**, even across restarts. A live call ends immediately.
- When **editing an account**, leave the password blank to keep it. Changing the Agent's Matrix ID requires a new password. Changing that ID or the homeserver retires affected tasks, queued messages and Gmail access. The Agent keeps its history and memory. Create a new Agent for a different owner. Deleting an Agent removes its current device store and private Codex home.

### Instructions and memory

Set or clear **Instructions** in **Agent Details**. Only the panel can do this. An Instructions-only save keeps Matrix connected and applies to the next message or check in every conversation. If another panel edited the same text, compare the versions and choose **Use latest** or **Keep my draft**. Keep secrets and mail out of this shared field.

Ask the Agent to remember, correct or forget a preference. Codex decides what to retain across that Agent's conversations. Changes to memory leave the original history intact. For a rule that must apply on the next turn, use **Instructions**.

Expand **Memory** or select **Refresh** for a read-only profile, preferences and tips. The count is the largest group of sessions consolidated in one Memory v2 update. The count needs a running Agent process and the summary needs a loaded conversation. Retry after the next chat if unavailable. Viewing memory starts no model turn.

**Background memory processing uses quota.** After an idle hour, a background turn can give Codex a chance to update memory. Triggers are at least six hours apart and stop after a possible follow-up unless there is new activity. Messages and due tasks take priority.

### Images and voice messages

Send a PNG, JPEG, WebP or GIF up to 8 MiB as an image to a model that accepts images. For generated images or edits, use Native Login or an API key with an eligible model and account. You can refer to images already in the conversation. A reply can contain up to four generated images totaling 8 MiB.

For recordings, choose a model marked **Voice**. Send encrypted Ogg, WebM, M4A, MP3 or WAV audio up to 8 MiB. Codex receives the recording directly. **A recording marked as a voice message by your client has the same task and Gmail permissions as text**, even if forwarded. The Agent cannot verify who spoke.

Images, ordinary audio uploads and their captions can list tasks but cannot change them or read Gmail. File uploads (`m.file`) receive a notice. The Agent skips the download and ignores the caption. Paste text or send a screenshot instead.

### Voice calls in Element X

Calls require Codex Realtime access and a working MatrixRTC installation. The homeserver must publish its HTTPS LiveKit authorization service under `org.matrix.msc4143.rtc_foci` or `m.rtc_foci` in `/.well-known/matrix/client`. The Gateway must reach that service, LiveKit and the Codex WebRTC peer. The server needs no microphone, speaker or LiveKit signing secret.

On a verified device, open the owner DM and choose **Voice call** and **Element Call** if prompted. Allow microphone access. A busy Agent declines. Calls last up to ten minutes. Hang up to finish and redial after a disconnect. Use messages for tasks, Gmail and images.

The Gateway decrypts audio in memory and sends it to OpenAI over a separate WebRTC connection. Family Agents does not record calls. Codex can retain a transcript in the main conversation. The **Voice** badge applies only to recorded messages.

## Tasks

Describe the goal in the owner DM. Include any deadline, notification condition or evidence you need. A schedule is optional.

| Try saying | What to expect |
| --- | --- |
| “Watch for the stable release and tell me when it ships.” | Codex chooses when to check public sources. The account needs working live search. |
| “Follow up on my refund until I confirm it arrived.” | The Agent can ask for an update and pause. Tell it when the refund arrives. |
| “What are you working on?” or “Move the refund check to Friday afternoon.” | Manage tasks by description, including from another thread in the same room. Results return to the original conversation. |
| “Stop following the release.” | Cancel the saved task. This is separate from interrupting a reply. |

**Timing is a lower bound.** New, resumed, rescheduled and continuing tasks wait at least 61 minutes from saving. The service rounds up to a ten-minute boundary in the task's local zone. The same minimum applies after each scheduled turn on that Agent. A turn finishing at 08:01 can move an 08:10 check to 09:10. Tasks already due together can run in the same wake. Ask for the saved local time if timing matters.

An Agent can have 20 active tasks, including paused ones. Each keeps its goal, completion criteria, progress and next check across restarts. The earliest check wakes the Agent. Compatible tasks can share a turn. Private checks have web search disabled. Each turn uses quota, even without a notification. Give ongoing tasks a stopping condition to limit follow-ups.

The Agent can continue silently, send an update, ask for input or pause if blocked. A proposed completion gets a separate immediate review that skips the timing minimum and rounding. Only the review's own final message can be delivered. The next ordinary check is timed from the review.

After a web or mail lookup, ask for task changes in a fresh text or voice message. If a check fails or is interrupted, resolve the issue and ask the Agent to resume it. A delivery retry uses the saved reply. Cancellation cannot retract a message already accepted by Matrix.

## Gmail

Each Person can connect one mailbox to one Agent in one confirmed DM, including that room's threads. Access is optional and read-only.

**Before connecting**, review the shared Codex account. Sender details, subjects, times, snippets and requested text go to OpenAI. Mail can remain in the Agent's history and memory, including context used in other conversations with that Agent. Replies can remain in Matrix and local delivery records. Disconnecting leaves that history intact.

1. Open the panel on loopback or a private HTTPS domain. Behind a proxy, set [`PUBLIC_ORIGIN`](#configuration) and exclude callback query strings from logs.
2. Select the Person, open **Gmail**, choose a started Agent and copy the **Redirect URI** ending in `/api/gmail/oauth/callback`.
3. Open [Google Cloud Personal mode](https://console.cloud.google.com/auth/overview/personal) with the account you want to connect. [Only the project creator can authorize it](https://support.google.com/cloud/answer/15544987?hl=en). Workspace accounts may need administrator approval.
4. Create a **Web application** OAuth client. Select the [AI agent option](https://support.google.com/cloud/answer/15549257?hl=en), register the exact URI and download the client JSON. Enable the [Gmail API](https://console.cloud.google.com/apis/library/gmail.googleapis.com). Keep the JSON private.
5. Import the JSON in the panel, review the disclosure and choose **Continue to Google**. Approve only [`gmail.readonly`](https://developers.google.com/workspace/gmail/api/auth/scopes). Stay in the same browser and finish within ten minutes.
6. Check the mailbox and Matrix IDs. Send only the one-time code as plain text in the Agent's encrypted owner DM. Never send a password, client secret or callback URL in chat.

Try “Find the last three messages about my booking” and “Read the latest one.” Searches return up to ten summaries. Reads return up to 16,000 characters of inline text, excluding attachments. The Agent cannot send, change or delete mail.

For a [task](#tasks), try “Watch for school trip emails and tell me only if I need to act.” Codex chooses whether to search on each check. There is no continuous scan or record of every message seen. A search can miss or repeat mail.

- **Reconnect** after access expires. Confirm the original account in the same DM, then ask to resume paused checks.
- **Disconnect** removes local access, cancels active tasks that used it and requests revocation. If revocation fails, remove access in [Google Account connections](https://myaccount.google.com/connections).

## Troubleshooting

Run `curl -fsS http://127.0.0.1:18090/api/health` and inspect each Agent's status. A ready Gateway can coexist with an Agent error. Open **Agent Details** for the diagnosis.

| Symptom | Check |
| --- | --- |
| Service will not start | Run from the project root. Check the Gateway build, binary path, data permissions and whether another instance holds the lock. |
| Matrix Server rejected | Use the homeserver base URL. Check access to `/_matrix/client/versions`. |
| No models or unavailable selection | Check the [Codex package](#installation), user namespaces and authentication. Refresh status and select an available model. The panel works without Codex. |
| No reply | Check **Running**, the owner ID and [room requirements](#first-conversation). Transient outages reconnect automatically. Correct login or storage errors before restarting. Send a fresh request after interrupted inference. Keep the original Matrix store and signing keys. |
| Silent or late task | Ask for its state and next check. Check the original room, model and any needed search or Gmail access. |
| Call fails or has no sound | Check device verification, microphone access and [media routes](#voice-calls-in-element-x). A stale membership can take up to 90 seconds to expire. |

## Source and license

The panel's **Download Source (.tar.gz)** serves the corresponding source at `/source.tar.gz` under the [GNU AGPL v3](LICENSE). See the [architecture](ARCHITECTURE.md) and [verification and release guide](VALIDATION.md).
