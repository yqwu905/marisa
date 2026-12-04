import { PlugZap } from "lucide-react";
import openai from "@lobehub/icons-static-svg/icons/openai.svg?url";
import claude from "@lobehub/icons-static-svg/icons/claude-color.svg?url";
import gemini from "@lobehub/icons-static-svg/icons/gemini-color.svg?url";
import googleCloud from "@lobehub/icons-static-svg/icons/googlecloud-color.svg?url";
import openrouter from "@lobehub/icons-static-svg/icons/openrouter-color.svg?url";
import bedrock from "@lobehub/icons-static-svg/icons/bedrock-color.svg?url";
import azure from "@lobehub/icons-static-svg/icons/azure-color.svg?url";
import copilot from "@lobehub/icons-static-svg/icons/githubcopilot.svg?url";
import deepseek from "@lobehub/icons-static-svg/icons/deepseek-color.svg?url";
import mistral from "@lobehub/icons-static-svg/icons/mistral-color.svg?url";
import groq from "@lobehub/icons-static-svg/icons/groq.svg?url";
import xai from "@lobehub/icons-static-svg/icons/xai.svg?url";
import alibaba from "@lobehub/icons-static-svg/icons/alibabacloud-color.svg?url";
import kimi from "@lobehub/icons-static-svg/icons/kimi-color.svg?url";
import zhipu from "@lobehub/icons-static-svg/icons/zhipu-color.svg?url";
import minimax from "@lobehub/icons-static-svg/icons/minimax-color.svg?url";
import huggingface from "@lobehub/icons-static-svg/icons/huggingface-color.svg?url";
import cloudflare from "@lobehub/icons-static-svg/icons/cloudflare-color.svg?url";
import vercel from "@lobehub/icons-static-svg/icons/vercel.svg?url";
import opencode from "@lobehub/icons-static-svg/icons/opencode.svg?url";
import together from "@lobehub/icons-static-svg/icons/together-color.svg?url";
import cerebras from "@lobehub/icons-static-svg/icons/cerebras-color.svg?url";
import nvidia from "@lobehub/icons-static-svg/icons/nvidia-color.svg?url";
import fireworks from "@lobehub/icons-static-svg/icons/fireworks-color.svg?url";
import ollama from "@lobehub/icons-static-svg/icons/ollama.svg?url";

const color: Record<string, string> = {
  anthropic: claude, google: gemini, gemini, "google-gemini-cli": gemini, "google-vertex": googleCloud,
  "amazon-bedrock": bedrock, openrouter, "azure-openai-responses": azure, deepseek, mistral,
  "alibaba-coding-plan": alibaba, moonshotai: kimi, "moonshotai-cn": kimi, zai: zhipu, "zai-coding-cn": zhipu,
  minimax, "minimax-cn": minimax, huggingface, "cloudflare-workers-ai": cloudflare,
  "cloudflare-ai-gateway": cloudflare, together, cerebras, nvidia, fireworks,
};
const monochrome: Record<string, string> = {
  openai, "openai-codex": openai, groq, xai, "github-copilot": copilot, "vercel-ai-gateway": vercel,
  opencode, "opencode-go": opencode, ollama,
};

export function ProviderIcon({ provider }: { provider: string }) {
  const colorIcon = Object.hasOwn(color, provider) ? color[provider] : undefined;
  const svg = colorIcon ?? (Object.hasOwn(monochrome, provider) ? monochrome[provider] : undefined);
  return svg
    ? <img src={svg} alt="" className={`h-4 w-4 shrink-0 object-contain ${colorIcon ? "" : "dark:invert"}`} />
    : <PlugZap aria-hidden className="h-4 w-4 shrink-0 text-[var(--fg-2)]" />;
}
