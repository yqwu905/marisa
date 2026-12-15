export type ScheduleInput =
  | { action: "list"; projectId: string }
  | {
      action: "create";
      sessionId: string;
      message: string;
      runAt?: string;
      delaySeconds?: number;
      intervalSeconds?: number;
      cron?: string;
    }
  | { action: "cancel" | "pause" | "resume"; sessionId: string; taskId: string };

export interface SessionHit {
  sessionId: string;
  projectId: string;
  title: string;
  messageId?: string;
  snippet: string;
  updatedAt: string;
}
export interface MemoryHit {
  path: string;
  line: number;
  snippet: string;
}
export interface MemoryInput {
  expected?: string | null;
  projectId: string;
  serverId?: string;
  action: "search" | "read" | "write" | "delete";
  query?: string;
  path?: string;
  content?: string;
}

export interface GitTree {
  path: string;
  branch?: string;
  current: boolean;
  main: boolean;
  locked: boolean;
  prunable?: boolean;
}
export type GitOperation =
  | "inspect"
  | "stage"
  | "unstage"
  | "commit"
  | "push"
  | "pull"
  | "switch"
  | "createBranch"
  | "renameBranch"
  | "deleteBranch"
  | "addWorktree"
  | "createIsolated"
  | "removeWorktree"
  | "lockWorktree"
  | "unlockWorktree"
  | "pruneWorktrees"
  | "attachWorktree";
export interface GitInput {
  folderId: string;
  action: GitOperation;
  branch?: string;
  remote?: string;
  message?: string;
  path?: string;
  newName?: string;
}
export interface GitResult {
  output?: string;
  branches?: string[];
  remotes?: string[];
  worktrees?: GitTree[];
  path?: string;
  folderId?: string;
}
export interface FileWrite {
  projectId: string;
  folderId: string;
  sessionId: string | null;
  path: string;
  status: string;
  timestamp: string;
}

export interface AgentRole {
  name: string;
  description: string;
  instructions: string;
  tools?: string[] | null;
  disallowedTools?: string[] | null;
  model?: string | null;
}
export interface RoleFile {
  name: string;
  content: string;
  role: AgentRole | null;
  error: string | null;
}

export interface WakeSettings {
  wakePattern?: string;
  wakeRegex?: boolean;
  wakeOnExit?: boolean;
}
export interface JobInput extends WakeSettings {
  projectId: string;
  sessionId?: string;
  folderId?: string;
  id?: string;
  command?: string;
  timeoutSec?: number;
  action: "start" | "read" | "watch" | "stop" | "list";
}
export interface JobRecord extends Required<WakeSettings> {
  id: string;
  projectId: string;
  sessionId: string;
  tool: string;
  label: string;
  startedAt: string;
  finishedAt?: string;
  output?: string;
  truncated: boolean;
  state: "running" | "completed" | "failed" | "timed_out" | "stopped";
  matched: boolean;
}

export type ArtifactKind = "html" | "markdown" | "text" | "code" | "json" | "svg" | "image";
export interface ArtifactSummary {
  id: string;
  version: number;
  sessionId: string | null;
  title: string;
  kind: ArtifactKind;
  createdAt: string;
  size: number;
}
export interface ArtifactInput {
  projectId: string;
  sessionId?: string;
  action: "list" | "read" | "create" | "update" | "delete" | "history";
  id?: string;
  version?: number;
  title?: string;
  kind?: ArtifactKind;
  content?: string;
}
export interface ArtifactResult {
  items?: ArtifactSummary[];
  item?: ArtifactSummary & { content: string };
  deleted?: boolean;
}

export type ChannelMode = "fixed" | "project" | "global";
export interface ChannelInput {
  projectId?: string;
  mode?: ChannelMode;
  action: "list" | "start" | "stop" | "send";
  sessionId?: string;
  channel?: string;
  senders?: string[];
  recipient?: string;
  text?: string;
}
export interface ChannelRoute {
  projectId: string | null;
  folderId: string | null;
  sessionId: string | null;
}
export interface ChannelView {
  channel: string;
  mode: ChannelMode;
  projectId: string | null;
  sessionId: string | null;
  routes: Record<string, ChannelRoute>;
  senders: string[];
  state: "connecting" | "connected" | "error" | "stopped";
  error?: string | null;
  events: { direction: "in" | "out"; text: string; peer: string; time: string }[];
}
