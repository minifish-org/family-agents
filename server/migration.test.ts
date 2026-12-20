import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Store } from "./store.js";
import { ChatGptAuth } from "./chatgpt-auth.js";
import { CodexAuthState } from "./codex-auth-state.js";
import { copySharedThread } from "./codex-history.js";
import { prepareCodexMigration } from "./codex-migration.js";
import { taskPrompt } from "./task-execution.js";
import { scheduleReceipt } from "./schedules.js";

const pending = JSON.stringify({ body: "Check the budget", thread_root_id: "$root" });
const reply = JSON.stringify({ text: "Budget ready", thread_root_id: "$root", reply_to_event_id: "$request" });

function assertTaskSchema(db: DatabaseSync) {
  assert.equal(db.prepare("PRAGMA user_version").get()!.user_version, 11);
  assert.deepEqual(db.prepare("PRAGMA table_info(schedule_runs)").all().map(({ name }) => name), [
    "id", "schedule_id", "occurrence_at", "txn_id", "state", "error", "created", "updated", "task_version", "decision", "observation", "review_of",
  ]);
  const names = db.prepare("PRAGMA table_info(schedules)").all().map(({ name }) => name);
  assert.deepEqual(names.sort(), [
    "id", "agent_id", "room_id", "homeserver", "agent_matrix_id", "owner_matrix_id", "text", "time_zone",
    "next_run", "state", "active_run", "last_error", "source_event_id", "call_id", "request_hash",
    "created", "updated", "version", "source", "completion_criteria", "progress", "progress_private", "tool_binding", "tool_used",
    "verification_run_id", "verification_message",
  ].sort());
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='schedules_due'").get(), undefined);
}

test("fresh installations create only current task fields", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "family-task-schema-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  try { assertTaskSchema(store.db); } finally { store.close(); }
});

// The previous installation had no actor tables. Do not build this fixture with the current Store.
function previous(dir: string) {
  const key = randomBytes(32), iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("a"));
  const secret = Buffer.concat([iv, cipher.update("fixture-password"), cipher.final(), cipher.getAuthTag()]);
  writeFileSync(join(dir, "credentials.key"), key, { mode: 0o600 });
  const db = new DatabaseSync(join(dir, "application.sqlite"));
  db.exec(`CREATE TABLE settings(id INTEGER PRIMARY KEY,version INTEGER,homeserver TEXT,provider TEXT,model TEXT,thinking_level TEXT);
    INSERT INTO settings VALUES(1,9,'https://matrix.example.org','codex','saved-model','high');
    CREATE TABLE people(id TEXT PRIMARY KEY,matrix_id TEXT,display_name TEXT);
    INSERT INTO people VALUES('p','@owner:example.org','Owner');
    CREATE TABLE agents(id TEXT PRIMARY KEY,person_id TEXT REFERENCES people(id),matrix_id TEXT,display_name TEXT,
      avatar TEXT,instructions TEXT,status TEXT,error TEXT,version INTEGER,desired INTEGER);
    INSERT INTO agents VALUES('a','p','@bot:example.org','Bot',NULL,'Keep it brief','Running',NULL,7,1);
    CREATE TABLE credentials(agent_id TEXT PRIMARY KEY REFERENCES agents(id),secret BLOB);
    CREATE TABLE inbox(agent_id TEXT REFERENCES agents(id),event_id TEXT,room_id TEXT,payload TEXT,state TEXT,created INTEGER,
      PRIMARY KEY(agent_id,event_id));
    CREATE TABLE outbox(id TEXT PRIMARY KEY,agent_id TEXT REFERENCES agents(id),room_id TEXT,payload TEXT,sent INTEGER,created INTEGER);
    CREATE TABLE schedules(id TEXT PRIMARY KEY,agent_id TEXT REFERENCES agents(id),room_id TEXT,homeserver TEXT,
      agent_matrix_id TEXT,owner_matrix_id TEXT,kind TEXT NOT NULL CHECK(kind IN ('reminder','briefing')),text TEXT,time_zone TEXT,time TEXT,next_run INTEGER,
      state TEXT,active_run TEXT,last_error TEXT,source_event_id TEXT,call_id TEXT,request_hash TEXT,created INTEGER,updated INTEGER,
      version INTEGER,source TEXT,completion_criteria TEXT,progress TEXT,checks INTEGER,unchanged INTEGER,
      UNIQUE(agent_id,source_event_id,call_id));
    CREATE TABLE schedule_runs(id TEXT PRIMARY KEY,schedule_id TEXT REFERENCES schedules(id),occurrence_at INTEGER,
      txn_id TEXT UNIQUE,state TEXT,error TEXT,created INTEGER,updated INTEGER,UNIQUE(schedule_id,occurrence_at));
    INSERT INTO schedules VALUES('goal','a','!dm','https://matrix.example.org','@bot:example.org','@owner:example.org',
      'briefing','Check my refund','Asia/Singapore',NULL,5000,'pending',NULL,NULL,'$request','call','hash',1,2,
      4,'owner','I confirm receipt','Merchant approved',29,2);
    INSERT INTO schedule_runs VALUES('run','goal',2000,'previous-txn','done',NULL,1,2);
    INSERT INTO schedules VALUES('reminder','a','!dm','https://matrix.example.org','@bot:example.org','@owner:example.org',
      'reminder','School bag','Asia/Singapore',NULL,3000,'running','interrupted',NULL,'$request','call2','hash2',1,2,
      1,NULL,NULL,NULL,0,0);
    INSERT INTO schedule_runs VALUES('interrupted','reminder',3000,'reuse-me','running',NULL,1,2);`);
  db.prepare("INSERT INTO credentials VALUES('a',?)").run(secret);
  for (const [id, state] of [["$request", "done"], ["$running", "running"], ["$z", "queued"], ["$a", "queued"]])
    db.prepare("INSERT INTO inbox VALUES('a',?,'!dm',?,?,1)").run(id, pending, state);
  for (const [id, sent] of [["sent", 1], ["z", 0], ["a", 0]] as const)
    db.prepare("INSERT INTO outbox VALUES(?,'a','!dm',?,?,1)").run(id, reply, sent);
  return db;
}

