#!/usr/bin/env bash
# Only trust successful main pushes from the prebuild workflow. A daily
# version bump adds one commit, so also inspect the first parent's build.
set -euo pipefail
tree=$(git rev-parse 'HEAD^{tree}')
for rev in HEAD HEAD^; do
  sha=$(git rev-parse --verify -q "$rev") || continue
  runs=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/release.yml/runs?branch=main&event=push&status=success&head_sha=$sha" \
    --jq '.workflow_runs[].id') || continue
  for run in $runs; do
    names=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run/artifacts" \
      --jq '.artifacts[] | select(.expired == false) | .name') || continue
    for platform in windows-x64 linux-x64 macos-arm64 macos-x64; do
      grep -Fxq "installers-$tree-$platform" <<< "$names" || continue 2
    done
    echo "Reusing verified installers from run $run for tree $tree"
    echo "run=$run" >> "$GITHUB_OUTPUT"
    exit 0
  done
done
echo "No matching prebuild for $tree. Building from source."
