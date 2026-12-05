import { groupModels, type ModelOption } from "../lib/modelOptions";
import type { PickerVariant } from "../lib/picker";
import { PickerOptionItem, PickerPopover } from "./PickerPopover";
import { ProviderIcon } from "./ProviderIcon";

interface ModelPickerProps {
  models: ModelOption[];
  current?: ModelOption;
  value: string;
  defaultLabel: string;
  label: string;
  onChange: (value: string) => void;
  className?: string;
  variant?: PickerVariant;
}

export function ModelPicker({
  models,
  current,
  value,
  defaultLabel,
  label,
  onChange,
  className = "",
  variant = "field",
}: ModelPickerProps) {
  const selected = models.find((model) => model.fullId === value) ?? current;
  const hidden = !!value && !models.some((model) => model.fullId === value);
  const displayLabel = value ? selected?.name ?? value : defaultLabel;

  return (
    <PickerPopover
      label={label}
      valueLabel={displayLabel}
      title={hidden ? selected?.name ?? value : selected?.fullId ?? label}
      variant={variant}
      className={className}
      menuMinWidth={260}
      triggerContent={
        <>
          {!!value && (
            <ProviderIcon
              provider={selected?.provider ?? value.split("/")[0]}
            />
          )}
          <span className="min-w-0 flex-1 truncate">{displayLabel}</span>
        </>
      }
    >
      {({ close }) => {
        const renderOption = (id: string, name: string) => (
          <PickerOptionItem
            key={id}
            selected={id === value}
            label={name}
            title={id || undefined}
            onSelect={() => {
              close();
              if (id !== value) onChange(id);
            }}
          />
        );

        return (
          <>
            {renderOption("", defaultLabel)}
            {Array.from(groupModels(models), ([provider, items]) => (
              <div
                key={provider}
                role="group"
                aria-label={items[0].providerName}
                className="mt-1 border-t border-[var(--border)] pt-1"
              >
                <div
                  aria-hidden
                  className="flex items-center gap-2 px-2 py-1 text-[11px] font-medium text-[var(--fg-3)]"
                >
                  <ProviderIcon provider={provider} />
                  <span className="truncate">{items[0].providerName}</span>
                </div>
                {items.map((model) => renderOption(model.fullId, model.name))}
              </div>
            ))}
            {models.length === 0 && (
              <p className="px-2 py-1.5 text-[var(--fg-3)]">暂无可用模型</p>
            )}
          </>
        );
      }}
    </PickerPopover>
  );
}