function writeLegacy(dir: string, name: string, value: unknown) {
  const path = join(dir, "codex", name);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  return path;
}

test("migration preserves prior credentials, private files, routes, ordering, progress and transaction IDs across reopen", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "family-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  previous(dir).close();
  const files = ["matrix/a/session.json", "matrix/a/identity-secrets.json", "matrix/a/device-id.json",
    "matrix/a/sync-token.json", "matrix/a/pending-events.json", "matrix/a/sqlite/matrix-sdk-state.sqlite3",
    "codex/home/auth.json", "codex/home/history.jsonl", "codex/agents/a/workspace/draft.txt",
    "pi/auth.json", "agents/a/sessions/old.jsonl"];
  for (const file of files) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), "fixture-" + file);
  }
  let now = 2999;
  for (const pass of [1, 2]) {
    const store = new Store(dir, () => now);
    try {
      assert.equal(store.db.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
      assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
      assert.equal(store.password("a"), "fixture-password");
      assert.equal(store.agent("a").version, 7);
      assert.equal(store.agent("a").instructions, "Keep it brief");
      assert.equal(store.settings().model, "saved-model");
      assert.equal(store.settings().version, 9);
      assert.equal(store.db.prepare("SELECT state FROM inbox WHERE event_id='$running'").get()!.state, "interrupted");
      assert.deepEqual(store.pending("a").map((item) => item.event_id), ["$z", "$a"]);
      assert.deepEqual(store.outbox("a").map((item) => item.id), ["z", "a"]);
      assert.equal(store.pending("a")[0].payload, pending);
      assert.equal(store.outbox("a")[0].payload, reply);
      const scope = store.scope("a", "!dm");
      assert.deepEqual(store.outbox("a")[0].mail.message, scope);
      const goal = store.schedules.get(scope, "goal")!;
      assert.deepEqual([goal.next_run, goal.version, goal.progress, goal.completion_criteria], [5000, 4, "Merchant approved", "I confirm receipt"]);
      assertTaskSchema(store.db);
      assert.equal(store.db.prepare("SELECT txn_id FROM schedule_runs WHERE id='run'").get()!.txn_id, "previous-txn");
      assert.equal(store.schedules.due().length, 0);
      assert.equal(store.db.prepare("SELECT count(*) n FROM actor_messages").get()!.n, 5);
      assert.equal(store.schedules.get(scope, "reminder")!.state, "needs_attention");
      assert.equal(store.db.prepare("SELECT txn_id FROM schedule_runs WHERE id='interrupted'").get()!.txn_id, "reuse-me");
      if (pass === 2) {
        now++;
        assert.deepEqual(store.schedules.due(), []);
        now = 5000;
        const [wake] = store.schedules.due();
        const [claim] = store.schedules.claim(wake, store.schedules.pending(wake));
        assert.equal(claim.source_event_id, "$request");
        // This continuation would previously have hit both automatic pause limits.
        assert.ok(store.schedules.complete([claim], () => assert.fail(), {
          tasks: [{ id: goal.id, status: "continue", progress: null, message: null, next_check: 0 }],
        }));
        const next = store.schedules.get(scope, "goal")!;
        assert.deepEqual([next.state, store.schedules.nextWake("a"), next.progress], ["pending", 4_200_000, goal.progress]);
        now = next.next_run;
        assert.deepEqual(store.schedules.due().map((wake) => wake.target), ["a"]);
      }
    } finally { store.close(); }
  }
  for (const file of files) assert.equal(readFileSync(join(dir, file), "utf8"), "fixture-" + file);
});

test("upgrading a version 1 mailbox removes only fixed reminder wakes and preserves sequence numbers", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "family-actor-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = previous(dir);
  db.exec(`CREATE TABLE actor_messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,actor TEXT NOT NULL,target TEXT NOT NULL,
    key TEXT NOT NULL,at INTEGER NOT NULL,body TEXT NOT NULL,UNIQUE(actor,target,key));
    INSERT INTO actor_messages VALUES(42,'task','goal','wake',5000,'{"version":4}');
    UPDATE schedules SET state='pending',active_run=NULL WHERE id='reminder';
    UPDATE schedule_runs SET state='pending' WHERE id='interrupted';
    INSERT INTO actor_messages VALUES(81,'task','reminder','wake',3000,'{"version":1}');
    PRAGMA user_version=1`);
  const route = JSON.stringify({ agent_id: "a", room_id: "!dm", homeserver: "https://matrix.example.org",
    owner_matrix_id: "@owner:example.org", agent_matrix_id: "@bot:example.org" });
  for (const [actor, keys] of [["agent", ["$z", "$a"]], ["matrix", ["z", "a"]]] as const)
    for (const key of keys) db.prepare("INSERT INTO actor_messages(actor,target,key,at,body) VALUES(?,'a',?,0,?)").run(actor, key, route);
  const mailbox = db.prepare("SELECT * FROM actor_messages ORDER BY seq").all();
  db.close();
  const store = new Store(dir, () => 5000);
  try {
    assertTaskSchema(store.db);
    const preserved = mailbox.filter((row) => row.seq !== 81);
    Object.assign(preserved[0], { target: "a", body: "{}" });
    assert.deepEqual(store.db.prepare("SELECT * FROM actor_messages ORDER BY seq").all(), preserved);
    assert.equal(store.password("a"), "fixture-password");
    const scope = store.scope("a", "!dm");
    assert.equal(store.gmailBinding(scope), undefined);
    const [wake] = store.schedules.due();
    const [goal] = store.schedules.pending(wake);
    assert.equal(goal.tool_binding, null);
    assert.equal(goal.progress, "Merchant approved");
    assert.equal(wake.seq, 42);
    assert.equal(goal.id, "goal");
    assert.equal(store.schedules.get(scope, "reminder")!.text, "School bag");
    assert.match(store.schedules.get(scope, "reminder")!.last_error!, /retired/);
    assert.throws(() => store.schedules.update(scope, "reminder", 1, { delay_seconds: 0 }), /cancelled/);
    assert.equal(store.schedules.cancel(scope, "reminder", 1)?.state, "cancelled");
    assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally { store.close(); }
});

