import type { AgentRole } from "@marisa/shared";

export function permits(role: AgentRole | undefined, name: string) {
  return (!role?.tools || role.tools.includes(name)) && !role?.disallowedTools?.includes(name);
}
