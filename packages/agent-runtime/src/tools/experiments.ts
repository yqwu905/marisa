import type { AgentSessionRecord } from "@marisa/shared";
import { Type } from "typebox";
import type { HostClient } from "../host-client.js";
import { tool } from "./definition.js";

export function experimentTools(host: HostClient, session: AgentSessionRecord) {
  const project = { projectId: session.projectId };
  const owner = { ...project, sessionId: session.id };
  const strict = { additionalProperties: false };
  const name = Type.String({ minLength: 1 });
  const experimentIdOrKey = Type.String({ minLength: 1, description: "Experiment ID or project key, e.g. EXP-1." });
  const fields = {
    parentId: Type.Optional(Type.Union([experimentIdOrKey, Type.Null()], {
      description: "Parent experiment ID or key. Use null for a root experiment.",
    })),
    status: Type.Optional(Type.Enum(["planned", "running", "completed", "failed"] as const)),
    conclusion: Type.Optional(Type.String()),
    machine: Type.Optional(Type.String()),
    swanLabUrl: Type.Optional(Type.String({ description: "HTTP(S) URL of the SwanLab run, or an empty string to clear." })),
    metrics: Type.Optional(Type.Record(Type.String(), Type.Union([Type.Number(), Type.String()]), {
      description: "Complete map of metric names to values, e.g. {\"accuracy\":0.92,\"latency\":\"18ms\"}. Replaces previous metrics.",
    })),
  };
  return [
    tool(
      "experiment_list",
      "List the current project's experiments with their parent IDs, status and results.",
      Type.Object({}, strict),
      (_, signal) => host.call("host.experiment.list", project, signal)
    ),
    tool(
      "experiment_get",
      "Read an experiment by ID or key in the current project.",
      Type.Object({ experimentIdOrKey }, strict),
      ({ experimentIdOrKey }, signal) => host.call("host.experiment.get", { ...project, experimentIdOrKey }, signal)
    ),
    tool(
      "experiment_create",
      "Record a project experiment. Set parentId to branch from an existing experiment.",
      Type.Object({ name, ...fields }, strict),
      ({ name, parentId, status, conclusion, machine, swanLabUrl, metrics }, signal) =>
        host.call("host.experiment.create", { ...owner, name, parentId, status, conclusion, machine, swanLabUrl, metrics }, signal)
    ),
    tool(
      "experiment_update",
      "Edit an experiment by ID or key. Omitted fields stay unchanged.",
      Type.Object({ experimentIdOrKey, name: Type.Optional(name), ...fields }, strict),
      ({ experimentIdOrKey, name, parentId, status, conclusion, machine, swanLabUrl, metrics }, signal) =>
        host.call("host.experiment.update", {
          ...owner, experimentIdOrKey, patch: { name, parentId, status, conclusion, machine, swanLabUrl, metrics },
        }, signal)
    ),
  ];
}