test("upgrading version 2 keeps committed output and turns old recurrence into context for the next decision", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "family-wake-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = previous(dir);
  db.exec(`ALTER TABLE schedules ADD COLUMN gmail TEXT;
    ALTER TABLE schedules ADD COLUMN interval_minutes INTEGER;
    CREATE TABLE actor_messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,actor TEXT NOT NULL,target TEXT NOT NULL,
      key TEXT NOT NULL,at INTEGER NOT NULL,body TEXT NOT NULL,UNIQUE(actor,target,key));
    UPDATE schedules SET source='web',time='19:00',completion_criteria=NULL WHERE id='goal';
    UPDATE schedules SET state='pending',time='15:00',active_run=NULL WHERE id='reminder';
    UPDATE schedule_runs SET state='done',occurrence_at=1000 WHERE id='interrupted';
    INSERT INTO actor_messages VALUES(18,'task','goal','wake',5000,'{"version":4}');
    INSERT INTO actor_messages VALUES(21,'task','reminder','wake',3000,'{"version":1}');
    INSERT INTO actor_messages VALUES(29,'matrix','a','z',0,'{"agent_id":"a","room_id":"!dm"}');
    PRAGMA user_version=2`);
  db.close();
  let now = 5000;
  const store = new Store(dir, () => now);
  try {
    const scope = store.scope("a", "!dm");
    assertTaskSchema(store.db);
    assert.deepEqual(store.outbox("a").map(({ id, payload }) => [id, payload]), [["z", reply]]);
    assert.equal(store.db.prepare("SELECT state FROM schedule_runs WHERE id='interrupted'").get()!.state, "done");
    assert.equal(store.schedules.get(scope, "reminder")!.version, 1);
    const [wake] = store.schedules.due();
    assert.equal(wake.seq, 18);
    const [claim] = store.schedules.claim(wake, store.schedules.pending(wake));
    assert.equal(claim.schedule.text, "Check my refund\nDaily at 19:00 in Asia/Singapore.");
    assert.equal(claim.occurrence_at, 5000);
    const silent = { tasks: [{ id: "goal", status: "done" as const, progress: null, message: null, next_check: null }] };
    store.schedules.complete([claim], () => assert.fail(), silent);
    assert.equal(store.schedules.get(scope, "goal")!.state, "pending");
    now++;
    const [next] = store.schedules.due();
    const [review] = store.schedules.claim(next, store.schedules.pending(next));
    assert.equal(review.schedule.verification_run_id, claim.run_id);
    assert.equal(review.schedule.completion_criteria, null);
    store.schedules.complete([review], () => assert.fail(), silent);
    assert.equal(store.schedules.get(scope, "goal")!.state, "done");
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM actor_messages WHERE actor='task'").get()!.n, 0);
  } finally { store.close(); }
});

for (const version of [2, 3]) {
  test(`version ${version} Gmail work becomes an ordinary private wake without replaying or moving it`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "family-mail-upgrade-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const db = previous(dir);
    db.exec(`ALTER TABLE schedules ADD COLUMN gmail TEXT;
      ALTER TABLE schedules ADD COLUMN interval_minutes INTEGER;
      CREATE TABLE actor_messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,actor TEXT NOT NULL,target TEXT NOT NULL,
        key TEXT NOT NULL,at INTEGER NOT NULL,body TEXT NOT NULL,UNIQUE(actor,target,key));
      UPDATE schedules SET source=NULL,text='Watch for a refund',completion_criteria=NULL,
        interval_minutes=7,progress=NULL WHERE id='goal';
      UPDATE schedules SET state='needs_attention',active_run=NULL WHERE id='reminder';
      INSERT INTO actor_messages VALUES(42,'task','goal','wake',5000,'{"version":4}');
      PRAGMA user_version=${version}`);
    db.prepare("UPDATE schedules SET gmail=? WHERE id='goal'").run(JSON.stringify({
      binding: "private-grant", query: "from:shop", emptyDelaySeconds: 60,
      checkpoint: { checkedAt: 3000, seen: { "private-id": 2700 } },
    }));
    db.close();
    for (let attempt = 0; attempt < 2; attempt++) {
      const store = new Store(dir, () => 5000);
      try {
        assertTaskSchema(store.db);
        const [wake] = store.schedules.due();
        const task = store.schedules.get(store.scope("a", "!dm"), "goal")!;
        assert.deepEqual([task.id, task.version, wake.seq, task.next_run], ["goal", 4, 42, 5000]);
        assert.equal(task.source, "owner");
        assert.equal(task.text, "Watch for a refund\nEvery 7 minutes.");
        assert.equal(task.tool_binding, "private-grant");
        assert.equal(task.tool_used, 1);
        assert.equal(task.progress, 'Previous Gmail filter: "from:shop". Last checked at 1970-01-01T00:00:03.000Z.');
        assert.equal(Object.hasOwn(task, "gmail"), false);
        assert.equal(store.db.prepare("SELECT txn_id FROM schedule_runs WHERE id='run'").get()!.txn_id, "previous-txn");
        if (attempt) {
          const [claim] = store.schedules.claim(wake, store.schedules.pending(wake));
          assert.equal(claim.source_event_id, "$request");
          assert.equal(store.schedules.useTool([claim], "private-grant"), false, "the saved grant cannot replace current authorization");
          assert.equal(store.schedules.due().length, 0);
        }
      } finally { store.close(); }
    }
  });
}

