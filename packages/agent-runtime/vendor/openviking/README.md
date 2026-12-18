# OpenViking Pi extension

The embedded module comes from [volcengine/OpenViking, Pi extension 0.4.44](https://github.com/volcengine/OpenViking/tree/4bd1721df2f5dec9b64b9df5859a9da3e07b7dfa/examples/pi-coding-agent-extension). The upstream examples use the [Apache 2.0 license](LICENSE).

The generator bundles the Pi entry point with the same shared modules supplied by the upstream sync script. The Pi event handlers, branch decoder, recall ledger, profile, capture queue and commit policy run inside the local agent. Marisa supplies per-session configuration, a filtered branch for capture and a transport that follows the desktop proxy and redirect rules. Marisa also owns MCP tool registration and permissions. The embedded build omits the CLI commands, second MCP client, URI hints for CLI tool names and secret sealing. Pi continues to handle compaction.

## Rebuild

Use a local clone of OpenViking containing the pinned Git commit. With the workspace dependencies installed, run the following from the Marisa repository root.

```sh
node packages/agent-runtime/scripts/vendor-openviking.mjs /path/to/OpenViking
pnpm build:shared
pnpm --filter @marisa/agent-runtime test src/__tests__/openviking.test.ts src/__tests__/sessions.test.ts -t 'OpenViking|commits each captured'
```

To upgrade, change the revision in the generator, review the host adaptations and the declaration file, regenerate and rerun the tests. Commit the generated module and license so normal builds work offline.
