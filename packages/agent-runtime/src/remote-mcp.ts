import {
  createToolSearchExtension,
  type ExtensionFactory,
  type ToolAnnotations,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  createMcpResultSchema,
  limitMcpContent,
  mcpNamespace,
  mcpServerSummary,
  normalizeMcpInputSchema,
  toMcpModelContent,
  type CallToolResult,
} from "@earendil-works/pi-mcp";
import type {
  BridgedMcpListToolsResult,
  BridgedMcpServerInfo,
  BridgedMcpToolInfo,
} from "@marisa/shared";
import {
  LIST_MCP_RESOURCES_TOOL,
  LIST_MCP_RESOURCE_TEMPLATES_TOOL,
  READ_MCP_RESOURCE_TOOL,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/core/mcp-servers.js";
import {
  MCP_SERVERS_SECTION,
  MAX_SERVERS_SECTION_CHARS,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/index.js";
import {
  convertMcpResult,
  createMcpToolRenderers,
  saveToTempFile,
  toToolExposure,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/tools.js";
import { sliceHead } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/truncate.js";
import { TOOL_SEARCH_TOOL_NAME } from "../node_modules/@earendil-works/pi-coding-agent/dist/extensions/tool-search/tool.js";
import type { HostClient } from "./host-client.js";

const MAX_SERVER_DESCRIPTION_CHARS = 250;
const RESOURCE_TOOL_NAMES = new Set<string>([
  LIST_MCP_RESOURCES_TOOL,
  LIST_MCP_RESOURCE_TEMPLATES_TOOL,
  READ_MCP_RESOURCE_TOOL,
]);

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return max <= 1 ? "" : `${sliceHead(text, max - 1).trimEnd()}…`;
}

function renderBridgedServersSection(servers: readonly BridgedMcpServerInfo[]): string | undefined {
  const listed = servers
    .filter(server => server.exposure === "deferred")
    .sort((a, b) => a.name.localeCompare(b.name));
  if (listed.length === 0) return undefined;
  const intro = "MCP servers whose tools are not declared to you. Load the tools of `tool_search` servers with `tool_search`.";
  const heads = listed.map(server => `- ${mcpNamespace(server.name)} (tool_search)`);
  const omitted = (count: number) =>
    count > 0 ? [`- … ${count} more server${count === 1 ? "" : "s"}; find their tools with tool_search`] : [];
  const size = (kept: number) => [intro, ...heads.slice(0, kept), ...omitted(listed.length - kept)].join("\n").length;
  let kept = listed.length;
  while (kept > 0 && size(kept) > MAX_SERVERS_SECTION_CHARS) kept--;
  const perServer = kept === 0
    ? 0
    : Math.min(MAX_SERVER_DESCRIPTION_CHARS, Math.floor((MAX_SERVERS_SECTION_CHARS - size(kept)) / kept) - 2);
  const lines = listed.slice(0, kept).map((server, index) => {
    const summary = perServer > 0
      ? truncate(mcpServerSummary(server.description, server.instructions), perServer)
      : "";
    return summary ? `${heads[index]}: ${summary}` : heads[index];
  });
  return [intro, ...lines, ...omitted(listed.length - kept)].join("\n");
}

function toAnnotations(tool: BridgedMcpToolInfo): ToolAnnotations | undefined {
  const src = tool.annotations;
  if (!src) return undefined;
  const out: ToolAnnotations = {};
  if (typeof src.readOnlyHint === "boolean") out.readOnlyHint = src.readOnlyHint;
  if (typeof src.destructiveHint === "boolean") out.destructiveHint = src.destructiveHint;
  if (typeof src.idempotentHint === "boolean") out.idempotentHint = src.idempotentHint;
  if (typeof src.openWorldHint === "boolean") out.openWorldHint = src.openWorldHint;
  return Object.keys(out).length > 0 ? out : undefined;
}

const stringProperty = (description: string) => ({ type: "string", description });
const LIST_PARAMETERS = {
  type: "object",
  properties: {
    server: stringProperty("MCP server name. Omit to list every server with resources."),
    cursor: stringProperty("Opaque cursor from a previous call with the same server; omit for the first page."),
  },
  additionalProperties: false,
};
const READ_PARAMETERS = {
  type: "object",
  properties: {
    server: stringProperty("MCP server name exactly as configured. Must match the 'server' field returned by list_mcp_resources."),
    uri: stringProperty("Resource URI to read. Must be one of the URIs returned by list_mcp_resources."),
  },
  required: ["server", "uri"],
  additionalProperties: false,
};

function stringArgument(params: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = params?.[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`${key} must be a string`);
  return value.trim() || undefined;
}

async function jsonResourceResult(tool: string, server: string | undefined, payload: unknown) {
  const { content, fullOutputPath } = await limitMcpContent(
    [{ type: "text", text: JSON.stringify(payload) }],
    saveToTempFile,
  );
  return {
    content,
    details: { server: server ?? "", tool, ...(fullOutputPath ? { fullOutputPath } : {}) },
    structuredContent: payload,
  };
}

function createRemoteMcpExtension(
  host: HostClient,
  sessionId: string,
  currentTurn: () => number,
): ExtensionFactory {
  return pi => {
    let loaded = false;
    let loading: Promise<void> | undefined;
    let servers: BridgedMcpServerInfo[] = [];
    let hasResourceServers = false;

    pi.registerToolRenderer((toolName, next) => {
      const match = /^mcp__(.+?)__(.+)$/.exec(toolName);
      return next() ?? (match ? createMcpToolRenderers(`${match[1]}/${match[2]}`) : undefined);
    });

    const registerFromCatalog = (catalog: BridgedMcpListToolsResult) => {
      servers = catalog.servers;
      const serverByName = new Map(catalog.servers.map(s => [s.name, s]));
      hasResourceServers = catalog.servers.some(s => s.hasResources && s.exposure !== "hidden");

      const directToActivate: string[] = [];
      let needsToolSearch = false;

      for (const tool of catalog.tools) {
        if (tool.exposure === "hidden") continue;
        const serverInfo = serverByName.get(tool.server);
        const namespace = {
          name: mcpNamespace(tool.server),
          aliases: [tool.server],
          ...(serverInfo?.description ? { description: serverInfo.description } : {}),
          ...(serverInfo?.instructions ? { instructions: serverInfo.instructions } : {}),
        };
        const label = `${tool.server}/${tool.name}`;
        const annotations = toAnnotations(tool);
        const exposure = toToolExposure(tool.exposure);
        if (exposure === "direct") directToActivate.push(tool.registeredName);
        if (exposure === "deferred") needsToolSearch = true;

        const definition = {
          name: tool.registeredName,
          label,
          description: tool.description?.trim() || tool.title || `MCP tool ${tool.name} from server ${tool.server}`,
          parameters: normalizeMcpInputSchema(tool.inputSchema ?? {}),
          outputSchema: createMcpResultSchema(tool.outputSchema),
          exposure,
          namespace,
          ...(annotations ? { annotations } : {}),
          ...createMcpToolRenderers(label),
          async execute(_toolCallId: string, params: unknown, signal?: AbortSignal) {
            const args = (params && typeof params === "object" && !Array.isArray(params))
              ? (params as Record<string, unknown>)
              : {};
            const result = await host.call("host.mcp.callTool", {
              sessionId,
              turnId: currentTurn(),
              server: tool.server,
              tool: tool.name,
              args,
            }, signal);
            return convertMcpResult(
              tool.server,
              tool.name,
              result as unknown as CallToolResult,
              { readableResources: hasResourceServers },
            );
          },
        };
        pi.registerTool(definition as unknown as ToolDefinition);
      }

      if (hasResourceServers) {
        const exposures = new Set(
          catalog.servers.filter(s => s.hasResources && s.exposure !== "hidden").map(s => s.exposure),
        );
        const resourceExposure = exposures.has("direct") ? "direct" : "deferred";
        if (resourceExposure === "direct") {
          directToActivate.push(LIST_MCP_RESOURCES_TOOL, LIST_MCP_RESOURCE_TEMPLATES_TOOL, READ_MCP_RESOURCE_TOOL);
        } else {
          needsToolSearch = true;
        }
        const readOnly: ToolAnnotations = { readOnlyHint: true };

        pi.registerTool({
          name: LIST_MCP_RESOURCES_TOOL,
          label: LIST_MCP_RESOURCES_TOOL,
          description: "Lists resources provided by MCP servers. Resources allow servers to share data that provides context to language models, such as files, database schemas, or application-specific information. Prefer resources over web search when possible.",
          parameters: LIST_PARAMETERS,
          exposure: resourceExposure,
          annotations: readOnly,
          async execute(_toolCallId: string, params: unknown, signal?: AbortSignal) {
            const record = (params && typeof params === "object") ? (params as Record<string, unknown>) : undefined;
            const server = stringArgument(record, "server");
            const cursor = stringArgument(record, "cursor");
            const payload = await host.call("host.mcp.listResources", {
              sessionId,
              turnId: currentTurn(),
              ...(server ? { server } : {}),
              ...(cursor ? { cursor } : {}),
            }, signal);
            return jsonResourceResult(LIST_MCP_RESOURCES_TOOL, server, payload);
          },
        } as unknown as ToolDefinition);

        pi.registerTool({
          name: LIST_MCP_RESOURCE_TEMPLATES_TOOL,
          label: LIST_MCP_RESOURCE_TEMPLATES_TOOL,
          description: "Lists resource templates provided by MCP servers. Parameterized resource templates allow servers to share data that takes parameters and provides context to language models, such as files, database schemas, or application-specific information. Prefer resource templates over web search when possible.",
          parameters: LIST_PARAMETERS,
          exposure: resourceExposure,
          annotations: readOnly,
          async execute(_toolCallId: string, params: unknown, signal?: AbortSignal) {
            const record = (params && typeof params === "object") ? (params as Record<string, unknown>) : undefined;
            const server = stringArgument(record, "server");
            const cursor = stringArgument(record, "cursor");
            const payload = await host.call("host.mcp.listResourceTemplates", {
              sessionId,
              turnId: currentTurn(),
              ...(server ? { server } : {}),
              ...(cursor ? { cursor } : {}),
            }, signal);
            return jsonResourceResult(LIST_MCP_RESOURCE_TEMPLATES_TOOL, server, payload);
          },
        } as unknown as ToolDefinition);

        pi.registerTool({
          name: READ_MCP_RESOURCE_TOOL,
          label: READ_MCP_RESOURCE_TOOL,
          description: "Read a specific resource from an MCP server given the server name and resource URI.",
          parameters: READ_PARAMETERS,
          exposure: resourceExposure,
          annotations: readOnly,
          async execute(_toolCallId: string, params: unknown, signal?: AbortSignal) {
            const record = (params && typeof params === "object") ? (params as Record<string, unknown>) : undefined;
            const server = stringArgument(record, "server");
            const uri = stringArgument(record, "uri");
            if (!server) throw new Error("server must be provided");
            if (!uri) throw new Error("uri must be provided");
            const payload = await host.call("host.mcp.readResource", {
              sessionId,
              turnId: currentTurn(),
              server,
              uri,
            }, signal);
            const blocks = payload.contents.flatMap(contents => [
              ...(payload.contents.length > 1 ? [{ type: "text", text: `${contents.uri}:` }] : []),
              { type: "resource", resource: contents },
            ]);
            const converted = await toMcpModelContent(
              payload.server,
              { content: blocks } as unknown as CallToolResult,
              { saveOutput: saveToTempFile },
            );
            const { content, fullOutputPath } = await limitMcpContent(
              converted.length > 0 ? converted : [{ type: "text", text: `Resource ${uri} is empty.` }],
              saveToTempFile,
            );
            return {
              content,
              details: { server: payload.server, tool: READ_MCP_RESOURCE_TOOL, uri: payload.uri, ...(fullOutputPath ? { fullOutputPath } : {}) },
              structuredContent: payload,
            };
          },
        } as unknown as ToolDefinition);
      }

      const active = pi.getActiveTools();
      const next = [...active];
      const addActive = (name: string) => {
        if (!next.includes(name)) next.push(name);
      };
      for (const name of directToActivate) addActive(name);
      if (needsToolSearch && pi.getAllTools().some(t => t.name === TOOL_SEARCH_TOOL_NAME)) {
        addActive(TOOL_SEARCH_TOOL_NAME);
      }
      if (next.length !== active.length) {
        pi.setActiveTools(next);
      }
    };

    const ensureLoaded = async (signal?: AbortSignal) => {
      if (loaded) return;
      if (!loading) {
        loading = (async () => {
          const catalog = await host.call("host.mcp.listTools", {
            sessionId,
            turnId: currentTurn(),
          }, signal);
          registerFromCatalog(catalog);
          loaded = true;
        })().finally(() => {
          loading = undefined;
        });
      }
      await loading;
    };

    pi.on("before_agent_start", async event => {
      try {
        await ensureLoaded();
      } catch (error) {
        console.error("Failed to list bridged MCP tools:", error);
      }
      const section = renderBridgedServersSection(servers);
      if (section) event.systemPromptOptions.sections[MCP_SERVERS_SECTION] = section;
      else delete event.systemPromptOptions.sections[MCP_SERVERS_SECTION];
    });

    pi.on("tool_call", async (event, ctx) => {
      if (loaded) return;
      if (
        event.toolName === TOOL_SEARCH_TOOL_NAME ||
        event.toolName.startsWith("mcp__") ||
        RESOURCE_TOOL_NAMES.has(event.toolName)
      ) {
        await ensureLoaded(ctx.signal);
      }
    });
  };
}

export function remoteMcpExtensions(
  host: HostClient,
  sessionId: string,
  currentTurn: () => number,
): ExtensionFactory[] {
  return [createToolSearchExtension(), createRemoteMcpExtension(host, sessionId, currentTurn)];
}