test("version 4 folds staggered alarms per Agent and keeps original requests and history across reopen", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "family-agent-wake-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = previous(dir);
  db.exec(`CREATE TABLE actor_messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,actor TEXT NOT NULL,target TEXT NOT NULL,
    key TEXT NOT NULL,at INTEGER NOT NULL,body TEXT NOT NULL,UNIQUE(actor,target,key));
    INSERT INTO agents VALUES('b','p','@other:example.org','Other',NULL,'','Running',NULL,1,1);
    UPDATE schedules SET kind='briefing',source='owner',state='pending',active_run=NULL,next_run=4000,
      text='Another goal',progress='Second checkpoint' WHERE id='reminder';
    UPDATE schedule_runs SET state='done' WHERE id='interrupted';
    INSERT INTO schedules SELECT 'third','b',room_id,homeserver,'@other:example.org',owner_matrix_id,kind,text,time_zone,
      time,6000,state,active_run,last_error,source_event_id,call_id,request_hash,created,updated,version,source,
      completion_criteria,progress,checks,unchanged FROM schedules WHERE id='goal';
    INSERT INTO actor_messages VALUES(10,'task','goal','wake',5000,'{"version":4}');
    INSERT INTO actor_messages VALUES(11,'matrix','a','z',0,'{"agent_id":"a","room_id":"!dm"}');
    INSERT INTO actor_messages VALUES(12,'task','reminder','wake',4000,'{"version":1}');
    INSERT INTO actor_messages VALUES(13,'task','third','wake',6000,'{"version":4}');
    PRAGMA user_version=4`);
  db.close();
  for (const pass of [1, 2]) {
    const store = new Store(dir, () => 4000);
    try {
      assertTaskSchema(store.db);
      assert.deepEqual(store.db.prepare("SELECT seq,actor,target,at FROM actor_messages ORDER BY seq").all().map(Object.values),
        [[11, "matrix", "a", 0], [12, "task", "a", 4000], [13, "task", "b", 6000]]);
      assert.equal(store.db.prepare("SELECT txn_id FROM schedule_runs WHERE id='run'").get()!.txn_id, "previous-txn");
      assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
      if (pass === 2) {
        const [wake] = store.schedules.due();
        const claims = store.schedules.claim(wake, store.schedules.pending(wake));
        assert.deepEqual(claims.map(({ schedule: s }) => [s.id, s.next_run, s.progress, s.version]),
          [["reminder", 4000, "Second checkpoint", 1]]);
        assert.equal(claims[0].occurrence_at, 4000);
        assert.equal(store.schedules.nextWake("a"), 5000);
        assert.equal(store.schedules.nextWake("b"), 6000);
      }
    } finally { store.close(); }
  }
});

test("version 5 keeps aligned checks on the saved alarm and leaves a later request until its own time", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "family-task-checks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = previous(dir);
  db.exec(`CREATE TABLE actor_messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,actor TEXT NOT NULL,target TEXT NOT NULL,
    key TEXT NOT NULL,at INTEGER NOT NULL,body TEXT NOT NULL,UNIQUE(actor,target,key));
    INSERT INTO actor_messages VALUES(25,'task','a','wake',9000,'{}');
    UPDATE schedules SET kind='briefing',source='owner',state='pending',active_run=NULL,next_run=4000,
      text='Another goal',progress='Second checkpoint' WHERE id='reminder';
    UPDATE schedule_runs SET state='done',occurrence_at=8000;
    INSERT INTO schedules SELECT 'tomorrow',agent_id,room_id,homeserver,agent_matrix_id,owner_matrix_id,kind,'Later',time_zone,
      time,50000000,state,active_run,last_error,'$later',call_id,request_hash,created,updated,version,source,
      completion_criteria,NULL,checks,unchanged FROM schedules WHERE id='goal';
    PRAGMA user_version=5`);
  db.close();
  let now = 8999;
  const store = new Store(dir, () => now);
  try {
    assertTaskSchema(store.db);
    assert.deepEqual(store.schedules.due(), []);
    assert.equal(store.schedules.nextWake("a"), 9000);
    now++;
    const [wake] = store.schedules.due();
    assert.equal(wake.seq, 25);
    const claims = store.schedules.claim(wake, store.schedules.pending(wake));
    assert.deepEqual(claims.map(({ schedule: s }) => [s.id, s.next_run, s.progress, s.version]),
      [["goal", 9000, "Merchant approved", 4], ["reminder", 9000, "Second checkpoint", 1]]);
    assert.equal(store.schedules.nextWake("a"), 50_000_000);
    assert.ok(store.schedules.complete(claims, () => assert.fail(), { tasks: claims.map(({ schedule }, i) => ({
      id: schedule.id, status: "continue", next_check: i ? 7200 : 10, progress: null, message: null,
    })) }));
  } finally { store.close(); }
  now = 4_200_000;
  const reopened = new Store(dir, () => now);
  try {
    const scope = reopened.scope("a", "!dm");
    assert.deepEqual(["goal", "reminder", "tomorrow"].map((id) => reopened.schedules.get(scope, id)!.next_run),
      [4_200_000, 7_800_000, 50_000_000]);
    const [wake] = reopened.schedules.due();
    assert.deepEqual(reopened.schedules.pending(wake).map((task) => task.id), ["goal"]);
    assert.equal(reopened.db.prepare("SELECT count(*) n FROM schedule_runs").get()!.n, 4);
    assert.equal(reopened.db.prepare("SELECT txn_id FROM schedule_runs WHERE id='run'").get()!.txn_id, "previous-txn");
    assert.deepEqual(reopened.db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally { reopened.close(); }
});

test("version 5 restores an unsubmitted reservation ahead of a future alarm without replaying an active turn", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "family-reserved-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = previous(dir);
  db.exec(`CREATE TABLE actor_messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,actor TEXT NOT NULL,target TEXT NOT NULL,
    key TEXT NOT NULL,at INTEGER NOT NULL,body TEXT NOT NULL,UNIQUE(actor,target,key));
    INSERT INTO actor_messages VALUES(26,'task','a','wake',20000,'{}');
    UPDATE schedules SET active_run='25' WHERE id='goal';
    UPDATE schedule_runs SET occurrence_at=8000 WHERE id='run';
    UPDATE schedules SET kind='briefing',source='web' WHERE id='reminder';
    INSERT INTO schedules SELECT 'later',agent_id,room_id,homeserver,agent_matrix_id,owner_matrix_id,kind,'Later',time_zone,
      time,6000,state,NULL,last_error,'$later',call_id,request_hash,created,updated,version,source,
      completion_criteria,NULL,checks,unchanged FROM schedules WHERE id='goal';
    PRAGMA user_version=5`);
  db.close();
  const store = new Store(dir, () => 10_000);
  try {
    const scope = store.scope("a", "!dm");
    assert.equal(store.schedules.get(scope, "reminder")?.state, "needs_attention");
    const [wake] = store.schedules.due();
    const [retry] = store.schedules.claim(wake, store.schedules.pending(wake));
    assert.equal(retry.schedule.id, "goal");
    assert.equal(retry.occurrence_at, 8001);
    assert.equal(store.schedules.nextWake("a"), 20_000);
  } finally { store.close(); }
});

