import type { ReactNode } from "react";
import { Shield } from "lucide-react";
import type { ApprovalMode } from "@marisa/shared";
import type { PickerVariant } from "../lib/picker";
import { PickerOptionItem, PickerPopover } from "./PickerPopover";

export interface PickerOption<T extends string = string> {
  value: T;
  label: string;
  title?: string;
  icon?: ReactNode;
  triggerClassName?: string;
}

export interface OptionPickerProps<T extends string> {
  options: readonly PickerOption<T>[];
  value: T;
  label: string;
  onChange: (value: T) => void;
  variant?: PickerVariant;
  className?: string;
  menuMinWidth?: number;
  disabled?: boolean;
  title?: string;
}

export function OptionPicker<T extends string>({
  options,
  value,
  label,
  onChange,
  variant = "field",
  className = "",
  menuMinWidth = 140,
  disabled = false,
  title,
}: OptionPickerProps<T>) {
  const selected = options.find((option) => option.value === value);
  const selectedLabel = selected?.label ?? value;

  return (
    <PickerPopover
      label={label}
      valueLabel={selectedLabel}
      title={title ?? selected?.title ?? label}
      variant={variant}
      className={className}
      toneClassName={variant === "composer" ? selected?.triggerClassName : undefined}
      menuMinWidth={menuMinWidth}
      disabled={disabled}
      triggerContent={
        <>
          {selected?.icon}
          <span className="min-w-0 flex-1 truncate">{selectedLabel}</span>
        </>
      }
    >
      {({ close }) =>
        options.map((option) => (
          <PickerOptionItem
            key={option.value}
            selected={option.value === value}
            label={option.label}
            title={option.title}
            icon={option.icon}
            onSelect={() => {
              close();
              if (option.value !== value) onChange(option.value);
            }}
          />
        ))
      }
    </PickerPopover>
  );
}

const COMPOSER_APPROVAL_OPTIONS: readonly PickerOption<ApprovalMode>[] = [
  {
    value: "smart",
    label: "智能审批",
    icon: (
      <Shield
        aria-hidden
        className="h-3.5 w-3.5 shrink-0 text-[var(--warning-text)]"
      />
    ),
    triggerClassName: "text-[var(--warning-text)]",
  },
  {
    value: "auto",
    label: "自动执行",
    icon: (
      <Shield
        aria-hidden
        className="h-3.5 w-3.5 shrink-0 text-[var(--success-text)]"
      />
    ),
    triggerClassName: "text-[var(--success-text)]",
  },
  {
    value: "ask",
    label: "人工审批",
    icon: (
      <Shield aria-hidden className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
    ),
  },
];

const FIELD_APPROVAL_OPTIONS: readonly PickerOption<ApprovalMode>[] = [
  {
    value: "smart",
    label: "模型智能审批",
    icon: (
      <Shield
        aria-hidden
        className="h-3.5 w-3.5 shrink-0 text-[var(--warning-text)]"
      />
    ),
  },
  {
    value: "auto",
    label: "自动执行",
    icon: (
      <Shield
        aria-hidden
        className="h-3.5 w-3.5 shrink-0 text-[var(--success-text)]"
      />
    ),
  },
  {
    value: "ask",
    label: "人工审批",
    icon: (
      <Shield aria-hidden className="h-3.5 w-3.5 shrink-0 text-[var(--fg-3)]" />
    ),
  },
];

export interface ApprovalModePickerProps {
  minimum?: ApprovalMode;
  value: ApprovalMode;
  onChange: (value: ApprovalMode) => void;
  label?: string;
  variant?: PickerVariant;
  className?: string;
  disabled?: boolean;
}

export function ApprovalModePicker({
  value,
  minimum = "auto",
  onChange,
  label = "审批规则",
  variant = "field",
  className = "",
  disabled = false,
}: ApprovalModePickerProps) {
  const options = variant === "composer" ? COMPOSER_APPROVAL_OPTIONS : FIELD_APPROVAL_OPTIONS;
  const allowed = options.filter(({ value }) =>
    minimum === "auto" || value === "ask" || value === minimum
  );
  return (
    <OptionPicker
      options={allowed}
      value={value}
      label={label}
      onChange={onChange}
      variant={variant}
      className={className}
      menuMinWidth={variant === "composer" ? 144 : 168}
      disabled={disabled || allowed.length === 1}
    />
  );
}
