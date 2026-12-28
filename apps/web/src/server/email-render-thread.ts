import { parentPort } from "node:worker_threads";
import { renderEmailDocument } from "../lib/email-render";

/**
 * The thread's side of renderInThread. It runs from source through tsx, which
 * has no "@/" alias here: everything it reaches is imported by relative path.
 */

export type RenderReply =
  | "ready"
  | { ok: true; result: { html: string; text: string } }
  | { ok: false; error: string };

const reply = (message: RenderReply) => parentPort?.postMessage(message);

parentPort?.on("message", (document: unknown) => {
  renderEmailDocument(document).then(
    (result) => reply({ ok: true, result }),
    (error: unknown) =>
      reply({ ok: false, error: error instanceof Error ? error.message : String(error) }),
  );
});
reply("ready");