test("version 6 removes obsolete task columns once without moving checks or reviving a stale grant", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "family-task-columns-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = previous(dir);
  db.exec(`ALTER TABLE schedules ADD COLUMN gmail TEXT;
    ALTER TABLE schedules ADD COLUMN interval_minutes INTEGER CHECK(interval_minutes BETWEEN 1 AND 1440);
    ALTER TABLE schedules ADD COLUMN tool_binding TEXT;
    ALTER TABLE schedules ADD COLUMN tool_used INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE schedules ADD COLUMN progress_private INTEGER NOT NULL DEFAULT 0;
    CREATE INDEX schedules_due ON schedules(state,next_run);
    CREATE TABLE actor_messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,actor TEXT NOT NULL,target TEXT NOT NULL,
      key TEXT NOT NULL,at INTEGER NOT NULL,body TEXT NOT NULL,UNIQUE(actor,target,key));
    INSERT INTO actor_messages VALUES(26,'task','a','wake',5000,'{}');
    UPDATE schedules SET interval_minutes=10,gmail='{"binding":"stale-grant","query":"old-filter"}' WHERE id='goal';
    UPDATE schedules SET kind='briefing',source='owner',state='pending',active_run=NULL,next_run=5000,
      text='Review my receipts' WHERE id='reminder';
    UPDATE schedules SET tool_binding='current-grant',tool_used=1,progress_private=1;
    UPDATE schedule_runs SET state='done';
    PRAGMA user_version=6`);
  const history = db.prepare("SELECT *,NULL AS task_version,NULL AS decision,NULL AS observation,NULL AS review_of FROM schedule_runs ORDER BY id").all();
  db.close();
  for (const pass of [1, 2]) {
    const store = new Store(dir, () => 5000);
    try {
      assertTaskSchema(store.db);
      assert.deepEqual(store.db.prepare("SELECT * FROM schedule_runs ORDER BY id").all(), history);
      assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
      const [wake] = store.schedules.due();
      assert.deepEqual([wake.seq, wake.at], [26, 5000]);
      const tasks = store.schedules.pending(wake);
      assert.deepEqual(tasks.map((task) => task.text), ["Check my refund\nEvery 10 minutes.", "Review my receipts"]);
      const [task] = tasks;
      assert.deepEqual([task.source, task.tool_binding, task.tool_used, task.progress_private], ["owner", "current-grant", 1, 1]);
      assert.deepEqual([task.version, task.progress, task.source_event_id], [4, "Merchant approved", "$request"]);
      const receipt = scheduleReceipt(task, wake.at);
      assert.doesNotMatch(JSON.stringify(receipt), /timing_hint|Merchant approved|old-filter|grant/);
      if (pass === 2) {
        const claims = store.schedules.claim(wake, tasks);
        assert.equal(claims.length, 2);
        const prompt = taskPrompt(claims, 5000);
        assert.match(prompt, /Every 10 minutes/);
        assert.doesNotMatch(prompt, /timing_hint|old-filter|grant|interval_minutes/);
      }
    } finally { store.close(); }
  }
});

test("a failed column removal rolls back timing, earlier drops and schema version together", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "family-task-rollback-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = previous(dir);
  db.exec(`ALTER TABLE schedules ADD COLUMN interval_minutes INTEGER;
    UPDATE schedules SET interval_minutes=10 WHERE id='goal';
    UPDATE schedules SET state='needs_attention',active_run=NULL,source='web',time='09:00' WHERE id='reminder';
    CREATE INDEX schedules_due ON schedules(state,next_run);
    CREATE INDEX prevent_drop ON schedules(interval_minutes);
    PRAGMA user_version=6`);
  const original = "x".repeat(2048);
  db.prepare("UPDATE schedules SET text=? WHERE id='goal'").run(original);
  db.close();
  assert.throws(() => new Store(dir), /prevent_drop/);
  const saved = new DatabaseSync(join(dir, "application.sqlite"));
  try {
    assert.equal(saved.prepare("PRAGMA user_version").get()!.user_version, 6);
    assert.deepEqual(Object.values(saved.prepare("SELECT kind,text,time,checks,unchanged,interval_minutes FROM schedules WHERE id='goal'").get()!),
      ["briefing", original, null, 29, 2, 10]);
    assert.ok(saved.prepare("SELECT 1 FROM sqlite_schema WHERE name='schedules_due'").get());
    saved.exec("DROP INDEX prevent_drop");
  } finally { saved.close(); }
  const store = new Store(dir, () => 4000);
  try {
    assertTaskSchema(store.db);
    const scope = store.scope("a", "!dm");
    const reminder = store.schedules.get(scope, "reminder")!;
    assert.deepEqual([reminder.source, reminder.text], [null, "School bag"]);
    assert.throws(() => store.schedules.update(scope, reminder.id, reminder.version, {}), /only be cancelled/);
    const task = store.schedules.update(scope, "goal", 4, { delay_seconds: 30 });
    assert.equal(task.text, original + "\nEvery 10 minutes.");
    assert.equal(task.next_run, 4_200_000);
    assert.throws(() => store.schedules.update(scope, "goal", 5, { text: original + "x" }), /maximum/);
  } finally { store.close(); }
});

