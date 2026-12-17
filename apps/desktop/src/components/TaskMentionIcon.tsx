import type { ProjectTask } from "@marisa/shared";
import {
  Circle,
  CircleCheck,
  CircleDot,
  CircleX,
  CircleSlash,
  Eye,
} from "lucide-react";

const TASK_STATUS_ICONS: Record<
  ProjectTask["status"],
  { icon: typeof Circle; color: string }
> = {
  todo: { icon: Circle, color: "text-[var(--fg-4)]" },
  in_progress: { icon: CircleDot, color: "text-[var(--working)]" },
  blocked: { icon: CircleSlash, color: "text-[var(--danger)]" },
  in_review: { icon: Eye, color: "text-[var(--info)]" },
  done: { icon: CircleCheck, color: "text-[var(--success)]" },
  cancelled: { icon: CircleX, color: "text-[var(--fg-4)]" },
};

export function TaskMentionIcon({ status }: { status: ProjectTask["status"] }) {
  const { icon: Icon, color } =
    TASK_STATUS_ICONS[status] ?? TASK_STATUS_ICONS.todo;
  return <Icon className={`h-3.5 w-3.5 shrink-0 ${color}`} />;
}
