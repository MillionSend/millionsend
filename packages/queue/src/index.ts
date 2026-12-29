import { createHash } from "node:crypto";
import { withLibpqSslmode } from "@millionsend/core/url";
import { PgBoss } from "pg-boss";

/**
 * Thin, typed wrapper over pg-boss — the seam behind which Redis/BullMQ can
 * arrive later without touching product code (stack decision §0). Job
 * payloads are minimal references; workers re-read authoritative state from
 * Postgres — a payload is never trusted as truth.
 */

export interface JobPayloads {
  "email.send": { emailId: string };
  "broadcast.send": { broadcastId: string };
  // snsMessageId rides along for durable idempotency in the handler; queue
  // dedupe alone cannot cover an SNS redelivery after the job completed.
  "ses.event": { event: SerializedSesEvent; snsMessageId: string };
  // One self-rescheduling drain per endpoint: webhook_deliveries is the
  // backlog, so the job table never grows with a slow receiver's queue.
  "webhook.drain": { endpointId: string };
  // Cross-table scrub of one address after its contact was deleted; too slow
  // for a request on a large team, so it runs here.
  "recipient.erase": { teamId: string; address: string };
  // The content monitor's judge call for one pending sample; the sample row
  // names the email, the job carries nothing else.
  // `retry` names a later call on an after-send sample a transient judge
  // failure left unjudged (JUDGE_RETRY_DELAYS_MS).
  "abuse.judge": { sampleId: string; retry?: number };
  // Retry of a team's SES tenant status the console could not set; the
  // handler applies whatever the team's standing is when it runs.
  "tenant.status": { teamId: string };
  // The registration date of a domain's registrable name (RDAP, WHOIS, CT),
  // looked up when the domain is added and again when it verifies.
  "domain.age": { domainId: string };
  // The inbound judge for one pending inbox membership.
  // `retry` names a later call on mail a transient judge failure left
  // quarantined unscreened (JUDGE_RETRY_DELAYS_MS).
  "received.screen": { receivedEmailId: string; inboxId: string; retry?: number };
  // A delivered message passed on to its inbox's forward_to owners.
  "inbox.forward": { receivedEmailId: string; inboxId: string };
  // A team's subdomain label on the shared inbox domain, settled once its
  // name review answers. `since` (ISO) is when the first job was queued:
  // each successor carries it, and a team without a label takes a random
  // one a day after it.
  "shared.subdomain": { teamId: string; since: string };
  // An address a team removed from its suppression list, cleared from SES's
  // account-level list in every served region. The row is gone by then, so
  // the payload carries the address.
  "ses.unsuppress": { teamId: string; email: string; sourceEmailId: string | null };
}

/** ParsedSesEvent with occurredAt as ISO string (JSON-safe). */
export interface SerializedSesEvent {
  eventType: string;
  sesMessageId: string;
  emailId?: string;
  poolOwnerId?: string;
  occurredAt: string;
  /** Absent on jobs queued before it was carried. */
  sentAt?: string;
  bounce?: {
    bounceType: "Permanent" | "Transient" | "Undetermined";
    bounceSubType: string;
    recipients: string[];
    diagnosticCode?: string;
  };
  complaint?: { complaintFeedbackType?: string; complaintSubType?: string; recipients: string[] };
  delivery?: { smtpResponse?: string; processingTimeMillis?: number };
  click?: { link?: string };
  data: Record<string, unknown>;
}

export type JobName = keyof JobPayloads;

/**
 * Fetch order inside the email.send queue: pg-boss serves the higher priority
 * first, then the older job. A transactional email (API, SMTP relay,
 * onboarding) must never wait behind a broadcast fan-out or a quota drain of
 * one, so bulk mail enqueues at 0 and transactional at 1. The bulk tier also
 * holds a team's transactional mail past its per-minute share (core
 * send-flood) and every re-check a send schedules for itself; the worker
 * keeps lanes that serve only this tier, so it moves under any load above it.
 */
export const EMAIL_SEND_PRIORITY = { transactional: 1, bulk: 0 } as const;
export type EmailSendPriority = (typeof EMAIL_SEND_PRIORITY)[keyof typeof EMAIL_SEND_PRIORITY];

