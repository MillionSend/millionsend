import { createSemaphore } from "@millionsend/core";
import { TRPCError } from "@trpc/server";
import { createTranslator } from "next-intl";
import { isMailyDoc } from "@/lib/email-doc";
import { hasWellFormedMergeTokens } from "@/lib/merge-fields";
import enTemplates from "../../messages/en/templates.json";
import ptBRTemplates from "../../messages/pt-BR/templates.json";
import type { AppLocale } from "../i18n/request";
import { renderInThread, SlowEmailDocumentError } from "./email-renderer";
import { activeLocale } from "./locale";

const MESSAGES: Record<AppLocale, typeof enTemplates> = {
  en: enTemplates,
  "pt-BR": ptBRTemplates,
};

// One turn at a time per team, so a team with many slow documents puts at
// most one of them ahead of anyone else's.
// ponytail: never pruned; one closure per team that rendered since boot.
const teamTurns = new Map<string, ReturnType<typeof createSemaphore>>();

/** Renders a Maily document for a team. A document too slow to render is refused in the caller's locale. */
export function renderTeamDocument(
  teamId: string,
  document: unknown,
): Promise<{ html: string; text: string }> {
  const turn = teamTurns.get(teamId) ?? createSemaphore(1);
  teamTurns.set(teamId, turn);
  return turn(async () => {
    try {
      return await renderInThread(document);
    } catch (error) {
      if (!(error instanceof SlowEmailDocumentError)) throw error;
      const locale = await activeLocale();
      const t = createTranslator({
        locale,
        messages: { templates: MESSAGES[locale] },
        namespace: "templates",
      });
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: t("renderTooSlow") });
    }
  });
}

/**
 * Resolve the content to persist for a template/broadcast save. A Maily
 * `document` is the source of truth: html + text are re-rendered from it
 * server-side so the send html never trusts a client-supplied string. A null
 * document (code-mode / legacy escape hatch) or an absent one leaves the
 * incoming html/text untouched. Rejects a document whose render produces a
 * malformed merge token before it can become a send.
 */
export async function resolveEditorSave<
  T extends { document?: unknown; html?: string | undefined; text?: string | undefined },
>(teamId: string, input: T): Promise<T> {
  if (!isMailyDoc(input.document)) return input;
  const { html, text } = await renderTeamDocument(teamId, input.document);
  if (!hasWellFormedMergeTokens(html)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "A merge field is malformed." });
  }
  return { ...input, html, text };
}
