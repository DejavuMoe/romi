#!/bin/sh
# romi Agent native installer.
#
# This script is also embedded in the Hub binary and served from /install.sh.
# It never receives a permanent token in argv: the token is read from stdin or
# prompted for on the terminal, then written atomically to a 0600 environment
# file that systemd injects into the unprivileged Agent process.
set -eu
umask 077

AGENT_USER=romi-agent
AGENT_GROUP=romi-agent

SERVER=
TOKEN_MODE=prompt
REGISTER_KEY=
TOKEN=
INTERVAL=5
IFACE=
IFACE_SET=0
ROOT_PREFIX=
START=1
REQUIRE_SYSTEMD=0
INIT_SYSTEM=auto
SERVICE_NAME=romi-agent
LIBC=auto
# The GNU Agent is built on the Debian 12 baseline and the release build
# (scripts/platform_build.py) refuses any symbol newer than GLIBC_2.36, so 2.36
# is the oldest glibc the release guarantees. Older or absent glibc gets the
# static musl build, which has no libc requirement.
GNU_MIN_GLIBC_MAJOR=2
GNU_MIN_GLIBC_MINOR=36

die() {
    printf 'romi-agent-install: %s\n' "$*" >&2
    exit 1
}

usage() {
    cat >&2 <<'USAGE'
Usage: install.sh --server https://hub.example.com [options]

Options:
  --server URL            Hub HTTPS origin (http:// is accepted only for loopback)
  --token-stdin           read the permanent node token from stdin
  --register-key KEY      exchange a short-lived registration key for a token
  --interval SECONDS      report interval, 3-60 (default 5)
  --iface LIST             traffic interfaces, comma separated; -name excludes one
  --root-prefix DIR       test mode: install under DIR, no users or systemd
  --no-start              stage files without starting the service
  --init SYSTEM          auto, systemd or openrc (default auto)
  --libc LIBC             auto, gnu or musl (default auto: gnu only on glibc 2.36+)
  --require-systemd       fail unless systemctl is available
  -h, --help              show this help
USAGE
}

need_value() {
    [ "$#" -ge 2 ] || die "$1 needs a value"
}

systemd_analyze_verify() {
    _unit=$1
    _name=${_unit##*/}
    _status=0
    _output=$(systemd-analyze verify "$_unit" 2>&1) || _status=$?
    _status=${_status:-0}
    if [ "$_status" -eq 0 ]; then
        return 0
    fi
    # systemd-analyze verify recurses into host units. Ignore failures that do
    # not name this generated unit, but never hide a failure that implicates
    # it.
    case "$_output" in
        *"$_unit"*|*"$_name"*)
            printf '%s\n' "$_output" >&2
            return 1
            ;;
    esac
    return 0
}

validate_server() {
    _raw=$1
    [ -n "$_raw" ] || die "server URL is empty"
    case "$_raw" in
        *[![:graph:]]*) die "server URL contains whitespace or control characters" ;;
    esac
    case "$_raw" in
        https://*) _scheme=https; _rest=${_raw#https://} ;;
        http://*) _scheme=http; _rest=${_raw#http://} ;;
        *) die "server URL must start with https://" ;;
    esac
    [ -n "$_rest" ] || die "server URL has no host"
    _authority=${_rest%%/*}
    _path=${_rest#"$_authority"}
    [ -n "$_authority" ] || die "server URL has no host"
    case "$_authority" in
        *@*) die "server URL must not contain userinfo" ;;
    esac
    case "$_authority" in
        *\?*|*#*) die "server URL must not contain a query or fragment" ;;
    esac
    case "$_path" in
        ""|"/") ;;
        *) die "server URL must not contain a path" ;;
    esac
    _host=$_authority
    case "$_host" in
        \[*\]*) _host=${_host#\[}; _host=${_host%%\]*} ;;
        *:*) _host=${_host%:*} ;;
    esac
    [ -n "$_host" ] || die "server URL has no host"
    case "$_scheme:$_host" in
        https:*) ;;
        http:127.0.0.1|http:localhost|http:::1) ;;
        *) die "plain HTTP is only allowed for loopback; use an HTTPS Hub origin" ;;
    esac
    SERVER=${_raw%/}
    SCHEME=$_scheme
}

curl_fetch() {
    _url=$1
    _out=$2
    if [ "$SCHEME" = https ]; then
        curl -fsSL --proto '=https' --proto-redir '=https' -o "$_out" "$_url"
    else
        curl -fsSL --proto '=http' --proto-redir '=http' -o "$_out" "$_url"
    fi
}

curl_register() {
    _out=$1
    _key=$2
    if [ "$SCHEME" = https ]; then
        curl -fsSL --proto '=https' --proto-redir '=https' -o "$_out" \
            --request POST \
            --header "Authorization: Bearer $_key" \
            --data-binary "$(hostname)" \
            "$SERVER/api/agent/register"
    else
        curl -fsSL --proto '=http' --proto-redir '=http' -o "$_out" \
            --request POST \
            --header "Authorization: Bearer $_key" \
            --data-binary "$(hostname)" \
            "$SERVER/api/agent/register"
    fi
}

# Read one string field from the compact JSON produced by the Hub.
json_string_field() {
    _file=$1
    _key=$2
    tr -d '\n' < "$_file" | sed -n 's/.*"'"$_key"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1
}

json_number_field() {
    _file=$1
    _key=$2
    tr -d '\n' < "$_file" | sed -n 's/.*"'"$_key"'"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' | head -n 1
}

# Print the host glibc version as MAJOR.MINOR, or nothing when no glibc is
# found. getconf answers on every glibc system; ldd is the fallback for hosts
# without getconf. musl's ldd prints "musl libc" and is not mistaken for glibc.
glibc_version() {
    _v=$(getconf GNU_LIBC_VERSION 2>/dev/null) || _v=
    case "$_v" in
        glibc\ *) _v=${_v#glibc } ;;
        *)
            _v=$(ldd --version 2>&1 | head -n 1) || _v=
            case "$_v" in
                *GLIBC*|*"GNU libc"*|*"GNU C Library"*) _v=${_v##* } ;;
                *) _v= ;;
            esac
            ;;
    esac
    case "$_v" in *.*) ;; *) return 0 ;; esac
    _major=${_v%%.*}
    _minor=${_v#*.}
    _minor=${_minor%%[!0-9]*}
    case "$_major" in ''|*[!0-9]*) return 0 ;; esac
    case "$_minor" in ''|*[!0-9]*) return 0 ;; esac
    printf '%s.%s\n' "$_major" "$_minor"
}

# Decide between the GNU and the static musl Agent. An explicit --libc wins.
select_libc() {
    if [ "$LIBC" != auto ]; then
        REQUEST_LIBC=$LIBC
        return
    fi
    if [ -e /etc/alpine-release ]; then
        REQUEST_LIBC=musl
        return
    fi
    _found=$(glibc_version)
    if [ -z "$_found" ]; then
        REQUEST_LIBC=musl
        printf 'romi-agent-install: no glibc detected; installing the static musl Agent\n'
        return
    fi
    _major=${_found%%.*}
    _minor=${_found#*.}
    if [ "$_major" -gt "$GNU_MIN_GLIBC_MAJOR" ] \
        || { [ "$_major" -eq "$GNU_MIN_GLIBC_MAJOR" ] && [ "$_minor" -ge "$GNU_MIN_GLIBC_MINOR" ]; }; then
        REQUEST_LIBC=gnu
    else
        REQUEST_LIBC=musl
        printf 'romi-agent-install: glibc %s is older than the %s.%s the GNU Agent needs; installing the static musl Agent\n' \
            "$_found" "$GNU_MIN_GLIBC_MAJOR" "$GNU_MIN_GLIBC_MINOR"
    fi
}

# Explain a failed `romi-agent --version`: show what the binary or the shell
# printed, then name the likely cause instead of a bare "cannot execute".
self_check_failed() {
    _status=$1
    _err=$2
    if [ -s "$_err" ]; then
        printf 'romi-agent-install: the Agent self-check printed:\n' >&2
        sed 's/^/    /' "$_err" >&2
    fi
    if grep -q 'GLIBC_[0-9]' "$_err"; then
        die "the $REQUEST_TARGET Agent needs a newer glibc than this host provides; rerun with --libc musl"
    fi
    if grep -qi 'exec format error' "$_err"; then
        die "this host cannot execute the $REQUEST_TARGET Agent (wrong binary format)"
    fi
    if [ "$_status" -eq 126 ] || grep -qi 'permission denied' "$_err"; then
        die "permission denied executing the Agent under $OPT_RELEASES; the filesystem may be mounted noexec or a security policy blocks it"
    fi
    if [ "$_status" -eq 127 ]; then
        die "the $REQUEST_TARGET Agent cannot start on this host (its program interpreter or a library is missing); rerun with --libc musl"
    fi
    die "the downloaded Agent failed its --version self-check (exit status $_status)"
}

write_unit() {
    _dst=$1
    if [ "$INIT_SYSTEM" = openrc ]; then
        cat > "$WORK/romi-agent.openrc.in" <<'OPENRC'
#!/sbin/openrc-run
description="romi monitoring Agent"
supervisor="supervise-daemon"
command="@ROMI_AGENT_BIN@"
command_user="romi-agent:romi-agent"
pidfile="/run/romi-agent.pid"
respawn_delay=5
respawn_max=0
retry="TERM/15/KILL/5"
output_log="/var/log/romi-agent.log"
error_log="/var/log/romi-agent.log"
umask=0077

depend() { need net; }
start_pre() {
    checkpath -f -m 0600 -o "$command_user" "$output_log" || return 1
    while IFS= read -r line; do
        case "$line" in
            ROMI_SERVER=*|ROMI_TOKEN=*|ROMI_INTERVAL=*|ROMI_IFACE=*) export "$line" ;;
        esac
    done < "@ROMI_AGENT_ENV@"
}
OPENRC
        sed -e "s|@ROMI_AGENT_BIN@|$OPT_CURRENT/romi-agent|g" \
            -e "s|@ROMI_AGENT_ENV@|$AGENT_ENV|g" \
            "$WORK/romi-agent.openrc.in" > "$_dst"
        return
    fi
    # Always use the embedded unit. The Hub-served installer runs from a
    # mktemp file in a world-writable directory, so a sibling template there
    # could have been planted by any local user and would be installed as root.
    cat > "$WORK/romi-agent.service.in" <<'UNIT'
[Unit]
Description=romi Agent
Documentation=https://github.com/DejavuMoe/romi
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=romi-agent
Group=romi-agent
UMask=0077
EnvironmentFile=@ROMI_AGENT_ENV@
ExecStart=@ROMI_AGENT_BIN@
Restart=always
RestartSec=5s
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectSystem=strict
ProtectHome=read-only
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes
CapabilityBoundingSet=
AmbientCapabilities=
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK

[Install]
WantedBy=multi-user.target
UNIT
    sed -e "s|@ROMI_AGENT_BIN@|$OPT_CURRENT/romi-agent|g" \
        -e "s|@ROMI_AGENT_ENV@|$AGENT_ENV|g" \
        "$WORK/romi-agent.service.in" > "$_dst"
}

validate_iface() {
    _spec=$1
    [ -z "$_spec" ] && return 0
    _rest=$_spec
    while :; do
        case "$_rest" in
            *,*) _entry=${_rest%%,*}; _rest=${_rest#*,}; _more=1 ;;
            *) _entry=$_rest; _rest=; _more=0 ;;
        esac
        [ -n "$_entry" ] || die "--iface contains an empty interface name"
        case "$_entry" in
            -*) _name=${_entry#-} ;;
            *) _name=$_entry ;;
        esac
        [ -n "$_name" ] || die "--iface contains an empty interface name"
        case "$_name" in
            -*) die "--iface exclusions may have only one leading '-'" ;;
            *[!A-Za-z0-9_.:@+-]*) die "--iface contains unsupported interface-name characters" ;;
        esac
        [ "$_more" = 1 ] || break
    done
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --server)
            need_value "$@"; SERVER=$2; shift 2 ;;
        --token-stdin)
            TOKEN_MODE=token_stdin; shift ;;
        --register-key)
            need_value "$@"; REGISTER_KEY=$2; TOKEN_MODE=register_key; shift 2 ;;
        --interval)
            need_value "$@"; INTERVAL=$2; shift 2 ;;
        --iface)
            need_value "$@"; IFACE=$2; IFACE_SET=1; shift 2 ;;
        --root-prefix)
            need_value "$@"; ROOT_PREFIX=$2; shift 2 ;;
        --no-start)
            START=0; shift ;;
        --init)
            need_value "$@"; INIT_SYSTEM=$2; shift 2 ;;
        --libc)
            need_value "$@"; LIBC=$2; shift 2 ;;
        --require-systemd)
            REQUIRE_SYSTEMD=1; shift ;;
        -h|--help)
            usage; exit 0 ;;
        *)
            die "unknown argument: $1" ;;
    esac
done

[ -n "$SERVER" ] || die "--server is required"
case "$INTERVAL" in
    ''|*[!0-9]*) die "--interval must be a whole number from 3 to 60" ;;
esac
if [ "$INTERVAL" -ge 3 ] 2>/dev/null && [ "$INTERVAL" -le 60 ]; then
    :
else
    die "--interval must be 3-60"
fi

case "$ROOT_PREFIX" in
    *'&'*|*'|'*|*[[:space:]]*) die "--root-prefix may not contain whitespace, & or |" ;;
esac
if [ -z "$ROOT_PREFIX" ]; then
    [ "$(id -u)" = 0 ] || die "must run as root; use --root-prefix for a test installation"
else
    START=0
    ROOT_PREFIX=${ROOT_PREFIX%/}
fi
if [ "$REQUIRE_SYSTEMD" = 1 ]; then INIT_SYSTEM=systemd; fi
case "$INIT_SYSTEM" in
    auto)
        if command -v systemctl >/dev/null 2>&1; then INIT_SYSTEM=systemd
        elif command -v rc-service >/dev/null 2>&1; then INIT_SYSTEM=openrc
        elif [ -n "$ROOT_PREFIX" ]; then INIT_SYSTEM=systemd
        else die "systemd or OpenRC is required"; fi ;;
    systemd|openrc) ;;
    *) die "--init must be auto, systemd or openrc" ;;
esac
case "$LIBC" in
    auto|gnu|musl) ;;
    *) die "--libc must be auto, gnu or musl" ;;
esac
if [ -z "$ROOT_PREFIX" ] || [ "$REQUIRE_SYSTEMD" = 1 ]; then
    if [ "$INIT_SYSTEM" = systemd ]; then
        command -v systemctl >/dev/null 2>&1 || die "systemd is required (systemctl not found)"
    else
        command -v rc-service >/dev/null 2>&1 || die "OpenRC is required (rc-service not found)"
        command -v supervise-daemon >/dev/null 2>&1 || die "OpenRC supervise-daemon is required"
    fi
fi

service_active() {
    if [ "$INIT_SYSTEM" = systemd ]; then systemctl is-active --quiet "$SERVICE_NAME.service"
    else rc-service "$SERVICE_NAME" status >/dev/null 2>&1; fi
}
service_stop() {
    if [ "$INIT_SYSTEM" = systemd ]; then systemctl stop "$SERVICE_NAME.service"
    else rc-service "$SERVICE_NAME" stop; fi
}
service_start() {
    if [ "$INIT_SYSTEM" = systemd ]; then
        systemctl daemon-reload
        systemctl enable "$SERVICE_NAME.service"
        systemctl restart "$SERVICE_NAME.service"
    else
        rc-update add "$SERVICE_NAME" default
        rc-service "$SERVICE_NAME" restart
    fi
}
# What the service has written since it was started: `$1` is that moment in
# epoch seconds, `$2` the size its OpenRC log had then.
service_log() {
    if [ "$INIT_SYSTEM" = systemd ]; then
        journalctl -u "$SERVICE_NAME.service" --since "@$1" -o cat --no-pager 2>/dev/null || true
    else
        tail -c "+$(($2 + 1))" "/var/log/$SERVICE_NAME.log" 2>/dev/null || true
    fi
}
service_diagnostics() {
    if [ "$INIT_SYSTEM" = systemd ]; then
        systemctl status --no-pager "$SERVICE_NAME.service" >&2 || true
        journalctl -u "$SERVICE_NAME.service" -n 30 --no-pager >&2 || true
    else
        rc-service "$SERVICE_NAME" status >&2 || true
        tail -n 30 "/var/log/$SERVICE_NAME.log" >&2 || true
    fi
}

command -v curl >/dev/null 2>&1 || die "curl is required"
command -v sha256sum >/dev/null 2>&1 || die "sha256sum is required"

WORK=$(mktemp -d "${TMPDIR:-/tmp}/romi-agent-install.XXXXXX") || die "cannot create a temporary directory"
SELF_CHECK=
trap 'rm -rf "$WORK"; [ -z "$SELF_CHECK" ] || rm -f "$SELF_CHECK"' EXIT HUP INT TERM

validate_server "$SERVER"

# Paths are all under ROOT_PREFIX in test mode, so a CI run cannot touch the
# real host. Production leaves ROOT_PREFIX empty.
#
# Under /opt/romi/agent rather than /opt/romi: the hub installs its own release
# beside this one whenever the hub's host is also monitored, and one shared
# `current` symlink cannot point at both.
OPT_ROOT="$ROOT_PREFIX/opt/romi/agent"
OPT_RELEASES="$OPT_ROOT/releases"
OPT_CURRENT="$OPT_ROOT/current"
ETC_DIR="$ROOT_PREFIX/etc/romi"
AGENT_ENV="$ETC_DIR/agent.env"
UNIT_PATH="$ROOT_PREFIX/etc/systemd/system/romi-agent.service"
UNIT_MODE=0644
if [ "$INIT_SYSTEM" = openrc ]; then
    UNIT_PATH="$ROOT_PREFIX/etc/init.d/romi-agent"
    UNIT_MODE=0755
fi

# Preserve an existing interface policy across an ordinary reinstall/upgrade.
# Passing --iface explicitly, including an empty value, replaces it.
if [ "$IFACE_SET" = 0 ] && [ -r "$AGENT_ENV" ]; then
    IFACE=$(sed -n 's/^ROMI_IFACE=//p' "$AGENT_ENV" | head -n 1)
fi
validate_iface "$IFACE"

REQUEST_ARCH=$(uname -m)
case "$REQUEST_ARCH" in x86_64|aarch64) ;; *) die "unsupported host architecture: $REQUEST_ARCH" ;; esac
select_libc
REQUEST_TARGET="$REQUEST_ARCH-unknown-linux-$REQUEST_LIBC"
curl_fetch "$SERVER/api/agent/distribution?target=$REQUEST_TARGET" "$WORK/distribution.json" \
    || die "cannot fetch the Hub Agent distribution metadata for $REQUEST_TARGET"

distribution_version=$(json_string_field "$WORK/distribution.json" version)
architecture=$(json_string_field "$WORK/distribution.json" architecture)
distribution_target=$(json_string_field "$WORK/distribution.json" target)
sha256=$(json_string_field "$WORK/distribution.json" sha256)
size=$(json_number_field "$WORK/distribution.json" size)
download=$(json_string_field "$WORK/distribution.json" download)
version=$distribution_version
case "$version" in
    [0-9]*.[0-9]*.[0-9]*) ;;
    *) die "Hub advertises a malformed Agent version: $version" ;;
esac
OPT_VERSION="$OPT_RELEASES/$version"
[ "$architecture" = "$REQUEST_ARCH" ] || die "Hub advertises unsupported architecture: $architecture"
[ "$distribution_target" = "$REQUEST_TARGET" ] || die "Hub advertises unsupported target: $distribution_target"
case "$sha256" in
    ''|*[!0-9a-f]*) die "Hub distribution metadata carries an invalid SHA-256" ;;
esac
[ "${#sha256}" -eq 64 ] || die "Hub distribution metadata carries an invalid SHA-256"
case "$size" in
    ''|*[!0-9]*) die "Hub distribution metadata carries an invalid size" ;;
esac
[ "$download" = "/agent/v$version/$REQUEST_TARGET" ] || die "Hub distribution advertises an unexpected download path: $download"

curl_fetch "$SERVER$download" "$WORK/romi-agent" || die "cannot download the Agent binary"
actual_size=$(wc -c < "$WORK/romi-agent" | tr -d ' ')
[ "$actual_size" = "$size" ] || die "downloaded Agent has size $actual_size, expected $size"
actual_sha=$(sha256sum "$WORK/romi-agent" | cut -d' ' -f1)
[ "$actual_sha" = "$sha256" ] || die "downloaded Agent SHA-256 does not match Hub metadata"
chmod 0755 "$WORK/romi-agent"

# The shared parent is named on its own line, for the reason the Hub installer
# gives: this script also runs under `umask 077`, and an intermediate directory
# created as a side effect of the component path would be owner-only, leaving
# the service account unable to traverse /opt/romi to reach its own binary.
install -d -m 0755 "$(dirname "$OPT_ROOT")"
install -d -m 0755 "$OPT_ROOT" "$OPT_RELEASES"

# Self-check the binary from the filesystem the service will run it from, not
# from $WORK: /tmp is commonly mounted noexec, which failed the check for a
# binary that would have run, while a noexec /opt would stop the service too.
# This runs before a registration key is spent or anything else is written.
SELF_CHECK="$OPT_RELEASES/.romi-agent.check.$$"
install -m 0700 "$WORK/romi-agent" "$SELF_CHECK"
check_status=0
reported=$("$SELF_CHECK" --version 2>"$WORK/self-check.err") || check_status=$?
rm -f "$SELF_CHECK"
SELF_CHECK=
if [ "$check_status" -ne 0 ]; then
    self_check_failed "$check_status" "$WORK/self-check.err"
fi
[ "$reported" = "romi-agent $version" ] || die "downloaded Agent reports '$reported', expected 'romi-agent $version'"

# A registration key is only checked for shape here. It is exchanged further
# down, once everything that can fail on this host has succeeded: each exchange
# creates a node on the Hub, and one made before a failed install would leave a
# node whose token nothing kept.
case "$TOKEN_MODE" in
    register_key)
        [ -n "$REGISTER_KEY" ] || die "registration key is empty"
        case "$REGISTER_KEY" in
            *[!A-Za-z0-9._-]*) die "registration key contains unsupported characters" ;;
        esac
        ;;
    token_stdin)
        IFS= read -r TOKEN || die "no token on stdin"
        ;;
    *)
        if [ -t 0 ]; then
            printf 'romi node token: ' >&2
            stty -echo 2>/dev/null || true
            IFS= read -r TOKEN || { stty echo 2>/dev/null || true; die "no token entered"; }
            stty echo 2>/dev/null || true
            printf '\n' >&2
        else
            die "no token supplied; use --token-stdin or --register-key"
        fi
        ;;
esac
check_token() {
    [ -n "$TOKEN" ] || die "node token is empty"
    case "$TOKEN" in
        *[!A-Za-z0-9._-]*) die "node token contains unsupported characters" ;;
    esac
}
[ "$TOKEN_MODE" = register_key ] || check_token

# Install versioned files atomically. A failed download never reaches here, and
# an existing same-version directory is reused only if its binary is identical.
if [ -z "$ROOT_PREFIX" ]; then
    if grep -q "^$AGENT_GROUP:" /etc/group; then
        :
    else
        if command -v groupadd >/dev/null 2>&1; then groupadd --system "$AGENT_GROUP"
        else addgroup -S "$AGENT_GROUP"; fi
    fi
    if id -u "$AGENT_USER" >/dev/null 2>&1; then
        :
    else
        if command -v useradd >/dev/null 2>&1; then
            useradd --system --gid "$AGENT_GROUP" --home-dir /var/lib/romi-agent --no-create-home --shell /usr/sbin/nologin "$AGENT_USER"
        else
            adduser -S -D -H -G "$AGENT_GROUP" -h /var/lib/romi-agent -s /sbin/nologin "$AGENT_USER"
        fi
    fi
fi

if [ -e "$OPT_VERSION" ]; then
    [ -x "$OPT_VERSION/romi-agent" ] || die "$OPT_VERSION exists but has no runnable Agent"
    installed_sha=$(sha256sum "$OPT_VERSION/romi-agent" | cut -d' ' -f1)
    [ "$installed_sha" = "$sha256" ] || die "$OPT_VERSION contains a different binary; refusing to replace it"
else
    stage="$OPT_RELEASES/.${version}.tmp.$$"
    [ ! -e "$stage" ] || die "temporary release path already exists: $stage"
    install -d -m 0755 "$stage"
    install -m 0755 "$WORK/romi-agent" "$stage/romi-agent"
    printf '%s\n' "$version" > "$WORK/VERSION"
    install -m 0644 "$WORK/VERSION" "$stage/VERSION"
    printf '{"format":1,"project":"romi","component":"agent","version":"%s","target":"%s","sha256":"%s","size":%s}\n' \
        "$version" "$REQUEST_TARGET" "$actual_sha" "$actual_size" > "$WORK/release.json"
    install -m 0644 "$WORK/release.json" "$stage/release.json"
    mv "$stage" "$OPT_VERSION" || { rm -rf "$stage"; die "cannot install $OPT_VERSION"; }
fi

unit_tmp="$WORK/romi-agent.service"
write_unit "$unit_tmp"
if [ -z "$ROOT_PREFIX" ] && [ "$INIT_SYSTEM" = systemd ] && command -v systemd-analyze >/dev/null 2>&1; then
    verify_unit="$WORK/romi-agent.verify.service"
    sed "s|$OPT_CURRENT/romi-agent|$OPT_VERSION/romi-agent|g" "$unit_tmp" > "$verify_unit"
    systemd_analyze_verify "$verify_unit" || die "generated Agent service unit failed systemd-analyze verify"
fi

# Created only when absent, so installing an agent beside a hub does not relax
# the 0750 root:romi the hub installer chose for this shared directory. The env
# file below carries its own 0600 either way; systemd reads it as root.
[ -d "$ETC_DIR" ] || install -d -m 0750 "$ETC_DIR"

if [ "$TOKEN_MODE" = register_key ]; then
    # A host that already holds a token for this Hub is a node there, and the
    # same command run again -- an upgrade, a changed interval -- keeps it. The
    # key is not spent, so no second node appears for one machine.
    if [ -r "$AGENT_ENV" ] && [ "$(sed -n 's/^ROMI_SERVER=//p' "$AGENT_ENV")" = "$SERVER" ]; then
        TOKEN=$(sed -n 's/^ROMI_TOKEN=//p' "$AGENT_ENV")
    fi
    if [ -n "$TOKEN" ]; then
        printf 'this host is already registered with %s; keeping its node (remove %s to register a new one)\n' \
            "$SERVER" "$AGENT_ENV"
    else
        curl_register "$WORK/register.response" "$REGISTER_KEY" \
            || die "registration key was refused or the Hub is unreachable"
        TOKEN=$(cat "$WORK/register.response")
    fi
    REGISTER_KEY=
    check_token
fi

env_tmp="$ETC_DIR/.agent.env.$$"
umask 077
{
    printf 'ROMI_SERVER=%s\n' "$SERVER"
    printf 'ROMI_TOKEN=%s\n' "$TOKEN"
    printf 'ROMI_INTERVAL=%s\n' "$INTERVAL"
    printf 'ROMI_IFACE=%s\n' "$IFACE"
} > "$env_tmp"
chmod 0600 "$env_tmp"
mv -f "$env_tmp" "$AGENT_ENV"
TOKEN=

install -d -m 0755 "$(dirname "$UNIT_PATH")"
unit_stage="$UNIT_PATH.$$"
[ ! -e "$unit_stage" ] || die "temporary unit path already exists: $unit_stage"
install -m "$UNIT_MODE" "$unit_tmp" "$unit_stage"
if [ -z "$ROOT_PREFIX" ]; then
    chown "root:root" "$unit_stage"
fi
mv -f "$unit_stage" "$UNIT_PATH"

# Stop the old process before the atomic switch; a failed new start leaves the
# previous version directory available for an explicit operator decision.
if [ -z "$ROOT_PREFIX" ] && [ "$START" = 1 ] && service_active; then
    service_stop
fi

# Atomic symlink switch: the previous release directory remains on disk.
link_tmp="$OPT_ROOT/.current.$$"
[ ! -e "$link_tmp" ] || rm -f "$link_tmp"
ln -s "releases/$version" "$link_tmp"
mv -Tf "$link_tmp" "$OPT_CURRENT" || die "cannot atomically switch $OPT_CURRENT"

if [ -n "$ROOT_PREFIX" ] || [ "$START" = 0 ]; then
    printf 'romi Agent %s staged at %s\n' "$version" "$OPT_VERSION"
    if [ "$START" = 0 ]; then
        printf 'service not started (--no-start or test mode)\n'
    fi
    exit 0
fi

started=$(date +%s)
log_size=0
if [ "$INIT_SYSTEM" != systemd ] && [ -f "/var/log/$SERVICE_NAME.log" ]; then
    log_size=$(wc -c < "/var/log/$SERVICE_NAME.log" | tr -d ' ')
fi
service_start

attempt=0
while [ "$attempt" -lt 10 ]; do
    if service_active; then
        break
    fi
    attempt=$((attempt + 1))
    sleep 1
done
if ! service_active; then
    service_diagnostics
    die "romi-agent did not become active; see the service status and journal above"
fi

# A running service is not yet a reporting node: with a wrong token or an
# address the host cannot reach, the Agent stays up and retries. Its own log
# says which, so the outcome is stated here rather than left for the panel.
attempt=0
reason=
while [ "$attempt" -lt 15 ]; do
    log=$(service_log "$started" "$log_size")
    if printf '%s\n' "$log" | grep -qx 'connected'; then
        printf 'romi Agent %s is active and connected to %s\n' "$version" "$SERVER"
        exit 0
    fi
    reason=$(printf '%s\n' "$log" | grep '^session ended: ' | tail -n 1) || true
    [ -z "$reason" ] || break
    attempt=$((attempt + 1))
    sleep 1
done
printf 'romi Agent %s is active\n' "$version"
printf 'warning: it has not connected to %s yet%s; it keeps retrying\n' "$SERVER" "${reason:+ ($reason)}" >&2
exit 0