/** The priority an existing email row re-enqueues with: broadcast rows are bulk, everything else transactional. */
export const emailSendPriority = (email: { broadcastId: string | null }): EmailSendPriority =>
  email.broadcastId ? EMAIL_SEND_PRIORITY.bulk : EMAIL_SEND_PRIORITY.transactional;

/**
 * Fetch order inside the abuse.judge queue: a sample that mail waits on
 * before SES goes ahead of the samples judged after sending.
 */
export const JUDGE_PRIORITY = { screening: 1, sample: 0 } as const;

/** One email.send in a batch enqueue; the wiring supplies the default priority. */
export interface EmailSendRequest {
  emailId: string;
  startAfter?: Date | undefined;
  priority?: EmailSendPriority | undefined;
}

/** The worker's seam for enqueueing a page of sends in one statement. */
export type EnqueueEmailSends = (batch: readonly EmailSendRequest[]) => Promise<void>;

/**
 * Job queues use the "short" policy: pg-boss only enforces singletonKey
 * uniqueness under short/singleton/stately/exclusive policies — on the
 * default "standard" policy the key is silently ignored and dedupe would be
 * a no-op. "short" + a key on every send = at most one CREATED job per key
 * (job_i1 is partial on state = created): an active job, or one waiting in
 * retry state, does not block a fresh insert. Dedupe therefore collapses
 * redeliveries only; anything that must run one at a time per key (a
 * webhook endpoint's drain passes) gets a `group` and a groupConcurrency 1
 * worker, which is what serialises them.
 */
const JOB_QUEUE_POLICY = "short" as const;

/**
 * Jobs that exhaust their retries are copied here instead of vanishing: the
 * dead-letter handler turns "gave up" into a terminal row state (email
 * failed, delivery exhausted) so the reconcile sweeps stop re-enqueueing
 * them. pg-boss enforces a FK from job.dead_letter to the queue table, so
 * the dead-letter queue must exist before the first send.
 */
export const DEAD_LETTER_QUEUES = {
  "email.send": "email.send.dead",
  "webhook.drain": "webhook.drain.dead",
  "recipient.erase": "recipient.erase.dead",
  "abuse.judge": "abuse.judge.dead",
  "tenant.status": "tenant.status.dead",
  "domain.age": "domain.age.dead",
  "received.screen": "received.screen.dead",
  "inbox.forward": "inbox.forward.dead",
} as const;

export type DeadLetteredJobName = keyof typeof DEAD_LETTER_QUEUES;

const DEAD_LETTER_NAMES: ReadonlySet<string> = new Set(Object.values(DEAD_LETTER_QUEUES));

const JOB_QUEUES = [
  "email.send",
  "broadcast.send",
  "ses.event",
  "webhook.drain",
  "recipient.erase",
  "abuse.judge",
  "tenant.status",
  "domain.age",
  "received.screen",
  "inbox.forward",
  "shared.subdomain",
  "ses.unsuppress",
] as const;
// Compile-time check that every JobPayloads key is listed above.
const _everyJobQueueListed: Record<Exclude<JobName, (typeof JOB_QUEUES)[number]>, never> = {};
void _everyJobQueueListed;

/**
 * Queues whose inserts NOTIFY the worker so a job runs the moment it lands;
 * polling stays on as the backstop. Erasure and the cron and dead-letter
 * queues are rare and never latency-sensitive, so they only poll, slowly.
 */
const NOTIFY_QUEUES: ReadonlySet<string> = new Set<JobName>([
  "email.send",
  "broadcast.send",
  "ses.event",
  "webhook.drain",
  // A domain verified minutes ago may send now; its age should be known first.
  "domain.age",
  // Polling, not the model, made a verdict's latency: a burst's later
  // messages went out while earlier ones waited for the next fetch.
  "abuse.judge",
  // A held team's SES tenant is disabled within seconds, not a poll later.
  "tenant.status",
  // An agent waiting on a sign-in code waits on its screening, and owners
  // on their forwards.
  "received.screen",
  "inbox.forward",
]);
const SLOW_POLL_SECONDS = 30;

/**
 * Jobs allowed to stay active longer than pg-boss's 15-minute default before
 * it retries them under a still-running handler. A broadcast fan-out walks
 * every contact in one job; an erasure scans a team's whole history.
 */
