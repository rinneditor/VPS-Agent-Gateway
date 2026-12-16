#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

with_desktop=false
while (($#)); do
  case "$1" in
    --with-desktop) with_desktop=true ;;
    --help|-h) printf '%s\n' 'Usage: bash scripts/install.sh [--with-desktop]'; exit 0 ;;
    *) fail 'Unknown install option. Use --help.' ;;
  esac
  shift
done

[[ $EUID -ne 0 ]] || fail 'Run install.sh as the ordinary account that will run VAG.'
command -v sudo >/dev/null || fail 'sudo is required to install packages and enable linger.'
source /etc/os-release
[[ $ID == ubuntu && ( $VERSION_ID == 22.04 || $VERSION_ID == 24.04 || $VERSION_ID == 26.04 ) ]] ||
  fail 'Ubuntu 22.04, 24.04, or 26.04 is required.'
[[ $(dpkg --print-architecture) == amd64 ]] || fail 'The Google Chrome package requires amd64.'

if [[ -n ${BASH_SOURCE[0]:-} ]]; then
  repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
else
  repo=$(pwd -P)
fi
[[ -f $repo/dist/vag.mjs ]] || fail 'Build the project with npm ci and npm run build, then run install.sh.'
vag_user=$(id -un)
vag_dir=$HOME/.vag
downloads=$(mktemp -d)
trap 'rm -rf -- "$downloads"' EXIT

# APT's sandbox user needs to traverse the directory when reading local .deb files.
chmod 0755 "$downloads"
fetch_file() {
  curl --fail --silent --show-error --location --retry 3 --proto '=https' --tlsv1.2 -o "$2" "$1"
}
installed() {
  [[ $(dpkg-query -W -f='${db:Status-Status}' "$1" 2>/dev/null || true) == installed ]]
}

sudo apt-get update
sudo apt-get install -y ca-certificates curl gnupg xvfb fonts-noto-cjk dbus-user-session util-linux locales
if ! locale -a | grep -Eiq '^en_US\.utf-?8$'; then
  sudo locale-gen en_US.UTF-8
fi

node_major=0
if [[ -x /usr/bin/node ]]; then
  node_major=$(/usr/bin/node -p 'process.versions.node.split(".")[0]')
fi
if ((node_major < 22)); then
  # NodeSource's signed standalone APT repository for Node.js 22.
  fetch_file https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key "$downloads/nodesource.asc"
  gpg --batch --dearmor --output "$downloads/nodesource.gpg" "$downloads/nodesource.asc"
  sudo install -D -m 0644 "$downloads/nodesource.gpg" /usr/share/keyrings/vag-nodesource.gpg
  printf '%s\n' 'deb [arch=amd64 signed-by=/usr/share/keyrings/vag-nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main' |
    sudo tee /etc/apt/sources.list.d/vag-nodesource.list >/dev/null
  sudo apt-get update
  sudo apt-get install -y nodejs
  (( $(/usr/bin/node -p 'process.versions.node.split(".")[0]') >= 22 )) || fail 'Node.js 22 or later is required.'
fi

if [[ -z $(swapon --show=NAME --noheadings) ]]; then
  if [[ ! -e /swapfile && ! -L /swapfile ]]; then
    sudo install -m 0600 /dev/null /swapfile
    # Leave room for the swap header so usable capacity is at least 2 GiB.
    sudo dd if=/dev/zero of=/swapfile bs=1M count=2049 status=none conv=fsync
    sudo mkswap /swapfile
  else
    [[ -f /swapfile && ! -L /swapfile ]] || fail 'An existing /swapfile is not a regular swap file.'
    [[ $(sudo blkid -p -s TYPE -o value /swapfile || true) == swap ]] || fail 'An existing /swapfile is not formatted for swap.'
    sudo chmod 0600 /swapfile
  fi
  sudo swapon /swapfile
fi
if swapon --show=NAME --noheadings | grep -qx /swapfile &&
    ! sudo grep -Eq '^[[:space:]]*/swapfile[[:space:]]' /etc/fstab; then
  printf '%s\n' '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

if ! installed google-chrome-stable; then
  fetch_file https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb "$downloads/chrome.deb"
  chmod 0644 "$downloads/chrome.deb"
  sudo apt-get install -y "$downloads/chrome.deb"
fi

install -d -m 0700 "$vag_dir" "$vag_dir/bin" "$vag_dir/profiles" "$vag_dir/workspaces"
install -m 0755 "$repo/dist/vag.mjs" "$vag_dir/bin/vag.mjs"
[[ ! -L $vag_dir/env ]] || fail 'The VAG environment file must be a regular file.'
if [[ ! -e $vag_dir/env ]]; then
  vag_token=$(/usr/bin/node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))')
  (set -o noclobber; printf 'VAG_TOKEN=%s\n' "$vag_token" > "$vag_dir/env")
fi
[[ -f $vag_dir/env ]] || fail 'The VAG environment file must be a regular file.'
chmod 0600 "$vag_dir/env"

unit_dir=$HOME/.config/systemd/user
mkdir -p "$unit_dir"
install -m 0644 /dev/stdin "$unit_dir/vag.service" <<'UNIT'
[Unit]
Description=VPS Agent Gateway
After=network.target

[Service]
EnvironmentFile=%h/.vag/env
ExecStart=/usr/bin/node %h/.vag/bin/vag.mjs serve
Restart=on-failure
UMask=0077

[Install]
WantedBy=default.target
UNIT

sudo loginctl enable-linger "$vag_user"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
bus_deadline=$((SECONDS + 5))
until [[ -S $XDG_RUNTIME_DIR/bus ]]; do
  ((SECONDS < bus_deadline)) || fail "The systemd user bus did not become ready at $XDG_RUNTIME_DIR/bus."
  sleep 0.2
done
systemctl --user daemon-reload
systemctl --user enable --now vag
systemctl --user restart vag
if [[ $with_desktop == true ]]; then
  desktop_args=()
  [[ -t 0 && -t 1 ]] || desktop_args+=(--non-interactive)
  /usr/bin/node "$vag_dir/bin/vag.mjs" desktop setup "${desktop_args[@]}"
fi
doctor_status=0
/usr/bin/node "$vag_dir/bin/vag.mjs" doctor || doctor_status=$?
if [[ $(timedatectl show --property=Timezone --value 2>/dev/null || true) == Etc/UTC ]] &&
    ! grep -Eq '^[[:space:]]*VAG_TZ[[:space:]]*=' "$vag_dir/env"; then
  printf '\n%s\n' 'Timezone is Etc/UTC. Set VAG_TZ in ~/.vag/env to match the VPS egress time zone, then run systemctl --user restart vag.'
fi
printf '\n%s\n' 'ssh -N -L 127.0.0.1:18000:127.0.0.1:8000 user@your-vps'
exit "$doctor_status"
