"use client";

import {
  PAUSE_BOUNCE_RATE,
  TEAM_PAUSE_BOUNCE_RATES,
  WARN_BOUNCE_RATE,
} from "@millionsend/core/deliverability";
import { useMutation } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useId, useState } from "react";
import { Modal } from "@/components/modal";
import { ConfirmKeycap, ModalFooter } from "@/components/modal-footer";
import { BtnSpinner } from "@/components/spinner";
import { toast } from "@/components/toast";
import { useTRPC } from "@/lib/trpc";
import { CancelButton } from "../teams/hold-dialogs";
import { CardHead } from "./parts";

type Line = (typeof TEAM_PAUSE_BOUNCE_RATES)[number] | null;

/** The review page's control for a team's own hard-bounce pause line. */
export function BouncePauseCard({
  team,
  onChanged,
}: {
  team: { id: string; name: string; bouncePauseRate: number | null };
  onChanged: () => void;
}) {
  const t = useTranslations("console.safety.review.bouncePause");
  const common = useTranslations("console.common");
  const teamsT = useTranslations("console.teams");
  const locale = useLocale();
  const pct = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 });
  const trpc = useTRPC();
  const save = useMutation(trpc.console.monitor.setBouncePauseRate.mutationOptions());
  const id = useId();
  const [open, setOpen] = useState(false);
  const [line, setLine] = useState<Line>(null);
  const [reason, setReason] = useState("");
  const current = team.bouncePauseRate === PAUSE_BOUNCE_RATE ? null : team.bouncePauseRate;
  const valid = reason.trim() !== "" && line !== current;

  function submit() {
    if (save.isPending || !valid) return;
    save.mutate(
      { teamId: team.id, rate: line, reason: reason.trim() },
      {
        onSuccess: () => {
          toast(t("toast", { team: team.name, line: pct.format(line ?? PAUSE_BOUNCE_RATE) }));
          setOpen(false);
          onChanged();
        },
        onError: (error) => toast(teamsT("toast.error", { message: error.message }), "danger"),
      },
    );
  }

  const options: { value: Line; label: string }[] = [
    { value: null, label: t("default", { line: pct.format(PAUSE_BOUNCE_RATE) }) },
    ...TEAM_PAUSE_BOUNCE_RATES.map((value) => ({ value, label: pct.format(value) })),
  ];

  return (
    <div className="ms-card" style={{ padding: 20, marginBottom: 16 }}>
      <div style={{ display: "flex", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
        <div style={{ flex: 1, minWidth: 240 }}>
          <CardHead
            flush
            title={t("title")}
            subtitle={
              current === null
                ? t("atDefault", { line: pct.format(PAUSE_BOUNCE_RATE) })
                : t("raised", { line: pct.format(current), default: pct.format(PAUSE_BOUNCE_RATE) })
            }
          />
        </div>
        <button
          type="button"
          className="ms-btn ms-btn-secondary"
          onClick={() => {
            setLine((current as Line) ?? null);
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
              {t("dialog.lead", {
                warn: pct.format(WARN_BOUNCE_RATE),
                max: pct.format(Math.max(...TEAM_PAUSE_BOUNCE_RATES)),
              })}
            </p>
            <fieldset className="ms-field" style={{ border: 0, padding: 0, margin: "0 0 14px" }}>
              <legend>{t("dialog.line")}</legend>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {options.map((option) => (
                  <label key={String(option.value)} className="ms-radio-card">
                    <input
                      type="radio"
                      name={`${id}-line`}
                      checked={line === option.value}
                      disabled={save.isPending}
                      onChange={() => setLine(option.value)}
                    />
                    <span>{option.label}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="ms-field" style={{ marginBottom: 14 }}>
              <label htmlFor={`${id}-reason`}>{common("reason")}</label>
              <textarea
                id={`${id}-reason`}
                className="ms-input"
                style={{ width: "100%", minHeight: 72, resize: "vertical" }}
                maxLength={500}
                required
                disabled={save.isPending}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
              />
            </div>
            <ModalFooter>
              <CancelButton onClose={() => setOpen(false)} />
              <button
                type="submit"
                className="ms-btn ms-btn-primary"
                disabled={save.isPending || !valid}
              >
                <BtnSpinner on={save.isPending} />
                {t("dialog.confirm")} <ConfirmKeycap />
              </button>
            </ModalFooter>
          </form>
        </Modal>
      ) : null}
    </div>
  );
}
