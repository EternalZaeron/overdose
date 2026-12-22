#!/bin/sh
# Install the systemd units. Run as root on the server, from the repo checkout:
#
#   sudo services/ops/install.sh <service-user> <faucet-user>
#
# Two users, two key stores (~/.config/stellar of each), keys never in the repository:
#   <service-user>  publisher, keeper (operator) and guardian identities: runs the NAV
#                   publisher, the keeper and the NAV check.
#   <faucet-user>   ONLY the TBILL and tUSD issuer identities: runs the faucet, the one
#                   process reachable from the internet.
# The admin identity (deployer) stays off the server.
#
# node (>= 22.12) and the stellar CLI are looked up in this order: NODE= / STELLAR= in the
# environment, root's PATH, then the service user's login shell (nvm, ~/.cargo/bin).
set -eu
USER_NAME="${1:?usage: install.sh <service-user> <faucet-user>}"
FAUCET_USER="${2:?usage: install.sh <service-user> <faucet-user>}"
DIR="$(cd "$(dirname "$0")/../.." && pwd)"

find_bin() { # name, env override
  [ -n "$2" ] && { echo "$2"; return; }
  command -v "$1" 2>/dev/null && return
  su - "$USER_NAME" -s /bin/sh -c "command -v $1" 2>/dev/null && return
  echo "$1 not found: install it for $USER_NAME or pass $(echo "$1" | tr a-z A-Z)=/path" >&2
  exit 1
}
NODE="$(find_bin node "${NODE:-}")"
STELLAR="$(find_bin stellar "${STELLAR:-}")"
NPM="$(dirname "$NODE")/npm"
"$NODE" -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=12)?0:1)' \
  || { echo "node $("$NODE" -v) at $NODE: need >= 22.12" >&2; exit 1; }
SERVICE_PATH="$(dirname "$NODE"):$(dirname "$STELLAR"):/usr/local/bin:/usr/bin:/bin"

# Both users must be able to read the checkout; only the service user writes its state.
for u in "$USER_NAME" "$FAUCET_USER"; do
  id "$u" >/dev/null 2>&1 || { echo "no such user: $u" >&2; exit 1; }
  su - "$u" -s /bin/sh -c "test -r '$DIR/deploy/testnet.json'" \
    || { echo "$u cannot read $DIR (a checkout under /root will not work)" >&2; exit 1; }
done
[ "$USER_NAME" != "$FAUCET_USER" ] || { echo "the faucet needs its own user" >&2; exit 1; }

# Dependencies from the lockfile, installed by root without install scripts (none of them
# needs one): the services can read their code but not change it.
(cd "$DIR/services" && PATH="$SERVICE_PATH" "$NPM" ci --omit=dev --ignore-scripts --no-audit --no-fund)
chmod -R a+rX "$DIR/services/node_modules"

mkdir -p "$DIR/services/.state"
chown -R "$USER_NAME" "$DIR/services/.state"
chmod 0700 "$DIR/services/.state"
# Heartbeats (times and counts, nothing secret): written by the services, read by the faucet.
mkdir -p "$DIR/services/.health"
chown -R "$USER_NAME" "$DIR/services/.health"
chmod 0755 "$DIR/services/.health"

for f in "$DIR"/services/ops/*.service "$DIR"/services/ops/*.timer; do
  sed -e "s#@USER@#$USER_NAME#g" -e "s#@FAUCET_USER@#$FAUCET_USER#g" -e "s#@DIR@#$DIR#g" \
      -e "s#@NODE@#$NODE#g" -e "s#@PATH@#$SERVICE_PATH#g" "$f" \
    > "/etc/systemd/system/$(basename "$f")"
done
if [ ! -f /etc/tbill-lending.env ]; then
  install -m 0600 -o root -g root "$DIR/services/ops/tbill-lending.env.example" /etc/tbill-lending.env
else
  chown root:root /etc/tbill-lending.env && chmod 0600 /etc/tbill-lending.env
fi

# Which keys each user holds (names only): catch a missing or a misplaced key now.
check_keys() { # user, wanted..., then -- forbidden...
  u="$1"; shift
  have="$(su - "$u" -s /bin/sh -c "PATH='$SERVICE_PATH' stellar keys ls" 2>/dev/null || true)"
  mode=want
  for k in "$@"; do
    [ "$k" = "--" ] && { mode=forbid; continue; }
    if echo "$have" | grep -qx "$k"; then
      [ "$mode" = forbid ] && echo "WARNING: $u holds '$k', which it does not need" >&2
    else
      [ "$mode" = want ] && echo "WARNING: $u has no stellar identity '$k'" >&2
    fi
  done
  return 0
}
check_keys "$USER_NAME" navpub keeper poolguard -- rwaiss tusdiss deployer
check_keys "$FAUCET_USER" rwaiss tusdiss -- navpub keeper poolguard deployer

systemctl daemon-reload
systemctl enable --now tbill-publisher.service tbill-keeper.service tbill-ttl.service tbill-faucet.service tbill-nav-check.timer
systemctl --no-pager status tbill-publisher.service tbill-keeper.service tbill-ttl.service tbill-faucet.service | head -30
