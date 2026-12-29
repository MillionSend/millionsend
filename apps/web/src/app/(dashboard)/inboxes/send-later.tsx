"use client";

import { useLocale, useTranslations } from "next-intl";
import { useId, useRef, useState } from "react";
import { ClockIcon } from "@/components/icons/mail-icons";
import { Modal } from "@/components/modal";
import { ConfirmKeycap, ModalFooter } from "@/components/modal-footer";
import { PopoverMenu } from "@/components/popover-menu";
import { Tooltip } from "@/components/tooltip";
import { formatDayTime } from "@/lib/format";
import { laterMornings, laterProblem, latestLater, localInputValue } from "@/lib/send-later";
import { useTheme } from "@/lib/use-theme";

/**
 * The clock button beside Send: two mornings, or a time of the sender's own,
 * all in their local time. The shared domain can't schedule, so leave it out there.
 */
export function SendLater({ disabled, onPick }: { disabled: boolean; onPick: (at: Date) => void }) {
  const t = useTranslations("inboxes");
  const common = useTranslations("common");
  const locale = useLocale();
  const theme = useTheme();
  const inputId = useId();
  const buttonRef = useRef<HTMLSpanElement>(null);
  const [picking, setPicking] = useState(false);
  const [value, setValue] = useState("");
  const [problem, setProblem] = useState<ReturnType<typeof laterProblem>>(null);

  // Read again as the menu opens: a composer can stay open past the mornings it first named.
  const [now, setNow] = useState(() => new Date());
  const { tomorrow, monday } = laterMornings(now);
  const pickTime = (at: Date) => {
    setValue(localInputValue(at));
    setProblem(laterProblem(at, new Date()));
    setPicking(true);
  };
  const preset = (label: string, at: Date) => {
    const time = formatDayTime(at, locale);
    return {
      label,
      // The trailing text is hidden from a screen reader, which reads the title.
      trailing: time,
      title: time,
      // The menu itself may have stayed open past it: the dialog then says so.
      onSelect: () => (laterProblem(at, new Date()) ? pickTime(at) : onPick(at)),
    };
  };
  const close = () => {
    setPicking(false);
    buttonRef.current?.querySelector("button")?.focus();
  };
  const schedule = () => {
    if (value === "") return;
    const at = new Date(value);
    // Asked again here: the dialog may have stayed open past the time in it.
    const found = laterProblem(at, new Date());
    setProblem(found);
    if (found) return;
    close();
    onPick(at);
  };

  return (
    <>
      {/* A new key drops the hover state: a button that goes away focused sends no blur. */}
      <Tooltip key={disabled ? "off" : "on"} inline focusableChild text={t("compose.later")}>
        {disabled ? (
          <button
            type="button"
            className="ms-btn ms-btn-icon"
            aria-label={t("compose.later")}
            disabled
          >
            <ClockIcon />
          </button>
        ) : (
          // biome-ignore lint/a11y/noStaticElementInteractions: routes focus for the button inside, not a control
          // biome-ignore lint/a11y/useKeyWithClickEvents: a key press reaches the button already focused
          <span
            ref={buttonRef}
            style={{ display: "inline-flex" }}
            // The tooltip closes as focus moves from the button into its menu.
            // Safari never focuses a clicked button, and React bubbles the menu's
            // own focus here through its portal, which would open the tooltip again.
            // preventScroll: a scroll closes the menu.
            onClick={(event) => {
              setNow(new Date());
              event.currentTarget.querySelector("button")?.focus({ preventScroll: true });
            }}
            onFocus={(event) => {
              if (!event.currentTarget.contains(event.target)) event.stopPropagation();
            }}
          >
            <PopoverMenu
              boxed
              ariaLabel={t("compose.later")}
              triggerGlyph={<ClockIcon />}
              items={[
                preset(t("compose.tomorrow"), tomorrow),
                ...(monday ? [preset(t("compose.monday"), monday)] : []),
                null,
                { label: t("compose.pickTime"), onSelect: () => pickTime(tomorrow) },
              ]}
            />
          </span>
        )}
      </Tooltip>
      <Modal open={picking} onClose={close} onConfirm={schedule} title={t("compose.later")}>
        <form
          // The inline error says what is wrong, not the browser's own bubble.
          noValidate
          style={{ marginTop: 12 }}
          onSubmit={(event) => {
            event.preventDefault();
            // React bubbles it through the portal to the form around the button, which sends now.
            event.stopPropagation();
            schedule();
          }}
        >
          <div className="ms-field">
            <label htmlFor={inputId}>{t("compose.laterAt")}</label>
            <input
              id={inputId}
              type="datetime-local"
              className="ms-input"
              // The browser draws the calendar and its glyph, dark on dark otherwise.
              style={{ width: "100%", colorScheme: theme }}
              value={value}
              min={localInputValue(now)}
              max={localInputValue(latestLater(now))}
              aria-invalid={problem !== null}
              aria-describedby={`${inputId}-problem`}
              onChange={(event) => {
                const next = event.target.value;
                setValue(next);
                setProblem(next === "" ? null : laterProblem(new Date(next), new Date()));
              }}
            />
            <div
              id={`${inputId}-problem`}
              role="alert"
              className={problem ? "ms-field-error" : undefined}
            >
              {problem ? t(`compose.${problem}`) : null}
            </div>
          </div>
          <ModalFooter>
            <button type="button" className="ms-btn ms-btn-secondary" onClick={close}>
              {common("cancel")} <span className="ms-keycap">Esc</span>
            </button>
            <button type="submit" className="ms-btn ms-btn-primary" disabled={value === ""}>
              {t("compose.schedule")} <ConfirmKeycap />
            </button>
          </ModalFooter>
        </form>
      </Modal>
    </>
  );
}
