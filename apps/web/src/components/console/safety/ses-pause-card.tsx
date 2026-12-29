"use client";

import { useMutation } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useId, useState } from "react";
import { Modal } from "@/components/modal";
import { ConfirmKeycap, ModalFooter } from "@/components/modal-footer";
import { BtnSpinner } from "@/components/spinner";
import { toast } from "@/components/toast";
import { formatDate } from "@/lib/format";
import { useTRPC } from "@/lib/trpc";
import { CancelButton } from "../teams/hold-dialogs";
import { CardHead } from "./parts";

/** The review page's notice that SES itself stopped the team, and the way to lift it. */
export function SesPauseCard({
  team,
  onChanged,
}: {
  team: { id: string; name: string; sesPauses: { region: string; pausedAt: Date }[] };
  onChanged: () => void;
}) {
  const t = useTranslations("console.safety.review.sesPause");
  const common = useTranslations("console.common");
  const teamsT = useTranslations("console.teams");
  const locale = useLocale();
  const trpc = useTRPC();
  const resume = useMutation(trpc.console.teams.resumeSes.mutationOptions());
  const id = useId();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const valid = reason.trim() !== "";

  function submit() {
    if (resume.isPending || !valid) return;
    resume.mutate(
      { id: team.id, reason: reason.trim() },
      {
        onSuccess: ({ held, failed }) => {
          if (held.length > 0) toast(t("held", { regions: held.join(", ") }), "danger");
          else if (failed.length > 0) toast(t("failed", { regions: failed.join(", ") }), "danger");
          else toast(t("toast", { team: team.name }));
          setOpen(false);
          onChanged();
        },
        onError: (error) => toast(teamsT("toast.error", { message: error.message }), "danger"),
      },
    );
  }

  return (
    <div className="ms-card" style={{ padding: 20, marginBottom: 16 }}>
      <div style={{ display: "flex", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
        <div style={{ flex: 1, minWidth: 240 }}>
          <CardHead
            flush
            title={t("title")}
            subtitle={team.sesPauses
              .map((p) => t("since", { region: p.region, date: formatDate(p.pausedAt, locale) }))
              .join(" ")}
          />
        </div>
        <button
          type="button"
          className="ms-btn ms-btn-secondary"
          onClick={() => {
            setReason("");
            setOpen(true);
          }}
        >
          {t("action")}
        </button>
      </div>
      {open ? (
        <Modal
          open
          onClose={() => setOpen(false)}
          onConfirm={submit}
          title={t("dialog.title", { team: team.name })}
        >
          <form
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            <p style={{ margin: "6px 0 16px", color: "var(--ms-muted)", fontSize: 13.5 }}>
              {t("dialog.lead")}
            </p>
            <div className="ms-field" style={{ marginBottom: 14 }}>
              <label htmlFor={`${id}-reason`}>{common("reason")}</label>
              <textarea
                id={`${id}-reason`}
                className="ms-input"
                style={{ width: "100%", minHeight: 72, resize: "vertical" }}
                maxLength={500}
                required
                disabled={resume.isPending}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
              />
            </div>
            <ModalFooter>
              <CancelButton onClose={() => setOpen(false)} />
              <button
                type="submit"
                className="ms-btn ms-btn-primary"
                disabled={resume.isPending || !valid}
              >
                <BtnSpinner on={resume.isPending} />
                {t("dialog.confirm")} <ConfirmKeycap />
              </button>
            </ModalFooter>
          </form>
        </Modal>
      ) : null}
    </div>
  );
}
