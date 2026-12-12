#!/usr/bin/env bash
set -euo pipefail
agents=packages/agent-runtime/bin
agent="$agents/marisa-agent-$AGENT"
if [[ "$RUNNER_OS" == Windows ]]; then agent+=.exe; fi
chmod +x "$agent"
actual=$("$agent" --version)
test "${actual%$'\r'}" = "$VERSION"
export MARISA_TEST_BINARY="$(node -p 'require("node:path").resolve(process.argv[1])' "$agent")"
pnpm --filter @marisa/agent-runtime test src/__tests__/sessions.test.ts -t "starts and cancels ChatGPT OAuth|forwards a large inline image"
