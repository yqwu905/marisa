import { readFileSync } from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ModelPicker } from "../../components/ModelPicker";
import { ApprovalModePicker, OptionPicker } from "../../components/OptionPicker";
import {
  computePickerMenuPosition,
  effortLabel,
  getNextOptionIndex,
  resolveSelectedThinkingLevel,
} from "../picker";

const componentsDir = path.resolve(import.meta.dirname, "../../components");

describe("picker positioning and keyboard navigation helpers", () => {
  it("opens composer menus upwards when space above is available and clamps left within viewport", () => {
    const pos = computePickerMenuPosition({
      anchor: { left: 920, top: 680, bottom: 708, width: 88 },
      viewport: { width: 1000, height: 760 },
      variant: "composer",
      minMenuWidth: 144,
    });

    expect(pos.width).toBe("144px");
    expect(pos.top).toBe("auto");
    expect(pos.bottom).toBe("84px");
    expect(pos.left).toBe("848px");
    expect(pos.maxHeight).toBe("340px");
  });

  it("opens composer menus downwards only when above is cramped and below has more room", () => {
    const pos = computePickerMenuPosition({
      anchor: { left: 20, top: 40, bottom: 68, width: 96 },
      viewport: { width: 800, height: 500 },
      variant: "composer",
      minMenuWidth: 124,
    });

    expect(pos.top).toBe("72px");
    expect(pos.bottom).toBe("auto");
    expect(pos.left).toBe("20px");
  });

  it("never exceeds viewport bounds in very short windows", () => {
    const pos = computePickerMenuPosition({
      anchor: { left: 120, top: 70, bottom: 98, width: 100 },
      viewport: { width: 640, height: 160 },
      variant: "composer",
      minMenuWidth: 144,
    });

    const bottom = Number.parseFloat(pos.bottom);
    const maxHeight = Number.parseFloat(pos.maxHeight);
    const topEdge = 160 - bottom - maxHeight;

    expect(pos.top).toBe("auto");
    expect(maxHeight).toBe(58);
    expect(topEdge).toBeGreaterThanOrEqual(8);

    const ultraShort = computePickerMenuPosition({
      anchor: { left: 120, top: 5, bottom: 33, width: 100 },
      viewport: { width: 640, height: 38 },
      variant: "composer",
      minMenuWidth: 144,
    });
    const ultraTop = Number.parseFloat(ultraShort.top);
    const ultraMaxHeight = Number.parseFloat(ultraShort.maxHeight);
    expect(ultraShort.bottom).toBe("auto");
    expect(ultraTop).toBe(8);
    expect(ultraMaxHeight).toBe(22);
    expect(ultraTop + ultraMaxHeight).toBeLessThanOrEqual(38 - 8);
  });

  it("opens field menus downwards by default and flips upwards when near the bottom", () => {
    const normal = computePickerMenuPosition({
      anchor: { left: 240, top: 180, bottom: 212, width: 208 },
      viewport: { width: 1000, height: 760 },
      variant: "field",
      minMenuWidth: 168,
    });
    expect(normal.width).toBe("208px");
    expect(normal.top).toBe("216px");
    expect(normal.bottom).toBe("auto");

    const nearBottom = computePickerMenuPosition({
      anchor: { left: 240, top: 640, bottom: 672, width: 208 },
      viewport: { width: 1000, height: 760 },
      variant: "field",
      minMenuWidth: 168,
    });
    expect(nearBottom.top).toBe("auto");
    expect(nearBottom.bottom).toBe("124px");
  });

  it("handles keyboard focus traversal across options", () => {
    expect(getNextOptionIndex("ArrowDown", -1, 3)).toBe(0);
    expect(getNextOptionIndex("ArrowUp", -1, 3)).toBe(2);
    expect(getNextOptionIndex("ArrowDown", 1, 3)).toBe(2);
    expect(getNextOptionIndex("ArrowDown", 2, 3)).toBe(2);
    expect(getNextOptionIndex("ArrowUp", 1, 3)).toBe(0);
    expect(getNextOptionIndex("ArrowUp", 0, 3)).toBe(0);
    expect(getNextOptionIndex("Home", 2, 3)).toBe(0);
    expect(getNextOptionIndex("End", 0, 3)).toBe(2);
    expect(getNextOptionIndex("Enter", 0, 3)).toBeNull();
    expect(getNextOptionIndex("ArrowDown", 0, 0)).toBeNull();
  });

  it("formats effort labels and resolves fallback thinking levels", () => {
    expect(effortLabel("off")).toBe("Off");
    expect(effortLabel("minimal")).toBe("Minimal");
    expect(effortLabel("low")).toBe("Low");
    expect(effortLabel("medium")).toBe("Medium");
    expect(effortLabel("high")).toBe("High");
    expect(effortLabel("xhigh")).toBe("XHigh");
    expect(effortLabel("max")).toBe("Max");
    expect(effortLabel("custom")).toBe("custom");

    expect(resolveSelectedThinkingLevel(["off", "low", "high"], "high", "low")).toBe("high");
    expect(resolveSelectedThinkingLevel(["off", "low"], "high", "low")).toBe("low");
    expect(resolveSelectedThinkingLevel(["off"], "high", "medium")).toBe("off");
    expect(resolveSelectedThinkingLevel([], "high", "medium")).toBe("medium");
  });
});