const EXPIRE_SECONDS: Partial<Record<JobName, number>> = {
  "broadcast.send": 6 * 3600,
  // Longest pg-boss allows short of a day: the handler does not watch the
  // abort signal, so an expiry must never fire under a scan still running.
  "recipient.erase": 23 * 3600,
};

/**
 * Finished jobs are history the queue never reads again; an hour keeps the
 * table small enough that the supervisor's per-minute counts stay cheap.
 */
const DELETE_AFTER_SECONDS = 3600;
/**
 * Options every cron run is enqueued with. pg-boss gives each scheduled run
 * its schedule's options, and a run without deleteAfterSeconds takes its
 * queue's, which for the cron queues is pg-boss's 7-day default.
 */
const CRON_RUN_OPTIONS = { deleteAfterSeconds: DELETE_AFTER_SECONDS } as const;

const JOB_RETRY = { retryLimit: 10, retryBackoff: true, retryDelay: 5 } as const;

export const CRON_JOBS = {
  // Every 15 min: quota-parked emails drain back into the send queue as the
  // plan's UTC day rolls over, its billing period renews or gains overage,
  // or SES's rolling 24-hour window frees up.
  "quota.drain": "*/15 * * * *",
  // Every 15 min: re-enqueue accepted emails whose send job was lost.
  "sends.reconcile": "*/15 * * * *",
  // Hourly retention sweeps keep purge batches small.
  "retention.purge": "0 * * * *",
  "idempotency.purge": "30 * * * *",
  // Every 15 min: re-enqueue webhook deliveries whose job was lost.
  "webhooks.reconcile": "*/15 * * * *",
  // Every 5 min: re-enqueue broadcasts stuck in scheduled/sending (the stall
  // line stays at 15 min) and flip a finished send to sent once its last row
  // has gone, so the Sent pill and the report follow the last row closely.
  "broadcasts.reconcile": "*/5 * * * *",
  // Every 30 min: refresh the cached contact counts the Segments page shows.
  "segments.recount": "*/30 * * * *",
  // Every 15 min: re-check live DNS so a removed record demotes a verified
  // domain (blocking sends) without waiting for a page open.
  "domains.reverify": "*/15 * * * *",
  // Every 10 min: quota and deliverability notifications to team owners.
  "notifications.sweep": "*/10 * * * *",
  // Every 15 min: per-region platform breaker on the account-wide bounce/complaint rates.
  "platform.breaker": "*/15 * * * *",
  // Every 15 min: warn when sends went out but no SES event came back — a
  // broken event pipeline is otherwise silent (everything just reads "Sent").
  "events.health": "*/15 * * * *",
  // Hourly: associate domains with their team's SES tenant where the create-time
  // association is missing (pre-tenant rows, or a failed AWS call).
  "tenants.sync": "17 * * * *",
  // Hourly (cloud only): drop never-verified domains past SES's 72h DKIM
  // search window, freeing the (name, region) slot an unverified add would
  // otherwise squat forever. Offset from the other hourly sweeps.
  "domains.reap": "45 * * * *",
  // Daily: re-read each Stripe customer's subscription so a dropped webhook
  // cannot leave a team on the wrong plan. No-op off cloud.
  "billing.reconcile": "20 3 * * *",
  // Every 10 min: report sends past the included volume to the Stripe meter.
  // A period's tail must land before Stripe finalizes the invoice, about an
  // hour after the period ends. No-op off cloud.
  "billing.overage": "*/10 * * * *",
  // Every minute: instance health samples for the operator console; the
  // run itself is the worker's heartbeat.
  "instance.probe": "* * * * *",
  // Every 15 min: per-team standings and the automatic trust & safety flags.
  "safety.flags": "*/15 * * * *",
  // Every 5 min (cloud only): the operator's alert on a young team's send burst.
  "safety.bursts": "*/5 * * * *",
  // Every 10 min: the content monitor's sample count and unjudged share as
  // probes, and the operator's notice when the judge keeps failing.
  "monitor.health": "*/10 * * * *",
  // Daily: the operator's one mail of monitor notices that need no action
  // now (alerts, parked or revoked destinations, refused images).
  "monitor.digest": "0 9 * * *",
  // Daily: third-party reference data (the disposable-domain list, and the
  // DB-IP databases, monthly files) is refreshed where it is switched on; a
  // failed download keeps the last copy.
  "reference.refresh": "10 5 * * *",
} as const;

