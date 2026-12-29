"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { Breakable } from "@/components/breakable";
import { confirmDialog } from "@/components/confirm-dialog";
import { LeadCell } from "@/components/lead-cell";
import { Modal } from "@/components/modal";
import { RelativeTime } from "@/components/relative-time";
import { Skeleton } from "@/components/skeleton";
import { mutedDash, Table } from "@/components/table";
import { toast } from "@/components/toast";
import { Tooltip } from "@/components/tooltip";
import { Truncated } from "@/components/truncated";
import { useTRPC } from "@/lib/trpc";
import { StateCard } from "../../emails/list-parts";
import { approvalReasonList, confirmDiscard, type InboxDetail, TrustTile } from "../parts";
import { ReleaseButton } from "../release-dialog";
import { DraftCard } from "./thread-pane";

const heading: React.CSSProperties = { margin: "0 0 10px" };

/** What waits for a person: sends held for approval, then mail held in quarantine. */
export function ReviewTab({ inbox }: { inbox: InboxDetail }) {
  const t = useTranslations("inboxes");
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const drafts = useQuery(trpc.inboxes.drafts.list.queryOptions({ inboxId: inbox.id, limit: 100 }));
  const held = useQuery(
    trpc.inboxes.quarantine.list.queryOptions({ inboxId: inbox.id, limit: 100 }),
  );
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: trpc.inboxes.pathKey() });
  };
  const fail = (error: { message: string }) => toast(error.message, "danger");
  const approve = useMutation(
    trpc.inboxes.drafts.approve.mutationOptions({
      onSuccess: (result) => {
        toast(result.kind === "sent" ? t("compose.sent") : t("compose.drafted"));
        refresh();
      },
      onError: fail,
    }),
  );
  const reject = useMutation(
    trpc.inboxes.drafts.reject.mutationOptions({ onSuccess: refresh, onError: fail }),
  );
  // Without the row mutations' callbacks: a bulk run toasts and refreshes once, at its end.
  const bulkApprove = useMutation(trpc.inboxes.drafts.approve.mutationOptions());
  const bulkReject = useMutation(trpc.inboxes.drafts.reject.mutationOptions());
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const busy = approve.isPending || reject.isPending || bulkBusy;

  const pending = (drafts.data?.items ?? []).filter((d) => d.status === "pending_approval");
  // Approved or discarded, a draft leaves the list, which closes its dialog.
  const [openId, setOpenId] = useState<string | null>(null);
  const opened = pending.find((draft) => draft.id === openId);
  const closeDraft = useCallback(async () => {
    const editing = document.querySelector("[data-draft-editing]");
    if (editing) {
      const ok = await confirmDialog({
        message: t("draft.closeEditing"),
        confirmLabel: t("close"),
        danger: true,
        local: true,
      });
      if (!ok) {
        editing.querySelector<HTMLElement>('[contenteditable="true"]')?.focus();
        return;
      }
    }
    setOpenId(null);
  }, [t]);
  const opener = useRef<HTMLElement | null>(null);
  const isOpen = opened !== undefined;
  // Focus goes back to the subject, or to this tab once its row is gone.
  useEffect(() => {
    const subject = opener.current;
    if (isOpen || !subject) return;
    opener.current = null;
    (subject.isConnected
      ? subject
      : document.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
    )?.focus();
  }, [isOpen]);

  if (drafts.isPending || held.isPending) return <Skeleton width="50%" height={14} />;
  const quarantined = held.data?.items ?? [];
  // A refresh can drop a selected draft; only what is still pending counts.
  const chosen = pending.filter((draft) => selected.has(draft.id));
  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  // One draft at a time through the same procedures as the row buttons, so
  // each goes through every server check; one toast sums them up.
  const runBulk = async (action: "approve" | "reject") => {
    if (bulkBusy || chosen.length === 0) return;
    if (action === "reject" && !(await confirmDiscard(t, chosen.length))) return;
    setBulkBusy(true);
    const tally = { sent: 0, draft: 0, discarded: 0, failed: 0 };
    let firstError: string | undefined;
    for (const draft of chosen) {
      const ref = { inboxId: inbox.id, draftId: draft.id };
      try {
        if (action === "approve") tally[(await bulkApprove.mutateAsync(ref)).kind] += 1;
        else {
          await bulkReject.mutateAsync(ref);
          tally.discarded += 1;
        }
      } catch (error) {
        tally.failed += 1;
        firstError ??= (error as { message?: string }).message;
      }
    }
    setBulkBusy(false);
    setSelected(new Set());
    refresh();
    const summary = (["sent", "draft", "discarded", "failed"] as const)
      .filter((key) => tally[key] > 0)
      .map((key) => t(`review.bulk.${key}`, { count: tally[key] }))
      .join(" · ");
    toast(
      firstError ? `${summary} — ${firstError}` : summary,
      tally.failed > 0 ? "danger" : "success",
    );
  };
  if (pending.length === 0 && quarantined.length === 0) {
    return <StateCard headline={t("review.empty")} />;
  }

  return (
    // minmax(0, 1fr): an auto track would grow to a list's one-line width and
    // push the page past a phone's viewport, where the list should scroll.
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 26 }}>
      {pending.length > 0 ? (
        <section>
          <h2 className="ms-microlabel" style={heading}>
            {t("review.drafts")}
          </h2>
          <Table gutter={28}>
            <thead>
              <tr>
                <th className="ms-check-cell">
                  <input
                    type="checkbox"
                    className="ms-checkbox"
                    aria-label={t("review.bulk.selectAll")}
                    disabled={busy}
                    checked={chosen.length === pending.length}
                    ref={(el) => {
                      if (el)
                        el.indeterminate = chosen.length > 0 && chosen.length < pending.length;
                    }}
                    onChange={() =>
                      setSelected(
                        chosen.length > 0 ? new Set() : new Set(pending.map((draft) => draft.id)),
                      )
                    }
                  />
                </th>
                <th style={{ width: "26%" }}>{t("review.to")}</th>
                <th style={{ width: "34%" }}>{t("review.subject")}</th>
                <th style={{ width: "22%" }}>{t("review.reasons")}</th>
                <th className="right" />
              </tr>
            </thead>
            <tbody>
              {pending.map((draft) => (
                <tr key={draft.id} className={selected.has(draft.id) ? "row-selected" : undefined}>
                  <td className="ms-check-cell">
                    <input
                      type="checkbox"
                      className="ms-checkbox"
                      aria-label={t("review.bulk.selectRow", { to: draft.to?.[0] ?? "" })}
                      disabled={busy}
                      checked={selected.has(draft.id)}
                      onChange={() => toggle(draft.id)}
                    />
                  </td>
                  <LeadCell value={draft.to?.[0] ?? ""} more={draft.to?.slice(1) ?? []} mono />
                  <LeadCell
                    value={draft.subject ?? t("noSubject")}
                    {...(draft.thread_id
                      ? { href: `/inboxes/${inbox.id}?thread=${draft.thread_id}` }
                      : {
                          onOpen: (event) => {
                            opener.current = event.currentTarget;
                            setOpenId(draft.id);
                          },
                        })}
                    tail={draft.snippet}
                  />
                  <td style={{ fontSize: 12.5, whiteSpace: "normal", minWidth: 200 }}>
                    {approvalReasonList(t, draft.approval_reasons, draft.answered_from).map(
                      (line) => (
                        <div key={line}>
                          <Breakable text={line} />
                        </div>
                      ),
                    )}
                  </td>
                  <td className="right" style={{ whiteSpace: "nowrap" }}>
                    <span style={{ display: "inline-flex", gap: 6 }}>
                      <button
                        type="button"
                        className="ms-btn ms-btn-destructive"
                        disabled={busy}
                        onClick={async () => {
                          if (await confirmDiscard(t, 1)) {
                            reject.mutate({ inboxId: inbox.id, draftId: draft.id });
                          }
                        }}
                      >
                        {t("draft.discard")}
                      </button>
                      <button
                        type="button"
                        className="ms-btn ms-btn-primary"
                        disabled={busy}
                        onClick={() => approve.mutate({ inboxId: inbox.id, draftId: draft.id })}
                      >
                        {t("draft.approve")}
                      </button>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
          {chosen.length > 0 ? (
            <div className="ms-bulk-bar" role="toolbar" aria-label={t("review.drafts")}>
              <span className="ms-bulk-count">
                {t("review.bulk.selected", { count: chosen.length })}
              </span>
              <button
                type="button"
                className="ms-menu-trigger-bare"
                aria-label={t("review.bulk.clear")}
                disabled={bulkBusy}
                onClick={() => setSelected(new Set())}
              >
                ✕
              </button>
              <span className="ms-bulk-sep" aria-hidden="true" />
              <button
                type="button"
                className="ms-btn ms-btn-destructive"
                disabled={busy}
                onClick={() => void runBulk("reject")}
              >
                {t("review.bulk.discard", { count: chosen.length })}
              </button>
              <button
                type="button"
                className="ms-btn ms-btn-primary"
                disabled={busy}
                onClick={() => void runBulk("approve")}
              >
                {t("review.bulk.approve", { count: chosen.length })}
              </button>
            </div>
          ) : null}
          <Modal
            open={isOpen}
            onClose={closeDraft}
            size="wide"
            title={opened?.subject ?? t("noSubject")}
          >
            {opened ? (
              <div style={{ padding: "12px 0 28px" }}>
                <DraftCard
                  key={opened.id}
                  inboxId={inbox.id}
                  draftId={opened.id}
                  reasons={opened.approval_reasons}
                  onChange={refresh}
                  envelope
                />
              </div>
            ) : null}
          </Modal>
        </section>
      ) : null}

      {quarantined.length > 0 ? (
        <section>
          <h2 className="ms-microlabel" style={heading}>
            {t("review.quarantine")}
          </h2>
          <Table>
            <thead>
              <tr>
                <th style={{ width: "26%" }}>{t("received.col.from")}</th>
                <th style={{ width: "28%" }}>{t("review.subject")}</th>
                <th style={{ width: "16%" }}>{t("review.reason")}</th>
                {inbox.kind === "agent" ? <th className="right">{t("review.scores")}</th> : null}
                <th className="right">{t("received.col.received")}</th>
                <th className="right" />
              </tr>
            </thead>
            <tbody>
              {quarantined.map((item) => (
                <tr key={item.id}>
                  <LeadCell tile={<TrustTile trust={item.sender_trust} />} value={item.from} mono />
                  <LeadCell
                    value={item.subject ?? t("noSubject")}
                    href={`/inboxes/received/${item.id}`}
                  />
                  <td className="ms-cell-fill" style={{ fontSize: 12.5 }}>
                    {item.virus_signature ? (
                      // The signature shows on hover even when the reason is whole.
                      <Tooltip
                        inline
                        triggerClassName="ms-truncate-host"
                        text={`${t(`qr.${item.quarantine_reason}`)}\n${item.virus_signature}`}
                      >
                        <span className="ms-truncate">{t(`qr.${item.quarantine_reason}`)}</span>
                      </Tooltip>
                    ) : (
                      <Truncated text={t(`qr.${item.quarantine_reason}`)} />
                    )}
                  </td>
                  {inbox.kind === "agent" ? (
                    <td className="right ms-mono">
                      {item.injection_score === null && item.phishing_score === null ? (
                        mutedDash
                      ) : (
                        // The figures alone, named on hover: the labels would squeeze From and Subject.
                        <Tooltip
                          inline
                          text={t("review.scoreLine", {
                            injection: item.injection_score ?? "–",
                            phishing: item.phishing_score ?? "–",
                          })}
                        >
                          {`${item.injection_score ?? "–"} · ${item.phishing_score ?? "–"}`}
                        </Tooltip>
                      )}
                    </td>
                  ) : null}
                  <td className="right" style={{ whiteSpace: "nowrap" }}>
                    <RelativeTime date={item.received_at} />
                  </td>
                  <td className="right" style={{ whiteSpace: "nowrap" }}>
                    <ReleaseButton
                      kind={inbox.kind}
                      target={{ inboxId: inbox.id, emailId: item.id }}
                      disabled={inbox.expired}
                      onChange={refresh}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        </section>
      ) : null}
    </div>
  );
}
