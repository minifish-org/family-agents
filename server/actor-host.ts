import type { DatabaseSync } from "node:sqlite";
import { types } from "node:util";

type Kind<P> = Extract<keyof P, string>;
export type Delivery<P, K extends Kind<P>> = Readonly<{
  seq: number;
  actor: K;
  target: string;
  key: string;
  at: number;
  message: P[K];
}>;

/** A receive step is synchronous. A nested step can fail without committing part of its parent's work. */
export function transaction<T>(db: DatabaseSync, step: () => T): T {
  if (types.isAsyncFunction(step)) throw new Error("Actor transitions must be synchronous.");
  const nested = db.isTransaction;
  db.exec(nested ? "SAVEPOINT actor_step" : "BEGIN IMMEDIATE");
  try {
    const result = step();
    if (result && typeof (result as { then?: unknown }).then === "function")
      throw new Error("Actor transitions must be synchronous.");
    db.exec(nested ? "RELEASE actor_step" : "COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec(nested ? "ROLLBACK TO actor_step; RELEASE actor_step" : "ROLLBACK");
    throw error;
  }
}

/**
 * An address is (actor kind, logical ID). Actors keep their state in their own
 * tables on this connection. Only pending messages need a mailbox row.
 */
export class ActorHost<P> {
  private receiving = false;
  private readonly active = new Set<Promise<unknown>>();

  constructor(private db: DatabaseSync, readonly now: () => number = Date.now) {
    db.exec(`CREATE TABLE IF NOT EXISTS actor_messages(
      seq INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL, target TEXT NOT NULL,
      key TEXT NOT NULL, at INTEGER NOT NULL, body TEXT NOT NULL, UNIQUE(actor,target,key));
      CREATE INDEX IF NOT EXISTS actor_due ON actor_messages(actor,at,seq);
      CREATE INDEX IF NOT EXISTS actor_queue ON actor_messages(actor,target,at,seq);`);
  }

  send<K extends Kind<P>>(actor: K, target: string, key: string, message: P[K]) {
    return this.sendAt(actor, target, key, message, 0);
  }

  sendAt<K extends Kind<P>>(actor: K, target: string, key: string, message: P[K], at: number) {
    const body = JSON.stringify(message);
    const added = this.db.prepare(`INSERT INTO actor_messages(actor,target,key,at,body)
      VALUES(?,?,?,?,?) ON CONFLICT(actor,target,key) DO NOTHING`).run(actor, target, key, at, body);
    if (added.changes) return true;
    const old = this.db.prepare("SELECT at,body FROM actor_messages WHERE actor=? AND target=? AND key=?").get(actor, target, key)!;
    if (old.at !== at || old.body !== body) throw new Error("Conflicting actor message key.");
    return false;
  }

  /** Capture the end of immediate mail when a transient command is accepted. */
  lastSequence<K extends Kind<P>>(actor: K, target: string) {
    return Number(this.db.prepare("SELECT max(seq) AS seq FROM actor_messages WHERE actor=? AND target=? AND at=0")
      .get(actor, target)!.seq ?? 0);
  }

  ready<K extends Kind<P>>(actor: K, target?: string, limit = -1, through = Number.MAX_SAFE_INTEGER): Delivery<P, K>[] {
    const rows = target === undefined
      ? this.db.prepare("SELECT * FROM actor_messages WHERE actor=? AND at<=? AND seq<=? ORDER BY at,seq LIMIT ?")
        .all(actor, this.now(), through, limit)
      : this.db.prepare("SELECT * FROM actor_messages WHERE actor=? AND target=? AND at<=? AND seq<=? ORDER BY at,seq LIMIT ?")
        .all(actor, target, this.now(), through, limit);
    return rows.map(({ body, ...row }) => ({ ...row, message: JSON.parse(String(body)) }) as Delivery<P, K>);
  }

  /** Re-read by sequence. A stopped or rescheduled actor may already have reused the same key. */
  receive<K extends Kind<P>, T>(mail: Delivery<P, K>, step: (message: P[K]) => T): T | undefined {
    if (this.receiving) throw new Error("Send a message instead of reentering a receive step.");
    if (types.isAsyncFunction(step)) throw new Error("Actor transitions must be synchronous.");
    return transaction(this.db, () => {
      const row = this.db.prepare(`DELETE FROM actor_messages
        WHERE seq=? AND actor=? AND target=? AND key=? AND at<=? RETURNING body`)
        .get(mail.seq, mail.actor, mail.target, mail.key, this.now());
      if (!row) return;
      this.receiving = true;
      try { return step(JSON.parse(String(row.body))); }
      finally { this.receiving = false; }
    });
  }

  /** Keep external work alive until acknowledged. Follow any work it starts while draining. */
  track<T>(operation: Promise<T>): Promise<T> {
    this.active.add(operation);
    const done = () => { this.active.delete(operation); };
    void operation.then(done, done);
    return operation;
  }

  async drain() {
    while (this.active.size) await Promise.allSettled(this.active);
  }

  /** A busy logical ID keeps one instance, including while immediate signals overlap an ordinary command. */
  activations<M, A extends { receive(message: M): Promise<unknown> }>(create: (id: string) => A) {
    const live = new Map<string, { actor: A; pending: number }>();
    const dispatch = async (id: string, message: M) => {
      let entry = live.get(id);
      if (!entry) live.set(id, entry = { actor: create(id), pending: 0 });
      entry.pending++;
      try { return await entry.actor.receive(message); }
      finally { if (--entry.pending === 0) live.delete(id); }
    };
    return {
      get: (id: string) => live.get(id)?.actor,
      send: (id: string, message: M) => this.track(dispatch(id, message)),
      forEach: (visit: (actor: A) => void) => live.forEach(({ actor }) => visit(actor)),
    };
  }

  stop<K extends Kind<P>>(actor: K, target: string) {
    this.db.prepare("DELETE FROM actor_messages WHERE actor=? AND target=?").run(actor, target);
  }
}

type Request<M> = { message: M; done: PromiseWithResolvers<unknown> };

/** One transient command at a time. Only adjacent waiting commands can merge. */
export class SerialMailbox<M> {
  private readonly requests: Request<M>[] = [];
  constructor(
    private handle: (message: M) => Promise<unknown>,
    private merge?: (waiting: M, incoming: M) => M | undefined,
  ) {}

  get current(): Promise<unknown> | undefined { return this.requests[0]?.done.promise; }

  waiting(predicate: (message: M) => boolean) {
    return this.requests.find(({ message }, index) => index > 0 && predicate(message))?.message;
  }

  send(message: M) {
    const last = this.requests.at(-1);
    if (last && this.requests.length > 1) {
      const combined = this.merge?.(last.message, message);
      if (combined !== undefined) {
        last.message = combined;
        return last.done.promise;
      }
    }
    const done = Promise.withResolvers<unknown>();
    this.requests.push({ message, done });
    if (this.requests.length === 1) this.advance();
    return done.promise;
  }

  private advance() {
    const request = this.requests[0];
    if (!request) return;
    void effect(() => this.handle(request.message), (answer) => {
      this.requests.shift();
      if (answer.type === "completed") request.done.resolve(answer.result);
      else request.done.reject(answer.error);
      this.advance();
    });
  }
}

/** Finite external work. A result is a new input, never a continuation of a database transaction. */
export type Outcome<T> = { type: "completed"; result: T } | { type: "failed"; error: unknown };
export function effect<T, R>(run: () => Promise<T>, receive: (message: Outcome<T>) => R) {
  return Promise.resolve().then(run).then(
    (result) => receive({ type: "completed", result }),
    (error) => receive({ type: "failed", error }),
  );
}
