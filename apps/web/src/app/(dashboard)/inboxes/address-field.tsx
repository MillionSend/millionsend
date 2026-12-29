"use client";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { type ReactNode, useEffect } from "react";
import { ChipMultiSelect } from "@/components/chip-multi-select";
import { badAddresses, splitAddresses } from "@/lib/email-input";
import { useTRPC } from "@/lib/trpc";

/** Whom an inbox writes to changes slowly, and a send refreshes it. */
const ADDRESSES_STALE_MS = 5 * 60_000;

/**
 * One recipient field of a composer: a chip per address, suggesting teammates
 * and whom the inbox had mail with. An entry that is no address stays in
 * `value`, named under the field, so hold the send while badAddresses finds any.
 */
export function AddressField({
  id,
  name,
  inboxId,
  value,
  onChange,
  disabled = false,
  action,
}: {
  id: string;
  name: "to" | "cc" | "bcc";
  /** Whose correspondents to suggest; mail that reached no inbox has none. */
  inboxId: string | undefined;
  value: string[];
  onChange: (value: string[]) => void;
  disabled?: boolean;
  /** Sits at the right of the label, such as CopyLink. */
  action?: ReactNode;
}) {
  const t = useTranslations("inboxes");
  const trpc = useTRPC();
  const known = useQuery(
    trpc.inboxes.addresses.queryOptions(
      { id: inboxId ?? "" },
      { staleTime: ADDRESSES_STALE_MS, enabled: inboxId !== undefined },
    ),
  );
  const bad = badAddresses(value);
  return (
    // minWidth: in a composer's grid a long address would widen the whole form.
    <div className="ms-field" style={{ minWidth: 0 }}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "baseline",
          gap: 12,
        }}
      >
        <label htmlFor={id}>{t(`compose.${name}`)}</label>
        {action}
      </div>
      <ChipMultiSelect
        id={id}
        value={value}
        onChange={onChange}
        options={(known.data ?? []).map((address) => ({ value: address, label: address }))}
        onCreate={splitAddresses}
        placeholder={t("compose.addAddress")}
        ariaLabel={t(`compose.${name}`)}
        removeLabel={(address) => t("compose.removeAddress", { address })}
        disabled={disabled}
      />
      {bad.length > 0 ? (
        <div
          role="alert"
          className="ms-field-error"
          style={{ margin: "6px 0 0", overflowWrap: "anywhere" }}
        >
          {bad.map((address) => (
            <div key={address}>{t("compose.badAddress", { address })}</div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Opens CopyFields, which takes focus as this link gives way to it. */
export function CopyLink({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  const t = useTranslations("inboxes");
  return (
    <button
      type="button"
      className="ms-link"
      style={{
        font: "inherit",
        fontSize: "var(--ms-fs-label)",
        background: "none",
        border: 0,
        padding: 0,
        cursor: "pointer",
      }}
      disabled={disabled}
      // Focus leaving a field adds the address typed in it, which can move this
      // link before the click lands: focus moves with the click instead.
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
    >
      {t("compose.ccBcc")}
    </button>
  );
}

/** The Cc and Bcc fields, together. */
export function CopyFields({
  idPrefix,
  inboxId,
  cc,
  bcc,
  onCc,
  onBcc,
  disabled = false,
}: {
  idPrefix: string;
  inboxId: string;
  cc: string[];
  bcc: string[];
  onCc: (value: string[]) => void;
  onBcc: (value: string[]) => void;
  disabled?: boolean;
}) {
  const ccId = `${idPrefix}-cc`;
  // Empty as they appear, they were opened by hand; a restored draft brings its own addresses.
  // biome-ignore lint/correctness/useExhaustiveDependencies: decided once, as the fields appear
  useEffect(() => {
    if (cc.length + bcc.length === 0) document.getElementById(ccId)?.focus();
  }, []);
  return (
    <>
      <AddressField
        id={ccId}
        name="cc"
        inboxId={inboxId}
        value={cc}
        onChange={onCc}
        disabled={disabled}
      />
      <AddressField
        id={`${idPrefix}-bcc`}
        name="bcc"
        inboxId={inboxId}
        value={bcc}
        onChange={onBcc}
        disabled={disabled}
      />
    </>
  );
}