export type CronJobName = keyof typeof CRON_JOBS;

function deadLetterFor(name: JobName): string | undefined {
  return name in DEAD_LETTER_QUEUES ? DEAD_LETTER_QUEUES[name as DeadLetteredJobName] : undefined;
}

/**
 * `dedupeKey` is REQUIRED: on the short-policy queues it is the singletonKey
 * that collapses duplicates while a job is queued. `startAfter` defers the
 * job; `group` names the fairness group a worker's groupConcurrency caps.
 */
export interface JobSendOptions {
  dedupeKey: string;
  startAfter?: Date | undefined;
  priority?: number | undefined;
  group?: string | undefined;
}

/** What a handler learns about its job: pg-boss aborts the signal on shutdown and on expiry. */
export interface JobContext {
  signal: AbortSignal;
}

type JobHandler<N extends JobName> = (payload: JobPayloads[N], ctx: JobContext) => Promise<void>;

/** Told of every handler that throws, by queue name; pg-boss records the failure itself. */
export type JobErrorHook = (error: unknown, queue: string) => void;

/**
 * pg-boss migrates its schema on start under an advisory lock with a 30 s
 * lock_timeout. A process booting beside the one migrating loses that race
 * with an error, and every process here boots at once, so a start that
 * fails is retried for a while instead of taking the process down.
 */
const START_ATTEMPTS = 12;
const START_RETRY_MS = 5_000;

async function startBoss(options: ConstructorParameters<typeof PgBoss>[0]): Promise<PgBoss> {
  for (let attempt = 1; ; attempt += 1) {
    const boss = new PgBoss(options);
    boss.on("error", (err: Error) => console.error("pg-boss error", err));
    boss.on("warning", (warning: { message: string; data: object }) =>
      console.warn("pg-boss warning", warning.message, warning.data),
    );
    try {
      await boss.start();
      return boss;
    } catch (err) {
      if (attempt >= START_ATTEMPTS) throw err;
      console.warn(
        `pg-boss start failed (attempt ${attempt}/${START_ATTEMPTS}), retrying in ${START_RETRY_MS / 1000}s:`,
        err instanceof Error ? err.message : err,
      );
      await new Promise((resolve) => setTimeout(resolve, START_RETRY_MS));
    }
  }
}

export class Queue {
  #producer: PgBoss;
  #consumer: PgBoss | undefined;
  #created = new Set<string>();
  // pg-boss's graceful stop waits for running handlers without aborting
  // their signal (it only aborts after failing them at the timeout), so a
  // long walk would never learn it should stop before the pools close.
  #shutdown = new AbortController();
  #onJobError: JobErrorHook | undefined;

  private constructor(producer: PgBoss, consumer?: PgBoss, onJobError?: JobErrorHook) {
    this.#producer = producer;
    this.#consumer = consumer;
    this.#onJobError = onJobError;
  }

  /**
   * A producer-only process (api, smtp, web) holds two connections and never
   * supervises, schedules or polls; whichever process boots first migrates
   * (pg-boss holds an advisory lock around it). With `workers` the worker
   * gets two instances on one schema: the consumer owns every polling lane
   * plus maintenance and the cron clock, the producer owns every enqueue, so
   * a send never waits behind a fetch. Every static queue is created before
   * the first work() so registration never waits behind a backlog.
   */
  static async start(
    databaseUrl: string,
    opts: { workers?: boolean; onJobError?: JobErrorHook } = {},
  ): Promise<Queue> {
    const base = { connectionString: withLibpqSslmode(databaseUrl), schema: "pgboss" };
    if (!opts.workers) {
      return new Queue(await startBoss({ ...base, supervise: false, schedule: false, max: 2 }));
    }
    // Maintenance every 10 minutes: pg-boss 12.30 runs one DELETE per chunk
    // of up to 100 queue names, unbounded by row count, so the pass stays
    // small only because retention does — finished jobs live an hour
    // (DELETE_AFTER_SECONDS), never-fetched ones pg-boss's 14-day default.
    // The queue monitor counts every five.
    const consumer = await startBoss({
      ...base,
      max: 8,
      maintenanceIntervalSeconds: 600,
      monitorIntervalSeconds: 300,
      useListenNotify: true,
    });
    const producer = await startBoss({
      ...base,
      supervise: false,
      schedule: false,
      migrate: false,
      max: 4,
    });
    const queue = new Queue(producer, consumer, opts.onJobError);
    for (const name of JOB_QUEUES) await queue.#prepare(name);
    for (const name of Object.keys(CRON_JOBS)) await queue.#ensureQueue(name);
    return queue;
  }