test("a failed migration rolls back all DDL, recovery and mail and can safely be retried", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "family-upgrade-failure-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = previous(dir);
  const originalFile = writeLegacy(dir, "auth-connections/apiKey.json", { OPENAI_API_KEY: "test-rollback-key" });
  db.exec("CREATE TRIGGER fault BEFORE UPDATE ON schedules BEGIN SELECT RAISE(ABORT, 'migration fault'); END;");
  db.close();
  assert.throws(() => new Store(dir), /migration fault/);
  const original = new DatabaseSync(join(dir, "application.sqlite"));
  assert.equal(original.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('actor_messages','codex_threads','codex_connections','codex_import_files')").get(), undefined);
  assert.equal(JSON.parse(readFileSync(originalFile, "utf8")).OPENAI_API_KEY, "test-rollback-key");
  assert.equal(original.prepare("SELECT state FROM inbox WHERE event_id='$running'").get()!.state, "running");
  assert.equal(original.prepare("SELECT state FROM schedule_runs WHERE id='interrupted'").get()!.state, "running");
  assert.equal(original.prepare("PRAGMA user_version").get()!.user_version, 0);
  original.exec("DROP TRIGGER fault");
  original.close();
  const repaired = new Store(dir);
  try {
    assert.equal(repaired.pending("a").length, 2);
    assert.equal(JSON.parse(repaired.codex.credential("apiKey")!.toString()).OPENAI_API_KEY, "test-rollback-key");
    assert.equal(existsSync(originalFile), false);
  } finally { repaired.close(); }
});

test("a newer schema is rejected before changing any pending or running state", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "family-newer-schema-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = previous(dir);
  db.exec("PRAGMA user_version=12");
  db.close();
  assert.throws(() => new Store(dir), /requires a newer version/);
  const saved = new DatabaseSync(join(dir, "application.sqlite"), { readOnly: true });
  try {
    assert.equal(saved.prepare("PRAGMA user_version").get()!.user_version, 12);
    assert.equal(saved.prepare("SELECT state FROM inbox WHERE event_id='$running'").get()!.state, "running");
    assert.equal(saved.prepare("SELECT status FROM agents WHERE id='a'").get()!.status, "Running");
    assert.equal(saved.prepare("SELECT 1 FROM sqlite_schema WHERE name='actor_messages'").get(), undefined);
  } finally { saved.close(); }
});

