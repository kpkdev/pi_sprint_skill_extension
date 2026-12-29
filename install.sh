#!/bin/sh
# Install the sprint-pipeline extension and skill into pi's user agent directory.
set -eu

PI_AGENT_DIR="${PI_AGENT_DIR:-$HOME/.pi/agent}"
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

mkdir -p "$PI_AGENT_DIR/extensions" "$PI_AGENT_DIR/skills"
cp -R "$SCRIPT_DIR/extensions/sprint-pipeline" "$PI_AGENT_DIR/extensions/"
cp -R "$SCRIPT_DIR/skills/sprint-pipeline" "$PI_AGENT_DIR/skills/"

echo "Installed sprint-pipeline to $PI_AGENT_DIR"
echo "Restart pi, then run: /sprint init <feature-name>"