describe("picker trigger accessibility, styling, and form safety", () => {
  it("exposes both field label and current selection in aria-label and preserves focus-visible styling", () => {
    const approvalHtml = renderToStaticMarkup(
      React.createElement(ApprovalModePicker, {
        variant: "composer",
        value: "auto",
        label: "审批规则",
        onChange: () => {},
      })
    );
    expect(approvalHtml).toContain('type="button"');
    expect(approvalHtml).toContain('aria-haspopup="listbox"');
    expect(approvalHtml).toContain('aria-expanded="false"');
    expect(approvalHtml).toContain('aria-label="审批规则: 自动执行"');
    expect(approvalHtml).toContain("focus-visible:ring-1");
    expect(approvalHtml).toContain("text-[var(--success-text)]");

    const effortHtml = renderToStaticMarkup(
      React.createElement(OptionPicker, {
        variant: "composer",
        options: [
          { value: "low", label: "Low" },
          { value: "high", label: "High" },
        ],
        value: "high",
        label: "Effort",
        onChange: () => {},
      })
    );
    expect(effortHtml).toContain('aria-label="Effort: High"');
    expect(effortHtml).toContain("focus-visible:ring-1");

    const modelHtml = renderToStaticMarkup(
      React.createElement(ModelPicker, {
        variant: "composer",
        models: [
          {
            fullId: "anthropic/claude-opus-4",
            provider: "anthropic",
            providerName: "Anthropic",
            id: "claude-opus-4",
            name: "Claude Opus 4",
            hasAuth: true,
          },
        ],
        value: "anthropic/claude-opus-4",
        defaultLabel: "默认模型",
        label: "切换会话模型",
        onChange: () => {},
      })
    );
    expect(modelHtml).toContain('aria-label="切换会话模型: Claude Opus 4"');
    expect(modelHtml).toContain("focus-visible:ring-1");
  });

  it("supports disabled state and avoids conflicting field font-size utilities", () => {
    const fieldHtml = renderToStaticMarkup(
      React.createElement(ApprovalModePicker, {
        value: "smart",
        label: "默认审批",
        className: "h-8 w-full text-[12px]",
        disabled: true,
        onChange: () => {},
      })
    );

    expect(fieldHtml).toContain('aria-label="默认审批: 模型智能审批"');
    expect(fieldHtml).toContain("disabled");
    expect(fieldHtml).toContain("text-[12px]");
    expect(fieldHtml).not.toContain("text-[12.5px]");
  });
});

describe("consistent custom picker usage for approval policy and model effort", () => {
  it("shares PickerPopover between ModelPicker and OptionPicker", () => {
    const modelPicker = readFileSync(path.join(componentsDir, "ModelPicker.tsx"), "utf8");
    const optionPicker = readFileSync(path.join(componentsDir, "OptionPicker.tsx"), "utf8");

    expect(modelPicker).toContain("PickerPopover");
    expect(modelPicker).toContain("PickerOptionItem");
    expect(optionPicker).toContain("PickerPopover");
    expect(optionPicker).toContain("PickerOptionItem");
  });

  it("replaces native selects in ChatPane composer with ApprovalModePicker and OptionPicker", () => {
    const chatPane = readFileSync(path.join(componentsDir, "ChatPane.tsx"), "utf8");

    expect(chatPane).not.toMatch(/<select\b/);
    expect(chatPane).toContain("<ApprovalModePicker");
    expect(chatPane).toContain("<ModelPicker");
    expect(chatPane).toContain("<OptionPicker");
  });

  it("uses custom pickers for approval mode and default thinking level in settings and modals", () => {
    for (const file of ["SettingsView.tsx", "ProjectModal.tsx", "SshServersPanel.tsx"]) {
      const source = readFileSync(path.join(componentsDir, file), "utf8");
      expect(source, `${file} should use ApprovalModePicker`).toContain("<ApprovalModePicker");
      expect(
        source,
        `${file} should not keep native approval mode options`
      ).not.toContain(">模型智能审批</option>");
    }

    const modelSettings = readFileSync(
      path.join(componentsDir, "ModelSettingsPanel.tsx"),
      "utf8"
    );
    expect(modelSettings).toContain("<OptionPicker");
    expect(modelSettings).toContain('label="默认思考等级"');
  });
});
