#!/usr/bin/env bash
# supervisor-link installer for Linux with systemd (isolation level L1).
#
# The bridge runs as its own system account "supervisor". The agent account only gets the shared group
# "supervisor-agents": it may write requests to outbox/ and read decisions, nothing else. Keys, ledger and
# trust store live in a directory that only the bridge account can open.
#
# Usage:  sudo ./install.sh --name main --agent-user alice [--relay URL --invite-file FILE]
# Options:
#   --name NAME              workspace name (letters, digits, dashes), default "main"
#   --agent-user USER        account of the supervised agent; it is added to the group supervisor-agents
#   --relay URL              relay address; with --invite-file the device is registered during installation
#   --invite-file FILE       file with the relay invite token (read once, never stored by the installer)
#   --allow-tool REGEX       MCP tool allowed while the gate is active (repeatable)
#   --node PATH              node binary (default: node from PATH); must be 22.21+ or 24.5+
#   --prefix DIR             install below DIR instead of / (testing)
#   --no-users               do not create accounts or change ownership (testing)
#   --no-systemd             do not touch systemd (testing)
#   --no-claude-policy       do not write the Claude Code managed settings file, print it instead
#   --allow-insecure-localhost   development only: relay on http://127.0.0.1
#   --dry-run                print what would be done
#   --uninstall [--purge]    remove the service, the policy and the program files (--purge also the data)
set -euo pipefail
umask 022

NAME="main"; PREFIX=""; RELAY=""; AGENT_USER=""; INVITE_FILE=""; NODE_BIN=""
NO_USERS=0; NO_SYSTEMD=0; NO_POLICY=0; DRY=0; UNINSTALL=0; PURGE=0; INSECURE=0
ALLOW_TOOLS=()

die() { echo "install.sh: $*" >&2; exit 1; }
usage() { sed -n '2,24p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --name) NAME="${2:?}"; shift 2 ;;
    --agent-user) AGENT_USER="${2:?}"; shift 2 ;;
    --relay) RELAY="${2:?}"; shift 2 ;;
    --invite-file) INVITE_FILE="${2:?}"; shift 2 ;;
    --allow-tool) ALLOW_TOOLS+=("${2:?}"); shift 2 ;;
    --node) NODE_BIN="${2:?}"; shift 2 ;;
    --prefix) PREFIX="${2:?}"; shift 2 ;;
    --no-users) NO_USERS=1; shift ;;
    --no-systemd) NO_SYSTEMD=1; shift ;;
    --no-claude-policy) NO_POLICY=1; shift ;;
    --allow-insecure-localhost) INSECURE=1; shift ;;
    --dry-run) DRY=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --purge) PURGE=1; shift ;;
    -h|--help) usage 0 ;;
    *) die "unknown option: $1 (try --help)" ;;
  esac
done

