"use client";

import { useMutation } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { DraftBanner } from "@/components/draft-banner";
import { MessageEditor } from "@/components/maily-editor/lazy";
import { ConfirmKeycap } from "@/components/modal-footer";
import { BtnSpinner } from "@/components/spinner";
import { toast } from "@/components/toast";
import { Tooltip } from "@/components/tooltip";
import { htmlToText } from "@/lib/html";
import { useTRPC } from "@/lib/trpc";
import { useLocalDraft } from "@/lib/use-local-draft";
import {
  AttachmentPicker,
  FromLine,
  type InboxDetail,
  type ReplyFromMode,
  replyAllAdds,
  type ThreadMessage,
  useAttachedFiles,
} from "../parts";

/**
 * Answers `target` (see replyTarget). One instance per thread, since the pane
 * is keyed by thread: a half-written reply stays with the thread it was written in.
 */
export function ReplyComposer({
  inbox,
  threadId,
  target,
  onSent,
}: {
  inbox: InboxDetail;
  threadId: string;
  target: ThreadMessage;
  onSent: () => void;
}) {
  const t = useTranslations("inboxes");
  const trpc = useTRPC();
  const [html, setHtml] = useState("");
  // The editor reads its value on mount only: a new nonce reseeds it from html.
  const [nonce, setNonce] = useState(0);
  const reseed = (next: string) => {
    setHtml(next);
    setNonce((n) => n + 1);
  };
  // A send remounts the editor empty; focus goes into the new one, so the
  // keyboard keeps its place. A thread switch remounts this whole composer.
  const [sent, setSent] = useState(false);
  const [pick, setPick] = useState<ReplyFromMode | null>(null);
  const attached = useAttachedFiles();
  const [unreadable, setUnreadable] = useState(false);
  const draft = useLocalDraft({
    storageKey: `ms-draft:inbox-reply:${threadId}`,
    state: html,
    initialState: "",
  });
  const reply = useMutation(
    trpc.inboxes.reply.mutationOptions({
      onSuccess: (result) => {
        toast(result.kind === "sent" ? t("compose.sent") : t("compose.drafted"));
        draft.markSaved("");
        setSent(true);
        setPick(null);
        attached.clear();
        reseed("");
        onSent();
      },
    }),
  );
  const text = htmlToText(html);
  const pending = reply.isPending || attached.reading;
  const ready = text !== "" && !pending;
  const others = replyAllAdds(target, inbox);
  const send = (replyAll: boolean) => {
    if (!ready) return;
    setUnreadable(false);
    attached.read().then(
      (attachments) =>
        reply.mutate({
          inboxId: inbox.id,
          threadId,
          emailId: target.id,
          html,
          text,
          replyAll,
          ...(attachments ? { attachments } : {}),
          ...(pick ? { fromName: pick } : {}),
        }),
      () => setUnreadable(true),
    );
  };
  return (
    <div style={{ display: "grid", gap: 8 }}>
      <FromLine inbox={inbox} pick={pick} onPick={setPick} disabled={pending} />
      <div>
        <MessageEditor
          key={nonce}
          value={{ document: null, html }}
          compact={{
            placeholder: t("compose.replyPlaceholder"),
            ariaLabel: t("compose.message"),
            onSubmit: () => send(false),
            autoFocus: sent,
            disabled: pending,
          }}
          onChange={(change) => setHtml(change.html ?? "")}
        />
        {draft.recovered ? (
          <DraftBanner
            savedAt={draft.recovered.savedAt}
            onRestore={() => {
              const recovered = draft.recovered;
              if (!recovered) return;
              reseed(recovered.data);
              draft.acceptRecovered();
            }}
            onDiscard={draft.discardRecovered}
          />
        ) : null}
      </div>
      <AttachmentPicker attached={attached} disabled={pending} />
      {reply.error || unreadable ? (
        <div className="ms-field-error" style={{ margin: 0 }}>
          {unreadable ? t("compose.fileUnreadable") : reply.error?.message}
        </div>
      ) : null}
      <span style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
        {others.length > 0 ? (
          <Tooltip
            inline
            focusableChild
            text={t("compose.replyAllHint", { addresses: others.join(", ") })}
          >
            <button
              type="button"
              className="ms-btn ms-btn-secondary"
              disabled={!ready}
              onClick={() => send(true)}
            >
              {t("compose.replyAll")}
            </button>
          </Tooltip>
        ) : null}
        <button
          type="button"
          className="ms-btn ms-btn-primary"
          disabled={!ready}
          onClick={() => send(false)}
        >
          <BtnSpinner on={pending} />
          {t("detail.reply")} <ConfirmKeycap />
        </button>
      </span>
    </div>
  );
}