  get #workers(): PgBoss {
    if (!this.#consumer) {
      throw new Error("Queue.start(url, { workers: true }) is required before work()");
    }
    return this.#consumer;
  }

  async #ensureQueue(name: string, policy?: typeof JOB_QUEUE_POLICY): Promise<void> {
    if (this.#created.has(name)) return;
    const notify = NOTIFY_QUEUES.has(name);
    // pg-boss builds a dead-letter copy from its queue's settings, not from the
    // failed job's options, so that queue carries the retention itself.
    const deleteAfterSeconds = DEAD_LETTER_NAMES.has(name) ? DELETE_AFTER_SECONDS : undefined;
    await this.#producer.createQueue(name, {
      ...(policy ? { policy } : {}),
      ...(notify ? { notify } : {}),
      ...(deleteAfterSeconds ? { deleteAfterSeconds } : {}),
    });
    if (policy) {
      // createQueue is INSERT ... ON CONFLICT DO NOTHING: a pre-existing
      // queue keeps its stored policy, and pg-boss 12 cannot converge it —
      // updateQueue() throws "queue policy cannot be changed after creation"
      // (its UpdateQueueOptions omits `policy`). A queue left on "standard"
      // silently ignores singletonKey, turning dedupe into duplicate sends,
      // so a mismatch must fail loudly instead of degrading silently.
      const existing = await this.#producer.getQueue(name);
      if (existing && existing.policy !== policy) {
        throw new Error(
          `queue "${name}" has policy "${existing.policy}" but "${policy}" is required for ` +
            `singletonKey dedupe; pg-boss cannot change a queue's policy after creation — ` +
            `delete and recreate the queue`,
        );
      }
      // The notify flag, unlike the policy, can be converged on a queue
      // created before it existed.
      if (existing && notify && !existing.notify) {
        await this.#producer.updateQueue(name, { notify });
      }
    }
    // createQueue leaves an existing queue as it was, so a dead-letter queue
    // made without the retention gets it here.
    if (deleteAfterSeconds) {
      const existing = await this.#producer.getQueue(name);
      if (existing && existing.deleteAfterSeconds !== deleteAfterSeconds) {
        await this.#producer.updateQueue(name, { deleteAfterSeconds });
      }
    }
    this.#created.add(name);
  }

  /** Enqueue one job; see JobSendOptions. */
  async send<N extends JobName>(
    name: N,
    payload: JobPayloads[N],
    opts: JobSendOptions,
  ): Promise<string | null> {
    const deadLetter = await this.#prepare(name);
    return this.#producer.send(name, payload, this.#jobOptions(name, opts, deadLetter));
  }

  /**
   * Arm the drain of each endpoint. The key collapses a fan-out of any size
   * onto an endpoint whose drain is already created into no insert; a drain
   * that is running (or waiting in retry) gets a successor. The group is the
   * endpoint too: the webhook.drain worker runs with groupConcurrency 1, so
   * that successor is not fetched until the running pass has finished. Two
   * passes overlap only briefly when a retry job and a fresh one are fetched
   * by two lanes at once; the row lease keeps them on disjoint rows.
   */
  async drainWebhookEndpoints(endpointIds: readonly string[], startAfter?: Date): Promise<void> {
    await this.sendMany(
      "webhook.drain",
      [...new Set(endpointIds)].map((endpointId) => ({
        payload: { endpointId },
        dedupeKey: endpointId,
        group: endpointId,
        startAfter,
      })),
    );
  }

  /** The inbound judge for one membership held pending. */
  async enqueueScreening(p: JobPayloads["received.screen"], startAfter?: Date): Promise<void> {
    // ponytail: fairness per inbox, the payload names no team; carry the team
    // id if one team's many inboxes ever starve the lanes.
    await this.send("received.screen", p, {
      dedupeKey: `${p.receivedEmailId}:${p.inboxId}`,
      group: p.inboxId,
      // Mail an agent waits on goes ahead of a retry of mail already held.
      priority: p.retry === undefined ? 1 : 0,
      startAfter,
    });
  }

  /**
   * A delivered message's pass to its inbox's forward_to owners; `startAfter`
   * runs it again later, behind the first passes, so one paused team's held
   * copies never delay another team's mail. The running job may enqueue its
   * own successor: the short policy only collapses a key while a job is still
   * created.
   */
  async enqueueInboxForward(p: JobPayloads["inbox.forward"], startAfter?: Date): Promise<void> {
    await this.send("inbox.forward", p, {
      dedupeKey: `${p.receivedEmailId}:${p.inboxId}`,
      priority: startAfter ? 0 : 1,
      startAfter,
    });
  }

  /**
   * Settles each team's shared subdomain label; `startAfter` runs them later.
   * Keyed by the team: a job still waiting absorbs a new one and keeps its
   * older `since`, while a job already running may queue its successor.
   */
  async enqueueSharedSubdomains(
    jobs: readonly JobPayloads["shared.subdomain"][],
    startAfter?: Date,
  ): Promise<void> {
    await this.sendMany(
      "shared.subdomain",
      jobs.map((payload) => ({ payload, dedupeKey: payload.teamId, startAfter })),
    );
  }

  /** One job per address a team removed from its suppression list. */
  async enqueueSesUnsuppress(requests: readonly JobPayloads["ses.unsuppress"][]): Promise<void> {
    await this.sendMany(
      "ses.unsuppress",
      requests.map((payload) => ({
        payload,
        dedupeKey: `${payload.teamId}:${createHash("sha256").update(payload.email).digest("hex")}`,
      })),
    );
  }

  /**
   * Enqueue many jobs of one queue in a single statement: a webhook fan-out
   * writes one job per endpoint, and a broadcast one per contact page.
   */
  async sendMany<N extends JobName>(
    name: N,
    jobs: readonly (JobSendOptions & { payload: JobPayloads[N] })[],
  ): Promise<void> {
    if (jobs.length === 0) return;
    const deadLetter = await this.#prepare(name);
    await this.#producer.insert(
      name,
      jobs.map(({ payload, ...opts }) => ({
        data: payload,
        ...this.#jobOptions(name, opts, deadLetter),
      })),
    );
  }

  async #prepare(name: JobName): Promise<string | undefined> {
    await this.#ensureQueue(name, JOB_QUEUE_POLICY);
    const deadLetter = deadLetterFor(name);
    if (deadLetter) await this.#ensureQueue(deadLetter);
    return deadLetter;
  }

  #jobOptions(name: JobName, opts: JobSendOptions, deadLetter: string | undefined) {
    const expireInSeconds = EXPIRE_SECONDS[name];
    return {
      singletonKey: opts.dedupeKey,
      ...(opts.startAfter ? { startAfter: opts.startAfter } : {}),
      ...(opts.priority !== undefined ? { priority: opts.priority } : {}),
      ...(opts.group ? { group: { id: opts.group } } : {}),
      ...(deadLetter ? { deadLetter } : {}),
      ...(expireInSeconds ? { expireInSeconds } : {}),
      deleteAfterSeconds: DELETE_AFTER_SECONDS,
      ...JOB_RETRY,
    };
  }

  /**
   * `concurrency` spawns that many independent pg-boss workers for the queue
   * in this process, so one slow job (a stalling webhook receiver) cannot
   * serialize everyone else's. It is not a rate limit.
   *
   * A worker sleeps `pollingIntervalSeconds` (pg-boss default 2) between
   * fetches unless the last fetch came back full, and a batch of one never
   * counts as full: at batchSize 1 each worker moves at most one job every
   * two seconds however long the backlog. Queues that see bursts fetch a
   * `batchSize` above one, which turns on continuous fetching while the
   * backlog lasts; the handler still runs the batch one job at a time.
   *
   * On a notify queue pg-boss relaxes the poll to a 30 s backstop by default,
   * and NOTIFY fires only on insert: a job that becomes due later (a drip
   * startAfter, a retry backoff, a drain re-arm) would wait up to 30 s. The
   * notify interval is pinned to the base interval so NOTIFY only ever
   * shortens latency.
   */
  async work<N extends JobName>(
    name: N,
    handler: JobHandler<N>,
    opts: {
      batchSize?: number;
      concurrency?: number;
      pollingIntervalSeconds?: number;
      /**
       * Cap on jobs of one `group` (see JobSendOptions) running at once across
       * every worker process, enforced in the fetch itself, so one slow
       * receiver cannot occupy every lane and no fetched job waits on an
       * in-memory limiter.
       */
      groupConcurrency?: number;
      /** Take only jobs at or below this priority (a lane reserved for the bottom tier). */
      maxPriority?: number;
    } = {},
  ): Promise<void> {
    await this.#ensureQueue(name, JOB_QUEUE_POLICY);
    const batchSize = opts.batchSize ?? 1;
    await this.#workers.work<JobPayloads[N]>(
      name,
      {
        batchSize,
        localConcurrency: opts.concurrency ?? 1,
        burstWhenBatchFull: batchSize > 1,
        ...(opts.pollingIntervalSeconds !== undefined
          ? { pollingIntervalSeconds: opts.pollingIntervalSeconds }
          : {}),
        notifyPollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2,
        ...(opts.groupConcurrency !== undefined ? { groupConcurrency: opts.groupConcurrency } : {}),
        ...(opts.maxPriority !== undefined ? { maxPriority: opts.maxPriority } : {}),
      },
      (jobs: { data: JobPayloads[N]; signal: AbortSignal }[]) => this.#run(name, handler, jobs),
    );
  }

  /** Runs a batch one job at a time; the signal aborts on the job's own signal or on stop(). */
  async #run<N extends JobName>(
    queue: string,
    handler: JobHandler<N>,
    jobs: { data: JobPayloads[N]; signal: AbortSignal }[],
  ): Promise<void> {
    for (const job of jobs) {
      const signal = AbortSignal.any([job.signal, this.#shutdown.signal]);
      await this.#reported(queue, () => handler(job.data, { signal }));
    }
  }

  async #reported(queue: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (err) {
      // A handler stop() cut short is a deploy, not a fault; pg-boss retries it.
      if (!this.#shutdown.signal.aborted) this.#onJobError?.(err, queue);
      throw err;
    }
  }

  /** Handles jobs that exhausted their retries on `name` (payload unchanged). */
  async workDeadLetter<N extends DeadLetteredJobName>(
    name: N,
    handler: JobHandler<N>,
  ): Promise<void> {
    const deadLetter = DEAD_LETTER_QUEUES[name];
    await this.#ensureQueue(deadLetter);
    await this.#workers.work<JobPayloads[N]>(
      deadLetter,
      { batchSize: 1, pollingIntervalSeconds: SLOW_POLL_SECONDS },
      (jobs: { data: JobPayloads[N]; signal: AbortSignal }[]) =>
        this.#run(deadLetter, handler, jobs),
    );
  }

  async scheduleCrons(handlers: Record<CronJobName, () => Promise<void>>): Promise<void> {
    for (const [name, cron] of Object.entries(CRON_JOBS) as [CronJobName, string][]) {
      await this.#ensureQueue(name);
      await this.#producer.schedule(name, cron, {}, { tz: "UTC", ...CRON_RUN_OPTIONS });
      await this.#workers.work(
        name,
        { batchSize: 1, pollingIntervalSeconds: SLOW_POLL_SECONDS },
        () => this.#reported(name, handlers[name]),
      );
    }
    // Drop schedules this build no longer defines, so a cron that was removed
    // from CRON_JOBS stops firing instead of enqueueing daily to a queue
    // nothing serves.
    for (const schedule of await this.#producer.getSchedules()) {
      if (!(schedule.name in CRON_JOBS)) await this.#producer.unschedule(schedule.name);
    }
  }

  /**
   * Runs a cron job ahead of its schedule. Cron queues use the standard
   * policy, so a run already queued is not collapsed; every cron handler is
   * idempotent, so an extra run only costs a query.
   */
  async runCronNow(name: CronJobName): Promise<void> {
    await this.#ensureQueue(name);
    await this.#producer.send(name, {}, CRON_RUN_OPTIONS);
  }

  /**
   * Handlers learn first, so a walk can end at its next page instead of
   * running into pg-boss's stop timeout; then the consumer drains, and the
   * producer closes last so a handler finishing its page can still enqueue.
   */
  async stop(): Promise<void> {
    this.#shutdown.abort();
    await this.#consumer?.stop({ graceful: true });
    await this.#producer.stop({ graceful: true });
  }
}
