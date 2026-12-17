#!/bin/sh
# Install the systemd units. Run as root on the server, from the repo checkout:
#   sudo services/ops/install.sh <service-user>
# The service user must own the stellar CLI identities named in deploy/testnet.json
# (publisher and operator) in its ~/.config/stellar; keys never go in the repository.
set -eu
USER_NAME="${1:?usage: install.sh <service-user>}"
DIR="$(cd "$(dirname "$0")/../.." && pwd)"
NODE="$(command -v node)"
STELLAR="$(command -v stellar)" || { echo "stellar CLI not found in PATH" >&2; exit 1; }
SERVICE_PATH="$(dirname "$NODE"):$(dirname "$STELLAR"):/usr/local/bin:/usr/bin:/bin"
mkdir -p "$DIR/services/.state"
chown "$USER_NAME" "$DIR/services/.state"
for f in "$DIR"/services/ops/*.service "$DIR"/services/ops/*.timer; do
  sed -e "s#@USER@#$USER_NAME#g" -e "s#@DIR@#$DIR#g" -e "s#@NODE@#$NODE#g" -e "s#@PATH@#$SERVICE_PATH#g" "$f" \
    > "/etc/systemd/system/$(basename "$f")"
done
[ -f /etc/tbill-lending.env ] || cp "$DIR/services/ops/tbill-lending.env.example" /etc/tbill-lending.env
systemctl daemon-reload
systemctl enable --now tbill-publisher.service tbill-keeper.service tbill-faucet.service tbill-nav-check.timer
systemctl --no-pager status tbill-publisher.service tbill-keeper.service tbill-faucet.service | head -20
