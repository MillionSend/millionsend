import { beforeEach, expect, it, vi } from "vitest";
import { CRON_JOBS, DEAD_LETTER_QUEUES, Queue } from "../src/index.js";

// In-memory stand-in for pg-boss's queue table. createQueue mirrors the real
// implementation's INSERT ... ON CONFLICT DO NOTHING: a pre-existing queue
// keeps its stored policy (and notify flag, and retention) no matter what the
// caller asks for.
const queues = new Map<string, { policy: string; notify: boolean; deleteAfterSeconds?: number }>();
const sent: {
  name: string;
  opts: Record<string, unknown>;
}[] = [];
type Handler = (jobs: { data: unknown; signal: AbortSignal }[]) => Promise<void>;
const workers: { name: string; opts: Record<string, unknown>; handler: Handler; boss: number }[] =
  [];
const inserted: { name: string; job: Record<string, unknown> }[] = [];
const updated: { name: string; opts: Record<string, unknown> }[] = [];
const scheduled: { name: string; cron: string; opts: Record<string, unknown> }[] = [];
// pg-boss's schedule table, and the names scheduleCrons reconciled away.
const scheduleTable = new Set<string>();
const unscheduled: string[] = [];
const bosses: { options: Record<string, unknown>; events: string[]; stopped: boolean }[] = [];
// Shutdown ordering as seen from the mock: "stop:<boss index>" plus whatever a test pushes.
const order: string[] = [];
// How many upcoming start() calls fail, as a process losing the migration race does.
let failStarts = 0;
let createQueueError: Error | undefined;

