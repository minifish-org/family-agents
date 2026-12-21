# Family Agents

A private, self-hosted control panel for family AI assistants in encrypted Matrix chats.

Give each family member their own assistants, each with a dedicated Matrix account, name, avatar, and instructions. Manage them from the private web panel, then chat through your existing Matrix client. Each Agent has its own Codex App Server, history and memory. A single login can serve the family. Family Agents verifies owner-only routing, wakes Agents for saved tasks and delivers replies and generated images.

- **Owner-only chat.** Each Agent responds to its owner's verified, encrypted Matrix direct messages.
- **Persistent conversations.** Codex manages history and automatic context compaction separately for each Agent and Matrix thread.
- **Three independent connections.** Choose Sign in with ChatGPT, Codex Native Login or an API key. Capabilities depend on the selected model and account.
- **Tasks in plain language.** Describe a goal. Your Agent chooses when to check each task and can share work across tasks that are due together. Goals and progress survive restarts.
- **Optional read-only Gmail.** Each Person connects their own Google OAuth client to one Agent in a verified DM. Search and read mail on demand or ask for a recurring check.
- **Text, images and voice messages.** Models marked **Voice** accept spoken questions and requests in Matrix. Native image generation depends on the connection, model and account.
- **Voice calls in Element X.** Call an Agent from its encrypted direct chat using MatrixRTC, LiveKit and Codex Native Login.
- **Installable control panel:** open the panel in a standalone Chrome app window while conversations stay in Matrix.

> The control panel has **no login or access controls**. Anyone who can reach it can manage all local configuration. Keep it on loopback or a trusted private network; do not expose it to the public Internet.