[[ "$NAME" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || die "--name must be lowercase letters, digits and dashes"
[ -z "$PREFIX" ] || [[ "$PREFIX" = /* ]] || die "--prefix must be an absolute path"

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
OPT="$PREFIX/opt/supervisor-link"
ETC="$PREFIX/etc/supervisor-link"
VAR="$PREFIX/var/lib/supervisor-link/$NAME"
STATE="$VAR/state"
SHARED="$VAR/shared"
CONFIG="$ETC/$NAME.json"
UNIT_NAME="supervisor-bridge-$NAME.service"
UNIT="$PREFIX/etc/systemd/system/$UNIT_NAME"
POLICY_DIR="$PREFIX/etc/claude-code/managed-settings.d"
POLICY="$POLICY_DIR/50-supervisor-link-$NAME.json"

run() { if [ "$DRY" = 1 ]; then echo "+ $*"; else "$@"; fi; }
say() { echo "== $*"; }

# ---------- uninstall ----------
if [ "$UNINSTALL" = 1 ]; then
  say "uninstalling $NAME"
  if [ "$NO_SYSTEMD" = 0 ] && command -v systemctl >/dev/null 2>&1; then
    run systemctl disable --now "$UNIT_NAME" 2>/dev/null || true
  fi
  run rm -f "$UNIT" "$POLICY"
  run rm -rf "$OPT"
  if [ "$PURGE" = 1 ]; then
    run rm -rf "$VAR" "$CONFIG"
    echo "data removed: $VAR"
  else
    echo "data kept in $VAR (use --purge to remove keys, ledger and queue)"
  fi
  if [ "$NO_SYSTEMD" = 0 ]; then run systemctl daemon-reload 2>/dev/null || true; fi
  exit 0
fi

# ---------- preconditions ----------
if [ "$DRY" = 0 ] && [ "$NO_USERS" = 0 ] && [ "$(id -u)" != 0 ]; then die "run as root (sudo), or use --no-users for a test installation"; fi
[ -n "$NODE_BIN" ] || NODE_BIN="$(command -v node || true)"
{ [ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ]; } || die "node not found; install Node.js 22.21+ or 24.5+"
"$NODE_BIN" -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit((a===22&&b>=21)||(a===24&&b>=5)||a>=25?0:1)' \
  || die "node $("$NODE_BIN" -v) is too old: proxy support needs 22.21+ or 24.5+"
NODE_BIN="$(readlink -f "$NODE_BIN")"
if [ -n "$RELAY" ]; then
  if [[ "$RELAY" =~ ^https://[^/]+$ ]]; then :
  elif [ "$INSECURE" = 1 ] && [[ "$RELAY" =~ ^http://(127\.0\.0\.1|localhost)(:[0-9]+)?$ ]]; then :
  else die "--relay must be an https address without a path"; fi
fi
[ -z "$INVITE_FILE" ] || [ -r "$INVITE_FILE" ] || die "cannot read $INVITE_FILE"
[ -z "$INVITE_FILE" ] || [ -n "$RELAY" ] || die "--invite-file needs --relay"
if [ "$NO_USERS" = 0 ]; then
  [ -n "$AGENT_USER" ] || die "--agent-user is required (the account that runs the supervised agent)"
  [ "$DRY" = 1 ] || id "$AGENT_USER" >/dev/null 2>&1 || die "no such user: $AGENT_USER"
fi
{ [ -d "$SRC/bridge/src" ] && [ -d "$SRC/skills/ai-supervisor" ]; } || die "run this script from a complete AI-Supervisor checkout"

OWN_SUP=(); OWN_ROOT=()
if [ "$NO_USERS" = 0 ]; then OWN_SUP=(-o supervisor -g supervisor-agents); OWN_ROOT=(-o root -g root); fi

# ---------- accounts ----------
if [ "$NO_USERS" = 0 ]; then
  say "accounts"
  getent group supervisor-agents >/dev/null || run groupadd --system supervisor-agents
  id supervisor >/dev/null 2>&1 || run useradd --system --gid supervisor-agents --home-dir "$PREFIX/var/lib/supervisor-link" --no-create-home --shell /usr/sbin/nologin supervisor
  run usermod -aG supervisor-agents "$AGENT_USER"
  echo "note: $AGENT_USER must log in again before the new group membership takes effect"
fi

# ---------- program files (owned by root, not writable by anybody else) ----------
say "program files in $OPT"
run install -d -m 0755 "${OWN_ROOT[@]}" "$OPT" "$OPT/bridge" "$OPT/skills"
run rm -rf "$OPT/bridge/src" "$OPT/bridge/bin" "$OPT/hooks" "$OPT/skills/ai-supervisor"
run cp -R "$SRC/bridge/src" "$OPT/bridge/src"
run cp -R "$SRC/bridge/bin" "$OPT/bridge/bin"
run cp -R "$SRC/bridge/hooks" "$OPT/hooks"
run cp "$SRC/bridge/package.json" "$OPT/bridge/package.json"
run cp -R "$SRC/skills/ai-supervisor" "$OPT/skills/ai-supervisor"
if [ "$NO_USERS" = 0 ]; then run chown -R root:root "$OPT"; fi
run chmod -R u=rwX,go=rX "$OPT"
run chmod 0755 "$OPT/bridge/bin/supervisor-bridge.mjs"

# ---------- data directories ----------
say "data in $VAR"
run install -d -m 0755 "${OWN_ROOT[@]}" "$ETC" "$PREFIX/var/lib/supervisor-link"
run install -d -m 0711 "${OWN_SUP[@]}" "$VAR"
run install -d -m 0700 "${OWN_SUP[@]}" "$STATE"
run install -d -m 0750 "${OWN_SUP[@]}" "$SHARED" "$SHARED/inbox" "$SHARED/state" "$SHARED/trust"
run install -d -m 2770 "${OWN_SUP[@]}" "$SHARED/outbox" "$SHARED/outbox/done" "$SHARED/outbox/rejected"

# ---------- registration (optional) ----------
if [ -n "$INVITE_FILE" ]; then
  say "registering the device with $RELAY"
  TMP_CONFIG="$STATE/config.json"
  TMP_INVITE="$STATE/invite.tmp"
  run install -m 0400 "${OWN_SUP[@]}" "$INVITE_FILE" "$TMP_INVITE"
  if [ "$NO_USERS" = 1 ]; then ISOLATION="L0"; else ISOLATION="L1"; fi
  INIT=("$NODE_BIN" "$OPT/bridge/bin/supervisor-bridge.mjs" init --relay "$RELAY" --label "$(hostname -s)-$NAME" --config "$TMP_CONFIG" --state-dir "$STATE" --contract-dir "$SHARED" --isolation "$ISOLATION" --invite-file "$TMP_INVITE")
  if [ "$INSECURE" = 1 ]; then INIT+=(--allow-insecure-localhost); fi
  if [ "$NO_USERS" = 1 ]; then run "${INIT[@]}"; else run runuser -u supervisor -- "${INIT[@]}"; fi
  run rm -f "$TMP_INVITE"
  run install -m 0644 "${OWN_ROOT[@]}" "$TMP_CONFIG" "$CONFIG"
  run rm -f "$TMP_CONFIG"
fi

# ---------- systemd ----------
if [ "$NO_SYSTEMD" = 0 ]; then
  say "systemd unit $UNIT_NAME"
  run install -d -m 0755 "$(dirname "$UNIT")"
  if [ "$DRY" = 1 ]; then echo "+ render unit to $UNIT"; else
    sed -e "s#@NAME@#$NAME#g" -e "s#@NODE@#$NODE_BIN#g" -e "s#@OPT@#$OPT#g" -e "s#@ETC@#$ETC#g" -e "s#@VAR@#$VAR#g" -e "s#@CONFIG@#$CONFIG#g" \
      "$SRC/bridge/deploy/supervisor-bridge.service.in" > "$UNIT"
    chmod 0644 "$UNIT"
  fi
  if [ -f "$CONFIG" ] && [ -z "$PREFIX" ]; then
    run systemctl daemon-reload
    run systemctl enable --now "$UNIT_NAME"
  fi
fi

# ---------- Claude Code managed settings (a drop-in file of our own, other files are never touched) ----------
POLICY_ARGS=("$OPT/hooks/policy.mjs" --node "$NODE_BIN" --hooks-dir "$OPT/hooks" --contract-dir "$SHARED" --skill-scripts-dir "$OPT/skills/ai-supervisor/scripts")
for t in "${ALLOW_TOOLS[@]+"${ALLOW_TOOLS[@]}"}"; do POLICY_ARGS+=(--allow-tool "$t"); done
if [ "$NO_POLICY" = 1 ]; then
  say "Claude Code policy not written (--no-claude-policy); contents for $POLICY:"
  if [ "$DRY" = 1 ]; then echo "+ node ${POLICY_ARGS[*]}"; else "$NODE_BIN" "${POLICY_ARGS[@]}"; fi
else
  say "Claude Code managed settings $POLICY"
  run install -d -m 0755 "$POLICY_DIR"
  if [ "$DRY" = 1 ]; then echo "+ write $POLICY"; else "$NODE_BIN" "${POLICY_ARGS[@]}" > "$POLICY.tmp" && chmod 0644 "$POLICY.tmp" && mv "$POLICY.tmp" "$POLICY"; fi
fi

if [ -f "$CONFIG" ]; then STEP1="device registered; config: $CONFIG"
else STEP1="register the device:  sudo -u supervisor $NODE_BIN $OPT/bridge/bin/supervisor-bridge.mjs init --relay https://RELAY --label $NAME --config $STATE/config.json --state-dir $STATE --contract-dir $SHARED --isolation L1   (then copy the config to $CONFIG)"; fi
cat <<NEXT

Installed ($NAME). Next steps:
  1. $STEP1
  2. pair a reviewer (stop the service first):  sudo systemctl stop $UNIT_NAME && sudo -u supervisor $NODE_BIN $OPT/bridge/bin/supervisor-bridge.mjs pair --config $CONFIG
  3. start:  sudo systemctl enable --now $UNIT_NAME
  4. give the agent the skill and the shared directory (as the agent account), in the project:
       ln -s $OPT/skills/ai-supervisor ~/.claude/skills/ai-supervisor
       ln -s $SHARED .supervisor
  5. check:  sudo -u supervisor $NODE_BIN $OPT/bridge/bin/supervisor-bridge.mjs doctor --config $CONFIG --quick
NEXT
