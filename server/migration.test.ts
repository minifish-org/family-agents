import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Store } from "./store.js";

const pending = JSON.stringify({ body: "Check the budget", thread_root_id: "$root" });
const reply = JSON.stringify({ text: "Budget ready", thread_root_id: "$root", reply_to_event_id: "$request" });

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
      agent_matrix_id TEXT,owner_matrix_id TEXT,kind TEXT,text TEXT,time_zone TEXT,time TEXT,next_run INTEGER,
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

test("migration preserves prior credentials, private files, routes, ordering, progress and transaction IDs across reopen", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "family-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  previous(dir).close();
  const files = ["matrix/a/session.json", "matrix/a/identity-secrets.json", "codex/agents/a/thread.json",
    "codex/agents/a/threads/topic/thread.json", "codex/home/history.jsonl", "codex/auth-connections/state.json",
    "codex/siwc/credentials.json", "pi/auth.json", "agents/a/sessions/old.jsonl"];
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
      assert.ok(!("checks" in goal) && !("unchanged" in goal));
      assert.deepEqual({ ...store.db.prepare("SELECT checks,unchanged FROM schedules WHERE id='goal'").get() }, { checks: 29, unchanged: 2 });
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
        assert.deepEqual([next.state, store.schedules.nextWake("a"), next.progress], ["pending", now + 1, goal.progress]);
        assert.deepEqual({ ...store.db.prepare("SELECT checks,unchanged FROM schedules WHERE id='goal'").get() }, { checks: 29, unchanged: 2 });
        now++;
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
    assert.equal(store.db.prepare("PRAGMA user_version").get()!.user_version, 6);
    const preserved = mailbox.filter((row) => row.seq !== 81);
    Object.assign(preserved[0], { target: "a", body: "{}" });
    assert.deepEqual(store.db.prepare("SELECT * FROM actor_messages ORDER BY seq").all(), preserved);
    assert.equal(store.password("a"), "fixture-password");
    const scope = store.scope("a", "!dm");
    assert.equal(store.gmailBinding(scope), undefined);
    const [wake] = store.schedules.due();
    const [goal] = store.schedules.pending(wake);
    assert.equal(goal.tool_binding, null);
    assert.equal(goal.timing_hint, undefined);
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
  const store = new Store(dir, () => 5000);
  try {
    const scope = store.scope("a", "!dm");
    assert.equal(store.db.prepare("PRAGMA user_version").get()!.user_version, 6);
    assert.deepEqual(store.outbox("a").map(({ id, payload }) => [id, payload]), [["z", reply]]);
    assert.equal(store.db.prepare("SELECT state FROM schedule_runs WHERE id='interrupted'").get()!.state, "done");
    assert.equal(store.schedules.get(scope, "reminder")!.version, 1);
    const [wake] = store.schedules.due();
    assert.equal(wake.seq, 18);
    const [claim] = store.schedules.claim(wake, store.schedules.pending(wake));
    assert.equal(claim.schedule.timing_hint, "Daily at 19:00 in Asia/Singapore");
    assert.equal(claim.occurrence_at, 5000);
    store.schedules.complete([claim], () => assert.fail(), {
      tasks: [{ id: "goal", status: "done", progress: null, message: null, next_check: null }],
    });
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
        assert.equal(store.db.prepare("PRAGMA user_version").get()!.user_version, 6);
        const [wake] = store.schedules.due();
        const task = store.schedules.get(store.scope("a", "!dm"), "goal")!;
        assert.deepEqual([task.id, task.version, wake.seq, task.next_run], ["goal", 4, 42, 5000]);
        assert.equal(task.source, "owner");
        assert.equal(task.text, "Watch for a refund");
        assert.equal(task.tool_binding, "private-grant");
        assert.equal(task.tool_used, 1);
        assert.equal(task.timing_hint, "Every 7 minutes");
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
      assert.equal(store.db.prepare("PRAGMA user_version").get()!.user_version, 6);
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
      time,50000,state,active_run,last_error,'$later',call_id,request_hash,created,updated,version,source,
      completion_criteria,NULL,checks,unchanged FROM schedules WHERE id='goal';
    PRAGMA user_version=5`);
  db.close();
  let now = 8999;
  const store = new Store(dir, () => now);
  try {
    assert.equal(store.db.prepare("PRAGMA user_version").get()!.user_version, 6);
    assert.deepEqual(store.schedules.due(), []);
    assert.equal(store.schedules.nextWake("a"), 9000);
    now++;
    const [wake] = store.schedules.due();
    assert.equal(wake.seq, 25);
    const claims = store.schedules.claim(wake, store.schedules.pending(wake));
    assert.deepEqual(claims.map(({ schedule: s }) => [s.id, s.next_run, s.progress, s.version]),
      [["goal", 9000, "Merchant approved", 4], ["reminder", 9000, "Second checkpoint", 1]]);
    assert.equal(store.schedules.nextWake("a"), 50000);
    assert.ok(store.schedules.complete(claims, () => assert.fail(), { tasks: claims.map(({ schedule }, i) => ({
      id: schedule.id, status: "continue", next_check: i ? 20 : 10, progress: null, message: null,
    })) }));
  } finally { store.close(); }
  now = 19_000;
  const reopened = new Store(dir, () => now);
  try {
    const scope = reopened.scope("a", "!dm");
    assert.deepEqual(["goal", "reminder", "tomorrow"].map((id) => reopened.schedules.get(scope, id)!.next_run),
      [19_000, 29_000, 50_000]);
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

test("a failed migration rolls back all DDL, recovery and mail and can safely be retried", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "family-upgrade-failure-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = previous(dir);
  db.exec("CREATE TRIGGER fault BEFORE UPDATE ON schedules BEGIN SELECT RAISE(ABORT, 'migration fault'); END;");
  db.close();
  assert.throws(() => new Store(dir), /migration fault/);
  const original = new DatabaseSync(join(dir, "application.sqlite"));
  assert.equal(original.prepare("SELECT 1 FROM sqlite_schema WHERE name='actor_messages'").get(), undefined);
  assert.equal(original.prepare("SELECT state FROM inbox WHERE event_id='$running'").get()!.state, "running");
  assert.equal(original.prepare("SELECT state FROM schedule_runs WHERE id='interrupted'").get()!.state, "running");
  assert.equal(original.prepare("PRAGMA user_version").get()!.user_version, 0);
  original.exec("DROP TRIGGER fault");
  original.close();
  const repaired = new Store(dir);
  try { assert.equal(repaired.pending("a").length, 2); } finally { repaired.close(); }
});

test("a newer schema is rejected before changing any pending or running state", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "family-newer-schema-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = previous(dir);
  db.exec("PRAGMA user_version=7");
  db.close();
  assert.throws(() => new Store(dir), /requires a newer version/);
  const saved = new DatabaseSync(join(dir, "application.sqlite"), { readOnly: true });
  try {
    assert.equal(saved.prepare("PRAGMA user_version").get()!.user_version, 7);
    assert.equal(saved.prepare("SELECT state FROM inbox WHERE event_id='$running'").get()!.state, "running");
    assert.equal(saved.prepare("SELECT status FROM agents WHERE id='a'").get()!.status, "Running");
    assert.equal(saved.prepare("SELECT 1 FROM sqlite_schema WHERE name='actor_messages'").get(), undefined);
  } finally { saved.close(); }
});