test("version 8 preserves earlier runs and pending work without guessing old decisions or reimporting native history", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "family-run-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  previous(dir).close();
  const prior = new Store(dir, () => 4000);
  const history = "SELECT id,schedule_id,occurrence_at,txn_id,state,error,created,updated FROM schedule_runs ORDER BY rowid";
  const mail = "SELECT * FROM actor_messages ORDER BY seq";
  const runs = prior.db.prepare(history).all(), queued = prior.db.prepare(mail).all();
  assert.ok(runs.length && queued.length);
  prior.codex.saveThread({ id: "a" }, "saved-conversation", true);
  prior.db.exec(`ALTER TABLE schedule_runs DROP COLUMN review_of;
    ALTER TABLE schedule_runs DROP COLUMN observation;
    ALTER TABLE schedule_runs DROP COLUMN decision;
    ALTER TABLE schedule_runs DROP COLUMN task_version;
    PRAGMA user_version=8`);
  prior.close();
  for (let pass = 0; pass < 2; pass++) {
    const current = new Store(dir, () => 4000);
    try {
      assertTaskSchema(current.db);
      assert.deepEqual(current.db.prepare(history).all(), runs);
      assert.ok(current.db.prepare("SELECT task_version,decision,observation FROM schedule_runs").all()
        .every((row) => Object.values(row).every((value) => value === null)));
      assert.deepEqual(current.db.prepare(mail).all(), queued);
      assert.equal(current.codex.thread({ id: "a" })?.threadId, "saved-conversation");
      assert.equal(current.agent("a").instructions, "Keep it brief");
      assert.equal(current.schedules.nextWake("a"), 5000);
      assert.deepEqual(current.db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally { current.close(); }
  }
});

test("version 10 keeps existing checks and deliveries without turning earlier decisions into review requests", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "family-review-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  previous(dir).close();
  const prior = new Store(dir, () => 4000);
  prior.db.exec(`ALTER TABLE schedules DROP COLUMN verification_message;
    ALTER TABLE schedules DROP COLUMN verification_run_id;
    ALTER TABLE schedule_runs DROP COLUMN review_of;
    UPDATE schedules SET completion_criteria=NULL WHERE id='goal';
    UPDATE schedule_runs SET state='done',task_version=4,decision='done' WHERE id='interrupted';
    PRAGMA user_version=10`);
  const jobs = "SELECT id,state,next_run,version,progress,completion_criteria FROM schedules ORDER BY id";
  const history = "SELECT id,schedule_id,state,task_version,decision,txn_id FROM schedule_runs ORDER BY id";
  const pending = "SELECT * FROM actor_messages ORDER BY seq";
  const tasks = prior.db.prepare(jobs).all(), runs = prior.db.prepare(history).all(), queue = prior.db.prepare(pending).all();
  assert.ok(runs.some((run) => run.decision === "done"));
  assert.ok(queue.some((item) => item.actor === "task"));
  prior.close();
  for (let pass = 0; pass < 2; pass++) {
    const current = new Store(dir, () => 4000);
    try {
      assertTaskSchema(current.db);
      assert.deepEqual(current.db.prepare(jobs).all(), tasks);
      assert.deepEqual(current.db.prepare(history).all(), runs);
      assert.deepEqual(current.db.prepare(pending).all(), queue);
      assert.equal(current.db.prepare("SELECT 1 FROM schedules WHERE verification_run_id IS NOT NULL OR verification_message IS NOT NULL").get(), undefined);
      assert.equal(current.db.prepare("SELECT 1 FROM schedule_runs WHERE review_of IS NOT NULL").get(), undefined);
      assert.deepEqual(current.db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally { current.close(); }
  }
});

test("version 9 marks only submitted conversations once and retires each transfer independently", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "family-thread-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  previous(dir).close();
  const prior = new Store(dir);
  const main = { id: "a" }, reply = { id: "a", conversationId: "f".repeat(64) };
  const empty = { id: "a", conversationId: "b".repeat(64) };
  prior.codex.saveThread(main, "main", true);
  prior.codex.saveThread(reply, "reply", true);
  prior.codex.saveThread(empty, "unused", false);
  prior.db.exec("PRAGMA user_version=9");
  prior.close();
  const current = new Store(dir);
  try {
    assertTaskSchema(current.db);
    assert.equal(current.codex.sharedThread(main), "main");
    assert.equal(current.codex.sharedThread(reply), "reply");
    assert.equal(current.codex.sharedThread(empty), undefined);
    assert.throws(() => current.codex.finishThreadImport(main, "reply"), /changed/);
    current.codex.finishThreadImport(main, "main");
    current.codex.saveThread(empty, "fresh", true);
  } finally { current.close(); }
  const reopened = new Store(dir);
  try {
    assert.equal(reopened.codex.sharedThread(main), undefined);
    assert.equal(reopened.codex.sharedThread(empty), undefined);
    assert.equal(reopened.codex.sharedThread(reply), "reply");
    assert.throws(() => reopened.codex.finishThreadImport(reply, "reply", "main"), /UNIQUE/);
    assert.equal(reopened.codex.sharedThread(reply), "reply");
    reopened.codex.finishThreadImport(reply, "reply", "provider-fork");
    assert.equal(reopened.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='codex_shared_threads'").get(), undefined);
    assert.equal(reopened.codex.thread(main)?.threadId, "main");
    assert.equal(reopened.codex.thread(reply)?.threadId, "provider-fork");
    assert.deepEqual(reopened.db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally { reopened.close(); }
});

test("a rollout transfer resumes after a crash without following links or replacing newer private history", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "family-rollout-upgrade-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source"), home = join(root, "agent");
  const id = "01912345-1111-7222-aaaa-111111111111";
  const filename = `sessions/2026/01/15/rollout-2026-01-15T01-02-03-${id}.jsonl`;
  const path = join(source, filename), target = join(home, filename);
  const copy = () => copySharedThread(source, home, { path, id });
  mkdirSync(dirname(path), { recursive: true });
  mkdirSync(home);
  const other = join(source, "auth.json");
  writeFileSync(other, "unrelated data");
  await assert.rejects(copySharedThread(source, home, { path: other, id }), /Cannot transfer/);
  for (const link of [symlinkSync, linkSync]) {
    link(other, path);
    await assert.rejects(copy(), /Cannot transfer/);
    unlinkSync(path);
  }
  writeFileSync(path, "original rollout");
  await assert.rejects(copySharedThread(source, home, { path, id: "another-id" }), /Cannot transfer/);
  symlinkSync(join(source, "sessions"), join(home, "sessions"));
  await assert.rejects(copy(), /Cannot transfer/);
  unlinkSync(join(home, "sessions"));
  await copy();
  await copy();
  assert.equal(readFileSync(target, "utf8"), "original rollout");
  assert.equal(statSync(target).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(target)).mode & 0o777, 0o700);
  assert.equal(existsSync(join(home, "auth.json")), false);
  writeFileSync(target, "newer private history");
  await assert.rejects(copy(), /Cannot transfer/);
  assert.equal(readFileSync(target, "utf8"), "newer private history");
  assert.equal(readFileSync(path, "utf8"), "original rollout");
});

test("version 7 imports only Host state, encrypts all three connections and resumes the same bindings", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "family-codex-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = previous(dir);
  db.exec("DROP TABLE schedule_runs; DROP TABLE schedules; PRAGMA user_version=7");
  db.close();
  const key = readFileSync(join(dir, "credentials.key"));
  const host = "urn:uuid:b92f40f2-b18d-444a-8c47-9cf6bfbca537";
  const account = { type: "chatgpt", email: "cached@example.org", planType: "plus" };
  const chatgpt = {
    version: 1, active: "current", preferred: "current", registrations: [
      { id: "current", clientId: "test_client", subject: "test_subject", email: "saved@example.org",
        tokens: { access: "test-access", refresh: "test-refresh", idToken: "test-identity",
          expires: Date.now() + 3600_000, scopes: ["chatgpt.tokens.use.direct", "resource.invoke"] } },
      { id: "other", clientId: "other_client", subject: "other_subject" },
    ],
  };
  const apiKey = JSON.stringify({ OPENAI_API_KEY: "fixture-api-secret" }, null, 2) + "\n";
  const native = JSON.stringify({ auth_mode: "chatgpt", tokens: { refresh_token: "test-native-token" }, extra: [1, 2] });
  const topic = "d".repeat(64), unused = "f".repeat(64);
  const files = [
    writeLegacy(dir, "siwc/host-id", host + "\n"),
    writeLegacy(dir, "siwc/credentials.json", chatgpt),
    writeLegacy(dir, "auth-connections/state.json", { version: 1, selected: "apiKey", accounts: { codex: account, apiKey: { type: "apiKey" } } }),
    writeLegacy(dir, "auth-connections/apiKey.json", apiKey),
    writeLegacy(dir, "auth-connections/codex.json", native),
    writeLegacy(dir, "agents/a/thread.json", { version: 1, threadId: "main" }),
    writeLegacy(dir, `agents/a/threads/${topic}/thread.json`, { version: 1, threadId: "budget", submitted: true, conversationId: topic }),
    writeLegacy(dir, `agents/a/threads/${unused}/thread.json`, { version: 1, threadId: "unused", submitted: false, conversationId: unused }),
  ];
  const home = writeLegacy(dir, "home/auth.json", apiKey);
  const unrelated = writeLegacy(dir, "auth-connections/notes.txt", "operator notes");
  const history = writeLegacy(dir, "home/sessions/turn.jsonl", "private history");
  for (const pass of [1, 2]) {
    const store = new Store(dir);
    const auth = new ChatGptAuth(store);
    try {
      assertTaskSchema(store.db);
      assert.deepEqual(readFileSync(join(dir, "credentials.key")), key);
      assert.equal(store.password("a"), "fixture-password");
      assert.equal(store.codex.hostId, host);
      assert.equal(store.codex.selected, "apiKey");
      assert.equal(await auth.accessToken(), "test-access");
      assert.deepEqual(auth.registrations().map(({ id, selected }) => [id, selected]), [["current", true], ["other", false]]);
      assert.deepEqual(store.codex.connection("codex").account, account);
      assert.deepEqual(store.codex.credential("apiKey"), Buffer.from(apiKey));
      assert.deepEqual(store.codex.credential("codex"), Buffer.from(native));
      assert.deepEqual(store.codex.thread({ id: "a" }), { threadId: "main", submitted: true });
      assert.deepEqual(store.codex.thread({ id: "a", conversationId: topic }), { threadId: "budget", submitted: true });
      assert.deepEqual(store.codex.thread({ id: "a", conversationId: unused }), { threadId: "unused", submitted: false });
      assert.equal(store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='codex_import_files'").get(), undefined);
      for (const path of files) assert.equal(existsSync(path), false);
      assert.equal(readFileSync(home, "utf8"), apiKey);
      assert.equal(readFileSync(history, "utf8"), "private history");
      assert.equal(readFileSync(unrelated, "utf8"), "operator notes");
      for (const name of ["application.sqlite", "application.sqlite-wal"]) {
        const raw = readFileSync(join(dir, name)).toString("latin1");
        for (const secret of ["test-access", "test-refresh", "test-identity", "test_client", "other_subject",
          "test-native-token", "fixture-api-secret", "saved@example.org", "cached@example.org", "private history"])
          assert.equal(raw.includes(secret), false);
      }
      if (pass === 2) {
        const state = new CodexAuthState(store, dirname(home));
        state.initialize(true);
        assert.equal(state.selected, "apiKey");
        state.restore("codex");
        assert.equal(readFileSync(home, "utf8"), native);
        state.restore("apiKey");
        assert.equal(readFileSync(home, "utf8"), apiKey);
      }
    } finally { await auth.close(); store.close(); }
  }
});

test("invalid credentials or unsafe thread files leave the old installation intact and reveal no secrets", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "family-invalid-codex-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  previous(dir).close();
  const state = writeLegacy(dir, "auth-connections/state.json", { version: 1, selected: "codex", accounts: {} });
  const apiKey = writeLegacy(dir, "auth-connections/apiKey.json", '{"secret":"private-diagnostic"');
  const check = (pattern: RegExp) => {
    assert.throws(() => new Store(dir), (error: Error) => pattern.test(error.message) && !error.message.includes("private-diagnostic"));
    assert.ok(existsSync(state) && existsSync(apiKey));
    const db = new DatabaseSync(join(dir, "application.sqlite"), { readOnly: true });
    assert.equal(db.prepare("PRAGMA user_version").get()!.user_version, 0);
    assert.equal(db.prepare("SELECT state FROM inbox WHERE event_id='$running'").get()!.state, "running");
    db.close();
  };
  check(/connections/);
  writeFileSync(apiKey, JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "private-diagnostic" } }));
  check(/connections/);
  writeFileSync(apiKey, JSON.stringify({ OPENAI_API_KEY: "private-diagnostic" }));
  const mapping = writeLegacy(dir, "agents/a/thread.json", { version: 1, threadId: "private-diagnostic", conversationId: "wrong" });
  check(/mapping/);
  unlinkSync(mapping);
  const foreign = writeLegacy(dir, "home/foreign.json", { version: 1, threadId: "private-diagnostic" });
  for (const link of [symlinkSync, linkSync]) {
    link(foreign, mapping);
    check(/mapping/);
    unlinkSync(mapping);
  }
  symlinkSync(dirname(foreign), join(dirname(mapping), "threads"));
  check(/mapping/);
  unlinkSync(join(dirname(mapping), "threads"));
  const repaired = new Store(dir);
  try {
    assert.equal(repaired.codex.thread({ id: "a" }), undefined);
    assert.ok(existsSync(foreign));
    assert.equal(existsSync(state), false);
  } finally { repaired.close(); }
});