vi.mock("pg-boss", () => ({
  PgBoss: class {
    #index: number;
    constructor(options: Record<string, unknown>) {
      this.#index = bosses.push({ options, events: [], stopped: false }) - 1;
    }
    on(event: string): void {
      bosses[this.#index]?.events.push(event);
    }
    async start(): Promise<void> {
      if (failStarts > 0) {
        failStarts -= 1;
        throw new Error("canceling statement due to lock timeout");
      }
    }
    async stop(opts?: { graceful?: boolean }): Promise<void> {
      const boss = bosses[this.#index];
      if (boss) boss.stopped = true;
      order.push(`stop:${this.#index}${opts?.graceful ? ":graceful" : ""}`);
    }
    async createQueue(
      name: string,
      options?: { policy?: string; notify?: boolean; deleteAfterSeconds?: number },
    ): Promise<void> {
      if (createQueueError) throw createQueueError;
      if (!queues.has(name)) {
        queues.set(name, {
          policy: options?.policy ?? "standard",
          notify: options?.notify ?? false,
          ...(options?.deleteAfterSeconds
            ? { deleteAfterSeconds: options.deleteAfterSeconds }
            : {}),
        });
      }
    }
    async updateQueue(name: string, opts: Record<string, unknown>): Promise<void> {
      updated.push({ name, opts });
      const q = queues.get(name);
      if (q && typeof opts.notify === "boolean") q.notify = opts.notify;
      if (q && typeof opts.deleteAfterSeconds === "number") {
        q.deleteAfterSeconds = opts.deleteAfterSeconds;
      }
    }
    async getQueue(name: string): Promise<{
      name: string;
      policy: string;
      notify: boolean;
      deleteAfterSeconds: number;
    } | null> {
      const q = queues.get(name);
      // pg-boss's default retention when the queue was created without one.
      return q ? { name, deleteAfterSeconds: 604_800, ...q } : null;
    }
    async send(name: string, _data: unknown, opts: Record<string, unknown>): Promise<string> {
      sent.push({ name, opts });
      return "job-1";
    }
    async schedule(
      name: string,
      cron: string,
      _data: unknown,
      opts: Record<string, unknown>,
    ): Promise<void> {
      scheduled.push({ name, cron, opts });
      scheduleTable.add(name);
    }
    async getSchedules(): Promise<{ name: string }[]> {
      return [...scheduleTable].map((name) => ({ name }));
    }
    async unschedule(name: string): Promise<void> {
      unscheduled.push(name);
      scheduleTable.delete(name);
    }
    async work(name: string, opts: Record<string, unknown>, handler: Handler): Promise<string> {
      workers.push({ name, opts, handler, boss: this.#index });
      return "worker-1";
    }
    async insert(name: string, jobs: Record<string, unknown>[]): Promise<void> {
      for (const job of jobs) inserted.push({ name, job });
    }
  },
}));

beforeEach(() => {
  failStarts = 0;
  queues.clear();
  sent.length = 0;
  workers.length = 0;
  inserted.length = 0;
  updated.length = 0;
  scheduled.length = 0;
  scheduleTable.clear();
  unscheduled.length = 0;
  bosses.length = 0;
  order.length = 0;
  createQueueError = undefined;
});

const startWorker = () => Queue.start("postgres://unused", { workers: true });

it("a producer-only process gets one small instance that neither supervises nor schedules, and cannot work()", async () => {
  const queue = await Queue.start("postgres://unused");
  expect(bosses).toHaveLength(1);
  expect(bosses[0]?.options).toMatchObject({
    schema: "pgboss",
    supervise: false,
    schedule: false,
    max: 2,
  });
  expect(bosses[0]?.options).not.toHaveProperty("migrate");
  expect(bosses[0]?.events).toEqual(["error", "warning"]);
  // Nothing is pre-created: a producer creates a queue on its first send.
  expect(queues.size).toBe(0);
  await expect(queue.work("email.send", async () => {})).rejects.toThrow(/workers: true/);
});

it("the worker starts a migrating, listening consumer first and a producer second, and pre-creates every static queue", async () => {
  await startWorker();
  expect(bosses).toHaveLength(2);
  expect(bosses[0]?.options).toMatchObject({
    max: 8,
    monitorIntervalSeconds: 300,
    maintenanceIntervalSeconds: 600,
    useListenNotify: true,
  });
  expect(bosses[0]?.options).not.toHaveProperty("supervise");
  expect(bosses[1]?.options).toMatchObject({
    max: 4,
    supervise: false,
    schedule: false,
    migrate: false,
  });
  for (const name of [
    "email.send",
    "broadcast.send",
    "ses.event",
    "webhook.drain",
    "recipient.erase",
    "abuse.judge",
    "tenant.status",
    "shared.subdomain",
  ]) {
    expect(queues.get(name)).toEqual({
      policy: "short",
      notify: name !== "recipient.erase" && name !== "shared.subdomain",
    });
  }
  for (const name of Object.values(DEAD_LETTER_QUEUES)) {
    expect(queues.get(name)).toEqual({
      policy: "standard",
      notify: false,
      deleteAfterSeconds: 3600,
    });
  }
  for (const name of Object.keys(CRON_JOBS)) {
    expect(queues.get(name)).toEqual({ policy: "standard", notify: false });
  }
  expect(workers).toHaveLength(0);
});

it("both instances get the URL that makes node-postgres read sslmode as libpq does", async () => {
  const url = "postgres://app:pw@db.example.com:5432/app?sslmode=require";
  await Queue.start(url, { workers: true });
  expect(bosses.map((boss) => boss.options.connectionString)).toEqual([
    `${url}&uselibpqcompat=true`,
    `${url}&uselibpqcompat=true`,
  ]);
});

it("work() registers on the consumer, sends go through the producer, and stop() stops both", async () => {
  const queue = await startWorker();
  await queue.work("email.send", async () => {});
  expect(workers[0]?.boss).toBe(0);
  await queue.send("email.send", { emailId: "e1" }, { dedupeKey: "e1" });
  expect(sent).toHaveLength(1);
  await queue.stop();
  expect(bosses.map((b) => b.stopped)).toEqual([true, true]);
});

it("stop() aborts every handler's signal before the consumer stops and before the producer pool closes", async () => {
  const queue = await startWorker();
  await queue.work("broadcast.send", async (_payload, ctx) => {
    ctx.signal.addEventListener("abort", () => order.push("handler-aborted"));
  });
  await queue.workDeadLetter("email.send", async (_payload, ctx) => {
    ctx.signal.addEventListener("abort", () => order.push("dead-letter-aborted"));
  });
  await workers[0]?.handler([
    { data: { broadcastId: "b1" }, signal: new AbortController().signal },
  ]);
  await workers[1]?.handler([{ data: { emailId: "e1" }, signal: new AbortController().signal }]);
  await queue.stop();
  expect(order).toEqual([
    "handler-aborted",
    "dead-letter-aborted",
    "stop:0:graceful",
    "stop:1:graceful",
  ]);
});

it("turns notify on for a queue that predates the flag, and never for the ones that only poll", async () => {
  queues.set("email.send", { policy: "short", notify: false });
  queues.set("recipient.erase", { policy: "short", notify: false });
  await startWorker();
  expect(updated).toEqual([{ name: "email.send", opts: { notify: true } }]);
  expect(queues.get("email.send")?.notify).toBe(true);
});

it("gives an hour's retention to a dead-letter queue created without one", async () => {
  queues.set("email.send.dead", { policy: "standard", notify: false });
  await startWorker();
  expect(updated).toEqual([{ name: "email.send.dead", opts: { deleteAfterSeconds: 3600 } }]);
  expect(queues.get("email.send.dead")?.deleteAfterSeconds).toBe(3600);
});

it("a failing createQueue fails boot loudly instead of being swallowed", async () => {
  createQueueError = new Error("permission denied for schema pgboss");
  await expect(startWorker()).rejects.toThrow(/permission denied/);
});

it("hands the handler the job's abort signal", async () => {
  const queue = await startWorker();
  const seen: { payload: unknown; aborted: boolean }[] = [];
  await queue.work("broadcast.send", async (payload, ctx) => {
    seen.push({ payload, aborted: ctx.signal.aborted });
  });
  const ac = new AbortController();
  ac.abort();
  await workers[0]?.handler([
    { data: { broadcastId: "b1" }, signal: new AbortController().signal },
    { data: { broadcastId: "b2" }, signal: ac.signal },
  ]);
  expect(seen).toEqual([
    { payload: { broadcastId: "b1" }, aborted: false },
    { payload: { broadcastId: "b2" }, aborted: true },
  ]);
});

it("tells the error hook of a throwing job, dead letter or cron, and still fails it for pg-boss", async () => {
  const failures: [string, unknown][] = [];
  const queue = await Queue.start("postgres://unused", {
    workers: true,
    onJobError: (error, name) => failures.push([name, error]),
  });
  const boom = new Error("boom");
  await queue.work("email.send", async () => {
    throw boom;
  });
  await queue.workDeadLetter("abuse.judge", async () => {
    throw boom;
  });
  const handlers = Object.fromEntries(
    Object.keys(CRON_JOBS).map((name) => [
      name,
      async () => {
        if (name === "quota.drain") throw boom;
      },
    ]),
  ) as Parameters<Queue["scheduleCrons"]>[0];
  await queue.scheduleCrons(handlers);
  const run = (name: string) =>
    workers
      .find((w) => w.name === name)
      ?.handler([{ data: {}, signal: new AbortController().signal }]);
  await expect(run("email.send")).rejects.toBe(boom);
  await expect(run("abuse.judge.dead")).rejects.toBe(boom);
  await expect(run("quota.drain")).rejects.toBe(boom);
  await run("sends.reconcile");
  expect(failures).toEqual([
    ["email.send", boom],
    ["abuse.judge.dead", boom],
    ["quota.drain", boom],
  ]);
  // Once stop() has begun, a handler that gives up is the deploy, not a fault.
  await queue.stop();
  await expect(run("email.send")).rejects.toBe(boom);
  expect(failures).toHaveLength(3);
});

it("cron and dead-letter workers poll slowly; crons are scheduled through the producer", async () => {
  const queue = await startWorker();
  await queue.workDeadLetter("email.send", async () => {});
  expect(workers[0]).toMatchObject({
    name: "email.send.dead",
    opts: { batchSize: 1, pollingIntervalSeconds: 30 },
    boss: 0,
  });
  // A schedule left by an earlier build whose cron this one no longer defines.
  scheduleTable.add("safety.reveal_notices");
  const handlers = Object.fromEntries(
    Object.keys(CRON_JOBS).map((name) => [name, async () => {}]),
  ) as Parameters<Queue["scheduleCrons"]>[0];
  await queue.scheduleCrons(handlers);
  // Each run is enqueued with its schedule's options: UTC, and an hour's retention.
  expect(scheduled).toEqual(
    Object.entries(CRON_JOBS).map(([name, cron]) => ({
      name,
      cron,
      opts: { tz: "UTC", deleteAfterSeconds: 3600 },
    })),
  );
  const cronWorkers = workers.slice(1);
  expect(cronWorkers.map((w) => w.name)).toEqual(Object.keys(CRON_JOBS));
  expect(cronWorkers.every((w) => w.opts.pollingIntervalSeconds === 30 && w.boss === 0)).toBe(true);
  // The retired cron's schedule is dropped; the current ones are left alone.
  expect(unscheduled).toEqual(["safety.reveal_notices"]);
});

it("a cron run forced ahead of schedule is kept an hour, like a scheduled one", async () => {
  const queue = await Queue.start("postgres://unused");
  await queue.runCronNow("quota.drain");
  expect(sent).toEqual([{ name: "quota.drain", opts: { deleteAfterSeconds: 3600 } }]);
});

it("creates job queues with the dedupe-enforcing policy", async () => {
  const queue = await Queue.start("postgres://unused");
  await queue.send("email.send", { emailId: "e1" }, { dedupeKey: "e1" });
  expect(queues.get("email.send")).toEqual({ policy: "short", notify: true });
  expect(sent[0]?.opts.singletonKey).toBe("e1");
});

it("fails loudly when a pre-existing queue has a policy that ignores singletonKey", async () => {
  queues.set("email.send", { policy: "standard", notify: false });
  const queue = await Queue.start("postgres://unused");
  await expect(queue.send("email.send", { emailId: "e1" }, { dedupeKey: "e1" })).rejects.toThrow(
    /policy/,
  );
  // The job was never enqueued — silent duplicate sends are worse than a 500.
  expect(sent).toHaveLength(0);
});

it("routes retry-exhausted send and delivery jobs to a dead-letter queue that exists first", async () => {
  const queue = await Queue.start("postgres://unused");
  await queue.send("email.send", { emailId: "e1" }, { dedupeKey: "e1" });
  await queue.send("ses.event", { event: {} as never, snsMessageId: "s1" }, { dedupeKey: "s1" });
  expect(queues.has("email.send.dead")).toBe(true);
  expect(sent[0]?.opts).toMatchObject({ deadLetter: "email.send.dead" });
  // Event ingestion has no terminal row state to record; no dead letter there.
  expect(sent[1]?.opts).not.toHaveProperty("deadLetter");
});

it("forwards a job priority so transactional sends fetch ahead of bulk ones", async () => {
  const queue = await Queue.start("postgres://unused");
  await queue.send("email.send", { emailId: "tx" }, { dedupeKey: "tx", priority: 1 });
  await queue.send("email.send", { emailId: "bulk" }, { dedupeKey: "bulk" });
  expect(sent.map((s) => s.opts.priority)).toEqual([1, undefined]);
});

it("fetches bursty queues continuously: a batch above one turns burst mode on, a batch of one leaves it off", async () => {
  const queue = await startWorker();
  await queue.work("ses.event", async () => {}, { batchSize: 10, concurrency: 4 });
  await queue.work("webhook.drain", async () => {}, {
    concurrency: 8,
    pollingIntervalSeconds: 1,
  });
  expect(workers.map((w) => ({ name: w.name, opts: w.opts }))).toEqual([
    {
      name: "ses.event",
      opts: {
        batchSize: 10,
        localConcurrency: 4,
        burstWhenBatchFull: true,
        notifyPollingIntervalSeconds: 2,
      },
    },
    {
      name: "webhook.drain",
      opts: {
        batchSize: 1,
        localConcurrency: 8,
        burstWhenBatchFull: false,
        pollingIntervalSeconds: 1,
        notifyPollingIntervalSeconds: 1,
      },
    },
  ]);
});

it("NOTIFY only shortens latency: the notify backstop poll never relaxes past the base interval, so a deferred job is seen within it", async () => {
  const queue = await startWorker();
  await queue.work("email.send", async () => {});
  await queue.work("webhook.drain", async () => {}, { pollingIntervalSeconds: 5 });
  // pg-boss defaults notifyPollingIntervalSeconds to max(30, base) on a notify
  // queue and asserts an explicit one is >= pollingIntervalSeconds.
  expect(workers[0]?.opts).toMatchObject({ notifyPollingIntervalSeconds: 2 });
  expect(workers[0]?.opts).not.toHaveProperty("pollingIntervalSeconds");
  expect(workers[1]?.opts).toMatchObject({
    pollingIntervalSeconds: 5,
    notifyPollingIntervalSeconds: 5,
  });
});

it("caps a fairness group per process when asked", async () => {
  const queue = await startWorker();
  await queue.work("ses.event", async () => {}, {
    concurrency: 16,
    batchSize: 2,
    groupConcurrency: 2,
  });
  expect(workers.at(-1)?.opts).toEqual({
    batchSize: 2,
    localConcurrency: 16,
    burstWhenBatchFull: true,
    notifyPollingIntervalSeconds: 2,
    groupConcurrency: 2,
  });
});

it("sends many jobs in one statement with the same policy as single sends, plus group and expiry", async () => {
  const queue = await Queue.start("postgres://unused");
  await queue.sendMany("recipient.erase", [
    { payload: { teamId: "t", address: "a" }, dedupeKey: "t:a", group: "team-a" },
    {
      payload: { teamId: "t", address: "b" },
      dedupeKey: "t:b",
      group: "team-b",
      startAfter: new Date(0),
    },
  ]);
  expect(inserted.map((i) => i.name)).toEqual(["recipient.erase", "recipient.erase"]);
  expect(inserted[0]?.job).toMatchObject({
    data: { teamId: "t", address: "a" },
    singletonKey: "t:a",
    group: { id: "team-a" },
    deadLetter: "recipient.erase.dead",
    deleteAfterSeconds: 3600,
    retryLimit: 10,
  });
  expect(inserted[1]?.job).toMatchObject({ startAfter: new Date(0) });
  await queue.sendMany("email.send", []);
  expect(inserted).toHaveLength(2);

  await queue.send("broadcast.send", { broadcastId: "b" }, { dedupeKey: "b" });
  expect(sent.at(-1)?.opts).toMatchObject({ expireInSeconds: 6 * 3600, deleteAfterSeconds: 3600 });
  await queue.send("email.send", { emailId: "e" }, { dedupeKey: "e" });
  expect(sent.at(-1)?.opts).not.toHaveProperty("expireInSeconds");
});

it("a batch of sends carries the same options as a single send: key, priority, deadLetter, drip", async () => {
  const queue = await Queue.start("postgres://unused");
  const at = new Date(1_000);
  await queue.sendMany("email.send", [
    { payload: { emailId: "e1" }, dedupeKey: "e1", priority: 0 },
    { payload: { emailId: "e2" }, dedupeKey: "e2", priority: 0, startAfter: at },
  ]);
  await queue.send(
    "email.send",
    { emailId: "e3" },
    { dedupeKey: "e3", priority: 0, startAfter: at },
  );
  const { data: _data, ...batchOpts } = inserted[1]?.job ?? {};
  expect(batchOpts).toEqual({ ...sent[0]?.opts, singletonKey: "e2" });
  expect(batchOpts).toMatchObject({
    priority: 0,
    startAfter: at,
    deadLetter: "email.send.dead",
    retryLimit: 10,
    retryBackoff: true,
    retryDelay: 5,
  });
  expect(inserted[0]?.job).not.toHaveProperty("startAfter");
});

it("defers a forward_to pass it runs again, under the same key", async () => {
  const queue = await Queue.start("postgres://unused");
  const at = new Date(1_000);
  await queue.enqueueInboxForward({ receivedEmailId: "r1", inboxId: "i1" });
  await queue.enqueueInboxForward({ receivedEmailId: "r1", inboxId: "i1" }, at);
  expect(sent.map((s) => s.name)).toEqual(["inbox.forward", "inbox.forward"]);
  expect(sent[0]?.opts).not.toHaveProperty("startAfter");
  expect(sent[0]?.opts).toMatchObject({ priority: 1 });
  expect(sent[1]?.opts).toMatchObject({ singletonKey: "r1:i1", startAfter: at, priority: 0 });
});

it("settles each team's shared subdomain under the team's key, later when asked, with no dead letter", async () => {
  const queue = await Queue.start("postgres://unused");
  const at = new Date(1_000);
  const since = "2026-01-01T00:00:00.000Z";
  await queue.enqueueSharedSubdomains([
    { teamId: "t1", since },
    { teamId: "t2", since },
  ]);
  await queue.enqueueSharedSubdomains([{ teamId: "t1", since }], at);
  expect(inserted.map((i) => i.job)).toEqual([
    expect.objectContaining({ data: { teamId: "t1", since }, singletonKey: "t1" }),
    expect.objectContaining({ data: { teamId: "t2", since }, singletonKey: "t2" }),
    expect.objectContaining({ singletonKey: "t1", startAfter: at }),
  ]);
  expect(inserted[0]?.job).not.toHaveProperty("startAfter");
  expect(inserted[0]?.job).not.toHaveProperty("deadLetter");
  expect(queues.get("shared.subdomain")).toEqual({ policy: "short", notify: false });
});

it("queues one SES unsuppress per address, keyed by team and hashed address, polled only", async () => {
  const queue = await Queue.start("postgres://unused");
  await queue.enqueueSesUnsuppress([
    { teamId: "t1", email: "a@example.com", sourceEmailId: null },
    { teamId: "t1", email: "b@example.com", sourceEmailId: "e1" },
  ]);
  expect(inserted.map((i) => i.job.data)).toEqual([
    { teamId: "t1", email: "a@example.com", sourceEmailId: null },
    { teamId: "t1", email: "b@example.com", sourceEmailId: "e1" },
  ]);
  const keys = inserted.map((i) => String(i.job.singletonKey));
  expect(keys[0]).toMatch(/^t1:[0-9a-f]{64}$/);
  expect(keys[0]).not.toBe(keys[1]);
  expect(queues.get("ses.unsuppress")).toEqual({ policy: "short", notify: false });
});

it("arms one drain per distinct endpoint, keyed and grouped by the endpoint so a created one absorbs the rest and passes run one at a time", async () => {
  const queue = await Queue.start("postgres://unused");
  const at = new Date(0);
  await queue.drainWebhookEndpoints(["ep-a", "ep-b", "ep-a", "ep-a"], at);
  expect(inserted.map((i) => i.name)).toEqual(["webhook.drain", "webhook.drain"]);
  expect(inserted.map((i) => i.job)).toEqual([
    expect.objectContaining({
      data: { endpointId: "ep-a" },
      singletonKey: "ep-a",
      group: { id: "ep-a" },
      startAfter: at,
      deadLetter: "webhook.drain.dead",
    }),
    expect.objectContaining({
      data: { endpointId: "ep-b" },
      singletonKey: "ep-b",
      group: { id: "ep-b" },
    }),
  ]);
  expect(inserted[0]?.job).not.toHaveProperty("priority");
  expect(queues.get("webhook.drain")).toEqual({ policy: "short", notify: true });

  await queue.drainWebhookEndpoints([]);
  expect(inserted).toHaveLength(2);
});

it("retries pg-boss start while another process holds the schema migration", async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    failStarts = 1;
    const pending = Queue.start("postgres://unused");
    await vi.advanceTimersByTimeAsync(5_000);
    await pending;
    // One instance failed to start, the next one succeeded.
    expect(bosses).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
    vi.useRealTimers();
  }
});