[Requirements](#requirements) · [Installation](#installation) · [Docker deployment](#docker-deployment) · [Install in Chrome](#install-the-control-panel-in-chrome) · [First conversation](#first-conversation) · [Configuration](#configuration) · [Troubleshooting](#troubleshooting) · [Development](#development)

## How it works

A **Person** identifies a family member by their full Matrix ID, such as `@alice:example.org`. An **Agent** belongs to that Person and uses a different Matrix account, such as `@alice-assistant:example.org`. One Person can have multiple Agents.

```text
Family member's Matrix client
           │ encrypted direct messages
           ▼
Existing Matrix homeserver
           │
           ▼
Family Agents ─── model provider
      ▲
      │ configuration
Private web control panel
```

Only encrypted, invite-only, one-to-one direct messages between an Agent and its owner are accepted. Group chats, outsiders, and self messages do not trigger replies. Existing eligible direct conversations are discovered automatically.

Matrix encryption protects messages in transit between clients. The Agent decrypts accepted messages and sends the relevant content to Codex for a response. Application tools manage saved tasks and provide authorized read-only access to Gmail. Codex can run offline commands in an isolated Linux sandbox. Agents have no writable workspace. Extension discovery stays disabled. Native live web search is available when the model and account permit it. A per-turn authenticated loopback bridge inside Node exposes the fixed application tools.

The [actor host](ARCHITECTURE.md) keeps pending owner messages, task wakeups and outbound deliveries in SQLite. A slow model turn occupies one assistant. Other assistants can continue independently. The panel stays available when Codex is unavailable.

## Requirements

Before installing, prepare:

- An existing Matrix homeserver reachable from the machine running Family Agents. Family Agents does not install or administer a homeserver.
- A Matrix account for each family member, and a separate existing Matrix account and password for each Agent. Create Agent accounts through your homeserver's normal process.
- A Matrix client that supports encrypted direct messages.
- Linux with nested unprivileged user namespaces and the official `codex-cli 0.177.3` distribution, including its matching Code Mode host and Bubblewrap. Use a supported Codex connection. The panel remains usable without model access.

To build from source, install:

| Tool | Requirement |
| --- | --- |
| Node.js | 24 or later, with npm |
| Rust and Cargo | Rust 1.96 or later |
| Native build tools | C compiler, Clang++ 21.1 or newer, `pkg-config`, OpenSSL and GLib/GIO development files |
| Other tools | Git and `tar` |

On Debian/Ubuntu, install the native build dependencies with:

```sh
sudo apt-get update
sudo apt-get install build-essential pkg-config libssl-dev libglib2.0-dev clang-22 git tar
export PATH="/usr/lib/llvm-22/bin:$PATH"
```

Install Node.js and Rust separately at the versions above. The commands below use a Unix shell.

## Installation

Clone the repository, install dependencies, and build both application components:

```sh
git clone https://github.com/minifish-org/family-agents.git
cd family-agents
npm ci
npm run build
npm run gateway:build
```

Run these commands from the repository root. The first Rust build fetches the pinned MatrixRTC source and LiveKit's matching WebRTC archive. The WebRTC build uses `clang++` on your PATH. If your distribution uses another LLVM package name, check the compiler version with `clang++ --version` first.

Install the Codex distribution on the service host. Make `codex` available on the service account's PATH or set `CODEX_BIN` to its executable. Keep the companion, resources and package metadata from the same distribution together.

Start the application from the repository root.

```sh
npm start
```

Open **http://127.0.0.1:18090** on the same machine. Keep the terminal running; press `Ctrl+C` to stop the application gracefully. Node starts and supervises the Rust Gateway automatically.

To open the panel from another computer without changing its loopback listener, use an SSH tunnel:

```sh
ssh -N -L 18090:127.0.0.1:18090 user@your-server
```

Then open `http://127.0.0.1:18090` on your computer. The server must be running Family Agents, and local port 18090 must be free.

### Install the control panel in Chrome

The control panel includes a web app manifest with standalone display mode. Open it in Chrome through `http://localhost:18090`, `http://127.0.0.1:18090`, or a trusted HTTPS address. For another machine, use the SSH tunnel above or HTTPS while keeping access private.

Use **Install App** in the control panel, or Chrome's install option in the address bar or browser menu when available. Chrome decides whether and when to offer installation based on its own eligibility rules and your previous choices; an automatic prompt is not guaranteed on every visit. See [Chrome's installation criteria](https://web.dev/articles/install-criteria).

Installation adds an app shortcut and a separate window for the same control panel. Assistants continue to run on the service host, which must stay running and connected to Matrix and the selected model provider.

## First conversation

### 1. Configure Matrix and Codex

1. Open **Settings** and enter your **Matrix Server** URL, for example `https://matrix.example.org`.
2. In **Codex Authentication**, choose a connection method and sign in or enter an API key. Use **Codex Native Login** for scheduled web checks.
3. Choose a **Default Model** and a supported **Thinking Level**, then select **Save Settings**.

The model list shows available models for the active connection. An unavailable saved model stays visible as a warning until you choose a replacement. Shared model and thinking settings take effect between turns.

### 2. Add a Person and an Agent

1. Return to the home screen, choose **+ Add Person**, and enter the family member's full Matrix ID. Their public display name is fetched when available.
2. With that Person selected, choose **+ Add Agent**.
3. Enter the Agent's dedicated Matrix ID, account password, and display name. Optionally upload an avatar and add instructions, such as “Help me practice English with short, friendly replies.”
4. Choose **Create Agent** and wait for its status to become **Running**. If it shows **Error**, open the Agent to see the message.

The Person and Agent must use different Matrix accounts. Family Agents signs in to the Agent's account; it does not need the Person's password.

### 3. Send a message in Matrix

From the Person's Matrix client, open an encrypted, invite-only direct message with the Agent's Matrix ID and send a message. You can use an existing eligible conversation or create a new direct conversation. Keep the room limited to the owner and Agent, with no other members or pending invitations.

The Agent replies in the same Matrix room. Conversation state is restored after normal restarts. To send images, select a global default model that supports image input.

To give a topic its own conversation, open **Reply in thread** on a message in your Matrix client and send your follow-up there. The same Agent creates a separate Codex session on the first thread turn and can use the thread starter as background when it is available. Text, attachments, and notices return to that thread. Messages sent in the main timeline use the Agent's existing conversation.

Thread history persists on disk and resumes on demand. Stopping the Agent or restarting the service releases live sessions and preserves their history. The Agent handles one request at a time across its conversations. A thread session is tied to its homeserver, owner, Agent account, room, and root message.

Open an Agent in the web panel to edit its details or use **Start**, **Stop**, and **Restart**. Leave the password blank while editing to keep the stored password.

**Stop** takes its place in the Agent's queue. An active reply and requests already queued ahead of Stop can finish. Later requests wait for **Start**. Once Stop succeeds, restarting the service preserves the paused state and pending requests. To interrupt a reply immediately, send `cancel` or `取消` in the same conversation.

### Call an Agent in Element X

1. Choose **Codex Native Login** in Settings and use a signed-in account with access to Codex Realtime. Start the Agent. The **Voice** badge for recorded messages is independent of Realtime access.
2. On a verified Element X device, open the same encrypted one-to-one chat. Tap the phone icon, choose **Voice call** and allow microphone access. If prompted for a provider, choose **Element Call**.
3. Speak after the Agent joins. Hang up in Element X to finish. **Stop** in the panel also ends a call immediately. Each call can last up to ten minutes.

Calls require an existing MatrixRTC deployment. The configured homeserver must publish its HTTPS LiveKit authorization service in `org.matrix.msc4143.rtc_foci` at `/.well-known/matrix/client`. The Agent needs network access to that service, its LiveKit server and the Codex WebRTC peer. The Agent uses its existing Matrix account and the selected Native Login. No microphone, speaker, LiveKit signing secret or separate OpenAI API key is required on the server.

Only a fresh audio ring from the owner in an eligible DM can start a call. Group calls, video calls and silent joins are ignored. A busy Agent declines a call. Messages and task checks wait for the active call to finish. Use a Matrix message for tasks, Gmail, image generation or changing instructions.

MatrixRTC encrypts audio between the caller and the Agent. The Agent decrypts the caller's microphone in memory and sends audio to OpenAI over a separate WebRTC connection. Family Agents does not record the call. Codex can retain a transcript in the Agent's private main conversation history. A dropped call must be dialed again.

### How the Agent works

Each message starts one ordinary Codex turn. The Agent can use tools, check results and correct mistakes several times before it replies. Any helpers available under Codex’s default settings share the turn’s ten-minute limit. The same Agent processes its other messages after the turn ends. Send `cancel` in the same conversation to interrupt it.

The Agent can read the clock. Native Sleep is disabled, so for work that needs another turn, ask the Agent to [save a task](#tasks-in-your-matrix-conversation). On waking, the Agent reviews due tasks in their original conversations. It can finish individual goals, ask for input, report a blocker or save progress and choose when to check each task again. The Agent is free to process messages between wakes.

### Agent instructions

Set, edit or clear Instructions only in the private panel under **Agent Details → Instructions**. Changes apply on the next message or task check, including in existing Matrix threads. Saving just the instructions keeps Matrix connected and preserves conversation history. Chat messages, voice calls and Codex memory cannot edit this field.

Anyone who can open the panel can read these instructions. Keep private facts, mail and credentials out of them.

If a saved preference changes while you have the editor open, an untouched field refreshes automatically. If you have a draft, compare both versions and choose **Use latest** or **Keep my draft** before saving.

### Agent memory

Each Agent has its own [Codex memory](https://learn.chatgpt.com/docs/customization/memories?surface=app) across its main chat, Matrix threads and task checks, even when Agents share a login. A new conversation can receive a short summary. Codex can search earlier notes and conversation summaries for relevant words and read selected details when needed.

In **Agent Details → Memory**, expand the read-only view to see the profile, preferences and general tips in the Agent’s current Codex summary. **Refresh** reads it again. The session count shows the largest number of distinct sessions Codex has consolidated together in a single Memory v2 update. Repeated updates to the same sessions do not add to that number.

**Anyone with panel access can read this summary.** It can contain personal details. The panel omits individual notes, the conversation index and raw history. Opening the view never starts an Agent or a model turn. The count needs a running Agent process and the summary needs a loaded conversation. If a value is unavailable, try again after the Agent’s next conversation.

You can ask the Agent to remember, correct or forget something. For example, “Remember that for travel updates I prefer the local departure time first.” Codex can save a searchable note before it appears in a summary. A correction or request to forget something leaves the original conversation history intact.

Each Agent reuses one private background session to trigger Codex memory processing. This lets Codex consider the main conversation even if you never use Matrix threads. Messages and tasks stay in their original conversations. The background session cannot send replies, manage tasks or access Gmail. Codex excludes its history from memory.

After an hour of inactivity, the service can start a background turn with an empty text item. It adds no prompt. **This turn and native memory processing use model quota.** Background turns are at least six hours apart. If Codex can extract notes before it can merge them, one later turn gives it a chance to finish. With no further activity the checks stop. New messages and due tasks take priority. Resuming the main conversation can restart the idle hour.

Codex chooses what to retain and can delay or skip an update. Existing conversations can search notes while the summary is unchanged. For a rule that must apply on the next turn, use **Instructions**.

### Connect your Gmail account

This is optional. Each Person supplies their own Google Cloud client and authorizes their own mailbox. There is no shared Google client to configure in the deployment. One grant covers **one Agent in the encrypted owner DM where you confirm it**, including threads in that room.

**Before connecting**, review the shared Codex connection in Settings. Matching sender names, subjects, timestamps, snippets and requested message text go to OpenAI for processing. Mail read during a conversation or a task may remain in that Agent’s Codex history and memory, including context available in other conversations with that Agent. Replies can remain in Matrix and the private delivery records. The panel has no login. Anyone with panel access can disconnect a grant. The panel offers no mailbox viewer.

1. Open the private panel over HTTPS, for example through Tailscale Serve, or use `http://127.0.0.1:18090` on the same machine or through a tunnel. For a TLS reverse proxy, set `PUBLIC_ORIGIN` to the exact browser origin, including the scheme and any nonstandard port, without a trailing slash. Keep callback query strings out of proxy logs.
2. Select **Person → Gmail**. Choose a started Agent and copy the displayed redirect URI. It ends in `/api/gmail/oauth/callback`. Google requires an [exact registered redirect URI](https://developers.google.com/identity/protocols/oauth2/web-server). The browser returns to this private address.
3. With your own Google account, open [Google Cloud Personal mode](https://console.cloud.google.com/auth/overview/personal). A [Personal project](https://support.google.com/cloud/answer/15544987?hl=en) is limited to its creator. Create a **Web application** client, register the URI from the panel and select the [AI agent option](https://support.google.com/cloud/answer/15549257?hl=en). Download the client JSON when Google displays it. Enable the [Gmail API](https://console.cloud.google.com/apis/library/gmail.googleapis.com) in that project. Workspace accounts may need approval from their organization.
4. Select that JSON file in the panel, review the processing notice and choose **Continue to Google**. Approve only [Gmail read-only access](https://developers.google.com/workspace/gmail/api/auth/scopes) (`https://www.googleapis.com/auth/gmail.readonly`). The service verifies offline refresh and the mailbox address. Keep the JSON file private and outside the checkout.
5. Check the mailbox and Matrix IDs in the browser. Send just the displayed one-time code in your existing encrypted DM with that Agent. Complete setup within ten minutes in the same browser. Never paste a Google password, OAuth callback URL or client secret into chat.

Ask “Find the last three messages about my booking” and then “Read the latest one.” Searches return up to ten summaries. Individual reads return up to 16,000 characters of inline text. The Agent skips attachments, never opens email resources and cannot send, modify, mark as read or delete mail. Calendar is outside this integration.

**To follow up on mail**, try “Watch for an email from the school about the trip. Tell me only if I need to act.” The Agent saves an ordinary task in that conversation. If another mail task in the same conversation is due at the same time, Codex can use one search for both. A wake uses Codex even when the inbox is empty. Codex decides whether to search, which query to use, which messages to read and when to check again. You can give it timing constraints or a date range.

The Agent can use its conversation history and saved progress to avoid repeating updates. The service does not scan Gmail between wakes or track which messages the Agent has seen. A search can miss a message or return it again. Ask for a direct search if you need to confirm a particular email.

If Google revokes access, choose **Gmail → Reconnect**. Authorize the original Google account and confirm in the same Agent DM. Tasks that used that connection retain their progress and stay paused until you ask the Agent to resume them.

Choose **Gmail → Disconnect** to remove the local credentials, cancel active tasks that used that connection and request revocation at Google. If necessary, remove the grant under [Google Account connections](https://myaccount.google.com/connections). Disconnecting preserves existing conversations. Changing the Agent’s Matrix identity or homeserver also invalidates the local connection. After a disconnect, set up the grant and request new checks for the new identity.

### Tasks in your Matrix conversation

Describe the goal in your encrypted direct message. You can include a deadline, a time preference or a condition for notifying you. Your Agent can decide when to work without asking you for a schedule.

| Ask the Agent | What happens |
| --- | --- |
| “Remind me to do laundry this evening.” | An ordinary task wakes the Agent to prepare and review a reply. The Agent's other checks can delay delivery. |
| “Watch for the stable release and let me know when it ships.” | The Agent chooses its first check, reviews live sources and decides when to look again. It can stay silent until it has evidence. |
| “Prepare a transport briefing before I leave at 07:00. Only tell me about disruptions.” | The Agent uses your departure time to decide when to check and whether to send an update. |
| “Watch for school mail that needs me to act.” | The Agent chooses when to check the connected Gmail inbox and filters new mail against your request. |
| “Follow up on my refund until I confirm it arrived.” | The Agent can ask a question and pause for your answer. |
| “The merchant approved it, but I haven't received the money.” | The same task keeps your update and the Agent chooses its next check. |
| “The refund arrived. We're done.” | Your confirmation completes the personal follow-up. |
| “What are you working on for me?” or “Stop following that release.” | The Agent looks up tasks by description and clarifies ambiguous matches. |

**One wake per Agent.** Each task has its own next check. The earliest check wakes the Agent. The Agent can align two mail checks and search once for both. A task due tomorrow stays out of today’s checks.

**Timing.** Ordinary messages can be answered immediately. For a new, resumed or rescheduled task, the earliest check is 61 minutes after saving. The Agent chooses a delay or future time. The service rounds up to local minutes 00, 10, 20, 30, 40 or 50. The default time zone is `Asia/Singapore`. You can specify another IANA zone such as `Europe/London`.

The same 61-minute wait applies across tasks on one Agent after each scheduled turn. If a check finishes at 08:01, another check due at 08:10 moves to 09:10. Tasks already due together can run in the same wake. Other Agents keep their own times. The service checks the clock every second.

When saving a task, Codex derives completion criteria from your goal and keeps any conditions you give it. An ongoing mail check can send several updates before you ask it to stop. The task retains its goal, criteria and progress through restarts and conversation compaction. Codex checks new findings against the goal, revises a failed approach and records what to verify next. A correction about one task stays with that task. An Agent can have up to 20 active tasks, including paused ones. Paused tasks wait for your input.

Tasks due in the same conversation with the same permissions share one Codex turn. Separate rooms, Matrix threads, public searches and different mailbox permissions require separate turns. They share the Agent’s execution slot with your messages. Web tasks require **Codex Native Login**. Codex chooses when to use native search within those tasks. Private tasks have web search disabled. They can use the two read-only Gmail tools when the original grant is still active in the confirmed DM.

**Completion review.** When Codex first judges a task complete, the Agent saves the proposed result and immediately requests a separate turn in the same conversation to verify it against your goal and criteria. This review skips the wait and rounding. The next ordinary check must be at least 61 minutes after the review finishes. Only the reviewed final reply can reach you. Codex can also finish silently, continue the task, ask a question or pause if blocked. Ongoing checks can still send progress updates without a completion review. Include any required evidence or personal confirmation in your request.

Each wake uses a model turn, even when progress is unchanged. There is no run count limit. Give a stopping condition or deadline if you want to limit follow-ups.

**Control and recovery.** The Agent confirms changes after saving them. It can tell you both the next check for a task and when the Agent will next wake. You can describe an existing task to change, resume or cancel it. Only direct requests can change saved tasks. After a web or email lookup or a message with an attachment, confirm changes in a separate text or voice message. Automated checks have no task-management tools. Type `cancel` or `取消` in the same room and thread to stop the current reply without cancelling saved tasks.

Each task belongs to the original homeserver, Agent account, owner and room. You can manage it across threads in that room. Results return to the original thread. **Stop** pauses work and **Start** resumes it. Overdue work gets one wake. Codex can pause individual tasks for input or a blocker. A failed, invalid or interrupted turn pauses all tasks submitted in that turn. Ask the Agent to resume after resolving the issue. A failed Matrix delivery retries the saved result without repeating the model work.

**Upgrading existing tasks.** Previously saved deadlines stay in place until rescheduling or a conflicting Agent wake. The upgrade pauses fixed reminders that have yet to run. You can list and cancel those records. Already committed replies remain in the delivery queue. Tasks keep their IDs and progress. Existing daily times and intervals become part of the task description so the Agent can still follow them. If the previous version saved only a shared wake, each pending task starts there or at its own later requested time. Existing Gmail checks become private tasks. The previous filter and check time are available to Codex as context. Codex decides how to continue when they wake.

### Matrix attachments and application tools

Paste text into the chat or send a photo or screenshot as an image. A caption is optional. The Host sends media without adding a request when the caption is empty. The Agent sends the image directly to Codex for models that support visual input. The typing indicator clears before the reply arrives.

For voice messages, choose a model marked **Voice** under **Settings → Default Model**. This setting applies to every Agent. Use the microphone in your Matrix chat to ask questions, manage tasks or search and read Gmail in the conversation where you connected it. The Agent passes the recording directly to Codex and replies in the same conversation without local transcription or conversion.

The Agent relies on the voice marker (`org.matrix.msc3245.voice`) sent by your Matrix client. It cannot verify who spoke. Forwarding a recording with that marker from your account gives it the same task and Gmail permissions as your typed messages. Audio uploads without the marker, images and their captions cannot authorize task changes or Gmail reads. Type the confirmation code when first connecting Gmail.

Matrix treats a file upload (`m.file`) separately from an image (`m.image`) or audio message (`m.audio`). A file upload, including a text file, receives a notice in the same conversation. The Gateway skips the download and the Agent ignores the caption. The pinned [Codex turn input](server/generated/codex/v2/UserInput.ts) has no general document type.

| Application tools | Purpose |
| --- | --- |
| `task_create`, `task_list`, `task_update`, `task_cancel` | Manage delegated work in the current owner conversation. |
| `gmail_search`, `gmail_read` | Search or read the owner's mailbox in the confirmed conversation, including authorized task wakes. |

## Configuration

Set environment variables in the shell or service manager that starts the application:

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Address for the control panel listener. |
| `PORT` | `18090` | Control panel port. |
| `DATA_DIR` | `data/` | Private data directory, resolved from the working directory. |
| `GATEWAY_BIN` | `gateway/target/release/family-matrix-gateway` | Path to the Rust Gateway executable, relative to the working directory unless absolute. |
| `CODEX_BIN` | `codex` | Path to the Codex CLI executable on the service host. |
| `FAMILY_TIME_ZONE` | `Asia/Singapore` | Default IANA timezone for tasks and relative dates. |
| `PUBLIC_ORIGIN` | Unset | Exact allowed browser origin, such as `https://agents.example.org`, when a reverse proxy changes the request host. This does not add authentication. |

For example, to use a different port and an absolute data directory:

```sh
DATA_DIR=/absolute/path/to/family-agents-data PORT=18091 npm start
```

The application reads environment variables from its process; it does not automatically load a `.env` file. Only one application process may use a data directory at a time.

For a persistent service, choose an absolute `DATA_DIR` outside the Git checkout and reuse it on every start. Keep service settings, secrets and backups outside the source and release directories. See [Docker deployment](#docker-deployment) for a single-container example.

Changing the Matrix Server setting reinitializes Agent connections, archives previous Matrix stores, and isolates pending work from the old server. Reenter credentials if the new server requires them.

### Codex connections and upgrades

**Upgrading from Pi.** Upgrading preserves Pi credentials, model defaults and conversation files on disk. The service leaves that history untouched. The first start keeps the Matrix server, accounts, scheduled work and private data, and clears the active model selection. Choose a Codex connection and model in **Settings** before running model turns. Existing Codex installations retain their saved model, credentials, connection and threads. See [Tasks in your Matrix conversation](#tasks-in-your-matrix-conversation) for changes to older tasks.

Codex requires the official CLI package, including its matching `codex-code-mode-host` companion (protocol types currently generated with `codex-cli 0.177.3`). Responses Lite models use that isolated host to invoke native tools. The login process has Shell and Memory disabled. Browser tools remain disabled across all processes. Choose **Sign in with ChatGPT (New)**, **Codex Native Login**, or **API Key**. Each connection is saved separately. **Use Connection** explicitly activates a saved connection. Native ChatGPT OAuth and token refresh remain owned by Codex. The Host encrypts ChatGPT plan registrations, renewable credentials and separate native credential snapshots in `application.sqlite`. None of these connections reuse desktop credentials. Model discovery lists the runtime's catalog and reasoning efforts. Catalog presence alone does not guarantee account access to a model.

For the new ChatGPT sign-in, open the authorization link and approve access to your ChatGPT plan. If your browser is on another machine, its final `http://127.0.0.1:.../auth/callback` page may not load. Copy the entire address from the browser and paste it into **Final Browser URL**, then choose **Complete Sign In**. Keep the code and URL private. The app checks the authorization state, PKCE exchange, ID-token signature/identity/nonce, and granted plan-use scopes before replacing a working connection. Saved account registrations retain their own client IDs for future sign-in. A native Codex login does not authorize the new flow. For **Codex Native Login**, use **Sign In with Device Code** when your browser is on another machine, or the native browser flow when its loopback callback can reach the service. Existing native credentials can be selected with **Use Connection** without replacing the new connection. Sign-out clears only the active connection; other saved connections remain available.

Requests authorized through the new flow are sent through the documented Responses provider using a token in the child process environment. SIWC tokens refresh before expiry. New turns wait for existing turns to finish. Codex processes then restart with the refreshed token and resume persistent threads. Signing out of the new flow clears its local tokens and attempts remote session revocation. Review usage and app access in [ChatGPT usage settings](https://chatgpt.com/settings/usage). Follow current OpenAI account and application eligibility requirements.

Sign in once using **Codex Native Login**. A dedicated App Server manages the login and model catalog. Each running Agent uses a separate App Server and private home. The Host sends it the current access token over private stdio. If several Agents need renewal at once, the Host asks the login process to refresh once. Only that process holds the renewable native credential. Stopping one Agent leaves the others connected.

The selected connection, model, thinking level and account usage limits remain global. Each Matrix thread keeps a separate Codex history. All of an Agent’s conversations share its [native memory](#agent-memory).

Messages, task wakes and helpers can use restricted native Shell for calculations, text processing and in-memory scripts. Commands have a read-only system runtime, no network access and no writable workspace. Native web search and authorized application tools remain separate. Conversation history stays in Codex and task progress stays in SQLite. Upgrades leave earlier scratch files in place and outside each Agent’s sandbox.

Set `CODEX_BIN` to the Linux distribution’s `bin/codex` or a symlink to that executable. Keep `DATA_DIR` outside system runtime directories. Each Agent starts inside its own filesystem and process namespaces. The login cache, application database, encryption key, Matrix devices and other Agents’ homes stay outside. If the sandbox cannot start, check the complete distribution, user namespaces and [container security profiles](#docker-deployment). There is no unrestricted fallback.

The Host passes panel Instructions unchanged through `turn/start.additionalContext`, including an empty value when cleared. Codex discovers available tools through the per-turn catalog. The Host adds no behavioral prompt to the conversation. Existing conversations may retain earlier instructions in native history. It accepts text, images and audio according to the selected model and returns final assistant text, source links, and attached images through the existing Matrix delivery path. Internal reasoning and tool diagnostics are not sent to Matrix. Unsupported approvals are declined and the limitation is reported. Native web search uses live mode, subject to runtime/model/account support; there is no additional search service. See the [official App Server protocol](https://learn.chatgpt.com/docs/app-server).

Native web search is a separate capability from model inference. The SIWC provider declares standalone search support, but the observed ChatGPT plan grant on 5 November 2026 was denied by `/v1/alpha/search` with HTTP 401, `hardened_oauth_rule_missing`. ChatGPT sign-in and ordinary conversation work with that grant; live news search remains unavailable until the provider authorizes that operation. Reconnecting or widening the local sandbox does not grant access to the search endpoint. The existing native ChatGPT connection was separately verified against its native search endpoint and returned HTTP 200 with search results. Choose **Codex Native Login**, then **Use Connection**, to use that connection. The app never automatically changes authentication after a search failure. Switching between the new and native providers continues from a native fork of the saved history, preserving the original thread without replaying previous messages. Account-specific search access can change.

The current Codex model can use local JavaScript calculations, data transformations, the native clock, and timezone conversion without web-search permission. Native web tools also cover public webpage reading, PDF screenshots, image search, weather, market quotes, and sports where the selected model/account authorizes that endpoint. The new Sign in with ChatGPT flow supports function/custom tools; the observed search denial is not a general tool ban. Its current public route does not support hosted image generation, file search, or Code Interpreter. See [OpenAI preview limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations).

Codex image generation is enabled for native/API-key connections when the model and account support it, and disabled for the new sign-in route. Ask for a new image or edits to images already in this conversation. Completed images return as encrypted Matrix images after the turn completes, with at most four generated images and 8 MiB total per reply. The `family_agent` profile blocks local image paths before upload. Browser automation and automatic MCP or extension discovery remain disabled.

Matrix displays Markdown in model replies and task reports as rich text in compatible clients. The gateway keeps the original text as a fallback, including for long messages that exceed the rich-text size budget. Codex uses source links with direct HTTPS URLs because Matrix cannot resolve opaque native citation markers.

## Data and backups

By default, private data lives in `data/`, which is excluded from Git. The application creates private directories with mode `0700` and private files with mode `0600`.

| Location inside `DATA_DIR` | Contents |
| --- | --- |
| `application.sqlite` | All persistent Node Host state, including People, Agents, settings, inbox and outbox, actor mail, Matrix reset markers, tasks, runs, grants, Codex connection selection, host ID and conversation mappings. Matrix passwords, Google credentials, Codex registrations, account details and credential snapshots are encrypted. |
| `credentials.key` | Separate master key for encrypted Host data. Keep it with the matching database when backing up or restoring. |
| `pi/`, `agents/<id>/sessions/` | Preserved legacy data on installations upgraded from Pi. |
| `codex/home/`, `codex/host-home/` | Native login state, its active `auth.json`, the login process home and retained history from the earlier shared process. |
| `codex/agents/<id>/` | The Agent’s private `home/` for native histories, artifacts and memory, its isolated `host-home/` and Matrix thread directories. Preserve these paths across upgrades. |
| `matrix/<id>/` | Matrix device session, encryption keys, sync state, and pending events. |
| `matrix-archives/` | Matrix stores archived after identity/server changes or recovery. |

**Stop the application and back up the entire data directory together.** Restore it with its ownership and private permissions intact. A database without its credential key, Codex files and Matrix stores is not a complete backup. Protect backups because they contain credentials, conversation content and encryption keys.

**Upgrading an existing installation** requires the Node application and Rust Gateway from the same release. Start them with the existing data directory. The first open migrates the database in one transaction, retaining pending messages, delivery IDs, task progress and deadlines. Version 8 imports the Host's previous connection files, ChatGPT host ID and registrations, and main and Matrix thread mappings. Only after the commit does it remove the matching originals. A restart can finish interrupted cleanup without reimporting files. Version 9 records the task version, decision and changed non-mail progress on new checks. Earlier checks keep their original data. Version 10 transfers each saved conversation into its Agent’s private home on first use, including any earlier history required by a paginated fork. The originals stay in place. Allow disk space for both copies. Version 11 adds completion review to future checks. Older tasks without criteria use their original goal for review. Previously completed tasks stay closed. The migration leaves Codex history, the Matrix device directory and the separate key in place. If the migration fails, correct the reported problem and restart. To downgrade, restore the pre-upgrade backup together with the earlier release. See [recovery guarantees](ARCHITECTURE.md#recovery).

Normal restarts preserve Matrix devices and conversation state. Do not delete Matrix stores to troubleshoot a login error. An account with an existing signing identity needs its original signing secrets to verify a replacement device; a password alone is insufficient. Family Agents preserves native signing secrets separately and does not replace an unknown account identity.

After an interrupted model execution, send a fresh message to continue. The application retries completed replies awaiting delivery with the original transaction ID after checking room membership again. A remote server may have accepted a send before a connection failed. Cancelling a task cannot retract a message the server already accepted.

`ScheduleStore` commits each occurrence, progress, next check and any outbound message together. Delivery retries use the same Matrix transaction ID and revalidate routing and the task version. A model check with an uncertain outcome pauses for owner review. Old work cannot be delivered under a replacement identity or homeserver.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Application fails to start or the Gateway is unavailable | Run from the repository root, run `npm run gateway:build`, and check `GATEWAY_BIN` if overridden. Read the terminal output for the startup error. |
| Matrix Server cannot be saved | Use the homeserver's HTTP(S) base URL, not its web client URL. Check that the application can reach `/_matrix/client/versions` on that server. |
| No models are available | Check the Codex installation and connection, refresh its status, and select an available model. An unavailable saved model is kept visible as an explanatory message. |
| Agent shows Error | Open its details and check the reported error, Matrix account credentials, and Codex connection. Correct the problem before restarting it. |
| Agent temporarily stops during a Matrix outage | It reconnects automatically with a capped delay and resumes queued messages after a successful sync. Authentication or local storage errors still require attention; connection recovery does not clear unrelated model errors. |
| Agent does not reply | Check that it is Running, the sender matches its owner's full Matrix ID, and the room is encrypted, invite-only, and a direct conversation containing only those two accounts, with no third-party invitations. |
| Images fail | Select a model with image input support. Send images as Matrix photos. Native generation and editing also require a supported connection and model. |
| A voice call keeps ringing | Verify the calling device in Element X, check the owner DM and select Codex Native Login. Start a new **Voice call** after the previous call has ended. If the server could not send a leave event, the Agent's expiring membership can take up to 90 seconds to disappear. |
| A call connects without sound | Check the phone's microphone permission and mute state. Verify the LiveKit authorization service, SFU and WebRTC media routes are reachable from the Gateway. |
| Voice messages fail | Check for **Voice** in the model list. Use an encrypted Matrix audio message up to 8 MiB in Ogg, WebM, M4A, MP3 or WAV format. If no model lists voice support, send text. |
| A task is late or silent | Start the Agent and check its model access, Matrix connection and original owner-only room. Ask what it is working on and when it plans to check again. |
| A web task is rejected or paused | Select Codex Native Login with working live search. Ask to list tasks, then ask to resume the existing task after restoring access. |
| A follow-up paused | Ask the Agent what it needs. Supply an update, confirm completion or ask it to stop. |
| Changes are rejected as stale | A panel or Matrix update changed the record. Load the latest version, review your edits, and save again. |

Check service readiness with:

```sh
curl --fail http://127.0.0.1:18090/api/health
```

The endpoint returns core readiness and individual Agent statuses. An Agent can be offline while the Gateway is ready. If Matrix disconnects during a reply, the Agent stays offline until it reconnects. A completed reply waits in the outbox. Reconnection and successful delivery preserve unrelated runtime errors.

## Development

See [the architecture diagram and execution guarantees](ARCHITECTURE.md) for the actor boundaries.

- **Node.js/TypeScript** runs Hono, serves the React UI and hosts the Task, Agent, Matrix and Codex actors. The actor host provides synchronous SQLite transitions, immediate and delayed mail, per-Agent command ordering and tracking of active work.
- **The Rust Gateway** uses the official `matrix-rust-sdk` for Agent authentication, sync, encryption, profiles and media. Node communicates with it over [versioned JSONL](gateway/PROTOCOL.md).

To work on the application after `npm ci` and `npm run gateway:build`, start the backend in one terminal:

```sh
npm run dev
```

Start the frontend in another terminal, also from the repository root:

```sh
npx vite --host 127.0.0.1
```

Open the URL printed by Vite. It forwards `/api` to the backend at `127.0.0.1:18090`. Rebuild the Gateway after changing Rust code. Use a separate `DATA_DIR` for development so it does not share a production instance's data.

Run the automated checks with:

```sh
npm run check
npm test
npm run build
cargo test --locked --manifest-path gateway/Cargo.toml
cargo clippy --locked --manifest-path gateway/Cargo.toml --all-targets -- -D warnings
cargo fmt --check --manifest-path gateway/Cargo.toml
```

After building the Gateway, set `GATEWAY_BIN="$PWD/gateway/target/release/family-matrix-gateway"` for the local login rejection and credential privacy regression. Tests cover crashes on both sides of a transaction commit, migration, actor isolation, owner-only routing, lifecycle operations, persistent Codex threads, task recovery, progress, cancellation and Gateway policies. Read [`AGENTS.md`](AGENTS.md) before changing architecture or routing, and [`VALIDATION.md`](VALIDATION.md) for deployment acceptance results and remaining limitations.

Regenerate version-matched Codex protocol types with `npm run codex:generate` after installing the target CLI version. Integration tests exercise a fake stdio server without model credentials. Set `CODEX_BIN` when running `npm test` to include isolated native checks with local authentication, model and search fixtures, dummy credentials and real App Servers. The Shell and memory checks require Git and the bundled sandbox helper. They exercise commands, isolation and consolidation with real Codex processes. Native startup, authentication, live model inference, image understanding, and live search depend on the service host's CLI, credentials, and model access. Do not claim those live checks passed without running them.

The optional `scripts/live-e2e.mjs` driver is destructive. Run it only on an isolated Docker test deployment with dedicated test accounts. It restarts the container, changes settings and deliberately corrupts a test Agent's crypto store. Set `LIVE_CONTAINER`, `LIVE_API`, the host path `LIVE_DATA_DIR`, and `LIVE_RECOVERY_DIR` containing the three private probe files. The isolated instance must have a working Codex model and connection. Never run this driver against production.

## Docker deployment

Run one dedicated container with a read-only release and a separate writable data directory. The service runs as UID 1000. Docker publishes the control panel on host loopback only. Use a trusted private tunnel for remote access.

Use a Linux Docker host with AppArmor enabled, a parser supporting ABI 4.0 and unprivileged user namespaces. The [Compose template](deploy/compose.yaml), [seccomp policy](deploy/agent-seccomp.json) and [AppArmor profile](deploy/family-agents.apparmor) work together. The container drops all capabilities and prevents privilege escalation. Seccomp allows nested Bubblewrap sandboxes. Docker’s default system path masks block the private procfs mounts those sandboxes need. The template uses [Docker’s system paths option](https://docs.docker.com/reference/cli/docker/container/run/#security-opt) to replace the masks with explicit AppArmor protections. It refuses to start unless `family-agents` is in enforce mode. Keep the startup check and both policies together on upgrades.

| Host directory | Purpose | Container access |
| --- | --- | --- |
| Git checkout | Code, tests and public templates | Unmounted |
| `config/` | Local Compose file, seccomp profile and optional `.env` | Read by Compose on the host |
| `runtime/` | Compiled app, corresponding source archive, production dependencies, Codex distribution and Gateway | Read-only at `/opt/family-agents` |
| `data/` | Accounts, credentials, devices, sessions and SQLite | Read/write at `/var/lib/family-agents` by default |

Build on Linux for the target architecture with a compatible glibc, Node 24, npm, Rust and Docker Compose v2.20.2 or later. Start from a clean checkout with the prerequisites above. The following example uses a new directory outside the checkout and assumes the builder has UID 1000.

```sh
service="$HOME/services/family-agents"
install -d -m 0700 "$service" "$service/config" "$service/data"
install -m 0600 deploy/compose.yaml deploy/agent-seccomp.json "$service/config/"
sudo install -m 0644 deploy/family-agents.apparmor /etc/apparmor.d/family-agents
sudo apparmor_parser -r /etc/apparmor.d/family-agents
docker build -t family-agents-runtime:node24.22.3 deploy
npm ci
npm run check
npm test
npm run build
npm run gateway:build
export CODEX_DIST=/absolute/path/to/codex-distribution
deploy/stage-runtime.sh "$service/runtime"
cd "$service/config"
docker compose up -d --wait
curl -fsS http://127.0.0.1:18090/api/health
```

Set `CODEX_DIST` before staging to the unpacked official Linux distribution with `bin/codex`, both companion binaries, `codex-resources/bwrap`, `codex-path/rg` and `codex-package.json`. Keep all login files out of that distribution. The Compose template defaults to `CODEX_BIN=/opt/family-agents/codex/bin/codex`. Check the path in existing private Compose files when upgrading. The image build context is limited to `deploy/`.

Compose also reads `FAMILY_TIME_ZONE`, `FAMILY_PORT`, `PUBLIC_ORIGIN` and `CONTAINER_DATA_DIR` from the private environment. When moving existing data, preserve the absolute in-container data path with `CONTAINER_DATA_DIR` so native histories can locate their files. Stop the old service first and verify a complete backup. The bind mounts require existing directories.

On upgrade, apply the Compose security settings and startup check together, preserving private overrides. Install both profiles and rebuild the runtime image with the Dockerfile above. Native memory consolidation uses Git inside the container. For updates, build in a clean tree and stage into a new sibling directory. Run `docker compose stop` from `config/`, back up the full data directory, swap the staged and installed release directories, then run `docker compose up -d --force-recreate --wait`. Check the health endpoint, process identities and private HTTPS access. Keep the previous release until verification succeeds. Use `docker compose restart` for a restart without configuration changes. Never run two services on the same data.

## License

Family Agents is licensed under the [GNU Affero General Public License v3.0](LICENSE). In the UI footer, **View on GitHub** opens the [project repository](https://github.com/minifish-org/family-agents) in a new tab. **Download Source (.tar.gz)** downloads the corresponding source for the deployed build from `/source.tar.gz`.

The archive uses a source file allowlist. In a Git checkout, only tracked files qualify. Stage new source files before building a release and verify the archive against the intended revision.