test("a restart after the import commit resumes only cleanup and refuses to remove changed files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "family-retry-codex-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const old = JSON.stringify({ OPENAI_API_KEY: "original-api-secret" });
  const snapshot = writeLegacy(dir, "auth-connections/apiKey.json", old);
  const state = writeLegacy(dir, "auth-connections/state.json", { version: 1, selected: "apiKey" });
  const apply = prepareCodexMigration(store);
  store.transaction(() => {
    store.db.exec("DELETE FROM codex_auth");
    apply(store.codex);
  });
  store.close();
  unlinkSync(state);
  writeFileSync(snapshot, "replacement");
  assert.throws(() => new Store(dir), /import committed/);
  assert.equal(readFileSync(snapshot, "utf8"), "replacement");
  writeFileSync(snapshot, old);
  const resumed = new Store(dir);
  assert.equal(resumed.codex.selected, "apiKey");
  assert.equal(resumed.codex.credential("apiKey")!.toString(), old);
  assert.equal(existsSync(snapshot), false);
  resumed.codex.saveCredential("apiKey", undefined);
  resumed.close();
  writeFileSync(snapshot, old);
  const signedOut = new Store(dir);
  try {
    assert.equal(signedOut.codex.configured("apiKey"), false);
    assert.equal(readFileSync(snapshot, "utf8"), old);
  } finally { signedOut.close(); }
});

test("a missing or mismatched master key cannot strand existing secrets during an upgrade", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "family-key-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  previous(dir).close();
  const old = writeLegacy(dir, "auth-connections/apiKey.json", { OPENAI_API_KEY: "test-preserved-key" });
  const keyPath = join(dir, "credentials.key");
  const key = readFileSync(keyPath);
  unlinkSync(keyPath);
  assert.throws(() => new Store(dir), /credentials\.key/);
  assert.equal(existsSync(keyPath), false);
  writeFileSync(keyPath, randomBytes(32), { mode: 0o600 });
  assert.throws(() => new Store(dir), /credentials\.key/);
  assert.equal(existsSync(old), true);
  writeFileSync(keyPath, key);
  const store = new Store(dir);
  try {
    assert.equal(store.password("a"), "fixture-password");
    assert.equal(store.codex.configured("apiKey"), true);
    assert.equal(existsSync(old), false);
  } finally { store.close(); }
});
