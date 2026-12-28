import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { createSemaphore } from "@millionsend/core";
import { renderEmailDocument } from "@/lib/email-render";
import type { RenderReply } from "./email-render-thread";

/**
 * renderEmailDocument on a thread of its own. An HTML block has its CSS
 * inlined synchronously, at a cost that grows with its rules times its
 * elements, so on the process that serves the dashboard one document could
 * hold up everyone. A thread can also be killed partway: stopping the work
 * inside a shared process leaves the parsers' own state behind, and the next
 * document loses content.
 */

const RENDER_TIMEOUT_MS = 5_000;
const BOOT_TIMEOUT_MS = 30_000;
const THREAD_HEAP_MB = 512;
// From the working directory, which is apps/web for `next start`, `next dev`
// and the tests alike: the server bundle has no path of its own to the source.
const THREAD_FILE = join(process.cwd(), "src/server/email-render-thread.ts");

/** Thrown for a document that takes longer than RENDER_TIMEOUT_MS, or more memory than a thread has. */
export class SlowEmailDocumentError extends Error {
  constructor() {
    super("document takes too long to render");
    this.name = "SlowEmailDocumentError";
  }
}

let booted: Promise<Worker> | undefined;

function boot(): Promise<Worker> {
  return new Promise((resolve, reject) => {
    const thread = new Worker(THREAD_FILE, {
      execArgv: ["--import", "tsx"],
      resourceLimits: { maxOldGenerationSizeMb: THREAD_HEAP_MB },
    });
    thread.unref();
    const timer = setTimeout(() => {
      reject(new Error("email render thread took too long to start"));
      void thread.terminate();
    }, BOOT_TIMEOUT_MS);
    thread.once("message", () => {
      clearTimeout(timer);
      resolve(thread);
    });
    // Out of memory included. Listening keeps it from ending the process.
    thread.on("error", (error) => {
      console.error("email render thread failed", error);
      reject(error);
    });
    thread.once("exit", () => {
      clearTimeout(timer);
      booted = undefined;
      reject(new Error("email render thread exited"));
    });
  });
}

function renderOn(thread: Worker, document: unknown): Promise<{ html: string; text: string }> {
  return new Promise((resolve, reject) => {
    // First: it throws on a value no thread can take, with nothing armed yet
    // that would end the thread under the next document.
    thread.postMessage(document);
    const timer = setTimeout(() => {
      // A reply that lands now would free the slot while the thread is ending.
      thread.off("message", onMessage);
      // Not left to "exit", which a thread that is already gone never repeats.
      void thread.terminate().then(onExit);
    }, RENDER_TIMEOUT_MS);
    const settle = () => {
      clearTimeout(timer);
      thread.off("message", onMessage);
      thread.off("exit", onExit);
    };
    const onMessage = (reply: RenderReply) => {
      if (reply === "ready") return;
      settle();
      if (reply.ok) resolve(reply.result);
      else reject(new Error(reply.error));
    };
    const onExit = () => {
      settle();
      reject(new SlowEmailDocumentError());
    };
    thread.on("message", onMessage);
    thread.once("exit", onExit);
  });
}

// ponytail: one thread, one document at a time; a pool if previews queue.
const renderSlot = createSemaphore(1);

export function renderInThread(document: unknown): Promise<{ html: string; text: string }> {
  return renderSlot(async () => {
    booted ??= boot();
    const thread = await booted.catch((error: unknown) => {
      console.error("rendering in process: the email render thread did not start", error);
      return null;
    });
    // Editing goes on without the thread rather than stopping with it.
    return thread ? renderOn(thread, document) : renderEmailDocument(document);
  });
}
