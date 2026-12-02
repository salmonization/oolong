#!/bin/sh
set -eu

export LC_ALL=C

OOLONG_REPO="${OOLONG_REPO:-salmonization/oolong}"
OOLONG_VERSION="${OOLONG_VERSION:-latest}"
XRAY_VERSION="${XRAY_VERSION:-latest}"
XRAY_REPO="XTLS/Xray-core"

DASH_URL=""
TOKEN="${OOLONG_TOKEN:-}"
VLESS_NODE=""
TUIC_NODE=""
NO_START=0
TMPDIR_WORK=""

usage() {
	cat <<'EOF'
Usage: sudo sh install.sh --dash <url> --token <token> [options]

Install the oolong agent, official xray, and sing-box (with_quic, with_v2ray_api),
write /etc/oolong/oolong.yaml and /etc/systemd/system/oolong.service, check for
port/service conflicts, and enable oolong.service.

Required:
  --dash <url>            Dash base URL (e.g. https://dash.example.com)
  --token <token>         Agent token from dash (or set OOLONG_TOKEN env var)
  --vless <node-id>       VLESS node ID (at least one of --vless or --tuic)
  --tuic <node-id>        TUIC node ID (at least one of --vless or --tuic)

Options:
  --repo <owner/repo>     GitHub repo for oolong releases (default: salmonization/oolong)
  --oolong-version <tag>  oolong release tag to install (default: latest)
  --xray-version <tag>    Xray-core release tag to install (default: latest)
  --no-start              Install and reload systemd without starting oolong.service
  -h, --help              Show this help message
EOF
}

die() {
	printf 'error: %s\n' "$*" >&2
	exit 1
}

warn() {
	printf 'warning: %s\n' "$*" >&2
}

info() {
	printf '==> %s\n' "$*"
}

cleanup() {
	if [ -n "$TMPDIR_WORK" ] && [ -d "$TMPDIR_WORK" ]; then
		rm -rf "$TMPDIR_WORK"
	fi
}

trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

require_arg() {
	if [ "$#" -lt 2 ] || [ -z "$2" ]; then
		die "missing value for $1"
	fi
}

parse_args() {
	while [ "$#" -gt 0 ]; do
		case "$1" in
			--dash)
				require_arg "$@"
				DASH_URL="$2"
				shift 2
				;;
			--dash=*)
				DASH_URL="${1#--dash=}"
				shift
				;;
			--token)
				require_arg "$@"
				TOKEN="$2"
				shift 2
				;;
			--token=*)
				TOKEN="${1#--token=}"
				shift
				;;
			--vless)
				require_arg "$@"
				VLESS_NODE="$2"
				shift 2
				;;
			--vless=*)
				VLESS_NODE="${1#--vless=}"
				shift
				;;
			--tuic)
				require_arg "$@"
				TUIC_NODE="$2"
				shift 2
				;;
			--tuic=*)
				TUIC_NODE="${1#--tuic=}"
				shift
				;;
			--repo)
				require_arg "$@"
				OOLONG_REPO="$2"
				shift 2
				;;
			--repo=*)
				OOLONG_REPO="${1#--repo=}"
				shift
				;;
			--oolong-version)
				require_arg "$@"
				OOLONG_VERSION="$2"
				shift 2
				;;
			--oolong-version=*)
				OOLONG_VERSION="${1#--oolong-version=}"
				shift
				;;
			--xray-version)
				require_arg "$@"
				XRAY_VERSION="$2"
				shift 2
				;;
			--xray-version=*)
				XRAY_VERSION="${1#--xray-version=}"
				shift
				;;
			--no-start)
				NO_START=1
				shift
				;;
			-h | --help)
				usage
				exit 0
				;;
			*)
				die "unknown option: $1 (use --help for usage)"
				;;
		esac
	done
}

validate_node_id() {
	_flag="$1"
	_val="$2"
	if [ "${#_val}" -lt 2 ] || [ "${#_val}" -gt 63 ]; then
		die "$_flag must be 2 to 63 characters: $_val"
	fi
	case "$_val" in
		[a-z0-9]*) ;;
		*) die "$_flag must start with a lowercase letter or digit: $_val" ;;
	esac
	case "$_val" in
		*[!a-z0-9-]*)
			die "$_flag may only contain lowercase letters, digits, and '-': $_val"
			;;
	esac
}

validate_no_ws_or_ctrl() {
	_flag="$1"
	_val="$2"
	if [ "$(printf '%s\n' "$_val" | wc -l)" -ne 1 ]; then
		die "$_flag must not contain newlines"
	fi
	if printf '%s\n' "$_val" | grep -q '[[:space:][:cntrl:]]'; then
		die "$_flag must not contain whitespace or control characters"
	fi
}

validate_inputs() {
	[ -n "$DASH_URL" ] || die "--dash is required"
	[ -n "$TOKEN" ] || die "--token is required (or set OOLONG_TOKEN)"
	if [ -z "$VLESS_NODE" ] && [ -z "$TUIC_NODE" ]; then
		die "at least one of --vless or --tuic is required"
	fi

	validate_no_ws_or_ctrl "--dash" "$DASH_URL"
	DASH_URL="${DASH_URL%/}"
	case "$DASH_URL" in
		https://?*) ;;
		http://?*)
			warn "--dash uses plain HTTP; HTTPS is strongly recommended"
			;;
		*)
			die "--dash must start with https:// or http://"
			;;
	esac
	case "$DASH_URL" in
		*\"* | *\'*)
			die "--dash must not contain quotes"
			;;
	esac

	validate_no_ws_or_ctrl "--token" "$TOKEN"

	if [ -n "$VLESS_NODE" ]; then
		validate_node_id "--vless" "$VLESS_NODE"
	fi
	if [ -n "$TUIC_NODE" ]; then
		validate_node_id "--tuic" "$TUIC_NODE"
	fi
	if [ -n "$VLESS_NODE" ] && [ -n "$TUIC_NODE" ] && [ "$VLESS_NODE" = "$TUIC_NODE" ]; then
		die "--vless and --tuic must have distinct node IDs"
	fi

	validate_no_ws_or_ctrl "--repo" "$OOLONG_REPO"
	case "$OOLONG_REPO" in
		*/*/* | /* | */)
			die "--repo must be in owner/repo format: $OOLONG_REPO"
			;;
		*[!A-Za-z0-9._/-]*)
			die "--repo contains invalid characters: $OOLONG_REPO"
			;;
		*/*) ;;
		*)
			die "--repo must be in owner/repo format: $OOLONG_REPO"
			;;
	esac

	validate_no_ws_or_ctrl "--oolong-version" "$OOLONG_VERSION"
	case "$OOLONG_VERSION" in
		*/* | *..*) die "--oolong-version contains invalid characters: $OOLONG_VERSION" ;;
	esac

	validate_no_ws_or_ctrl "--xray-version" "$XRAY_VERSION"
	case "$XRAY_VERSION" in
		*/* | *..*) die "--xray-version contains invalid characters: $XRAY_VERSION" ;;
	esac
}

check_environment() {
	if [ "$(uname -s)" != "Linux" ]; then
		die "this installer only supports Linux"
	fi
	if [ "$(id -u)" -ne 0 ]; then
		die "this script must be run as root (e.g. sudo sh install.sh ...)"
	fi

	case "$(uname -m)" in
		x86_64 | amd64)
			ARCH="amd64"
			XRAY_ARCH="64"
			;;
		aarch64 | arm64)
			ARCH="arm64"
			XRAY_ARCH="arm64-v8a"
			;;
		*)
			die "unsupported architecture: $(uname -m) (supported: amd64, arm64)"
			;;
	esac

	for _cmd in curl sha256sum awk sed grep mktemp useradd systemctl; do
		command -v "$_cmd" >/dev/null 2>&1 || die "missing required command: $_cmd"
	done

	if command -v unzip >/dev/null 2>&1; then
		UNZIP_METHOD="unzip"
	elif command -v bsdtar >/dev/null 2>&1; then
		UNZIP_METHOD="bsdtar"
	elif command -v python3 >/dev/null 2>&1; then
		UNZIP_METHOD="python3"
	else
		die "missing required command: unzip (install unzip and retry)"
	fi
}

ensure_user() {
	if ! id -u oolong >/dev/null 2>&1; then
		info "Creating system user 'oolong'"
		if [ -x /usr/sbin/nologin ]; then
			_nologin="/usr/sbin/nologin"
		elif [ -x /sbin/nologin ]; then
			_nologin="/sbin/nologin"
		else
			_nologin="/bin/false"
		fi
		useradd -r -M -d /var/lib/oolong -s "$_nologin" -U oolong
	fi

	mkdir -p /var/lib/oolong
	chown oolong:oolong /var/lib/oolong
	chmod 0700 /var/lib/oolong
}

resolve_release_tag() {
	_repo="$1"
	_ver="$2"
	if [ "$_ver" != "latest" ]; then
		printf '%s\n' "$_ver"
		return
	fi

	_url="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/${_repo}/releases/latest")" \
		|| die "failed to resolve latest release for ${_repo}"
	_tag="${_url##*/}"
	if [ -z "$_tag" ] || [ "$_tag" = "latest" ] || [ "$_tag" = "releases" ]; then
		die "no published release found for ${_repo}"
	fi
	printf '%s\n' "$_tag"
}

download_file() {
	_url="$1"
	_dest="$2"
	curl -fsSL --retry 3 --retry-delay 2 -o "$_dest" "$_url" \
		|| die "failed to download ${_url}"
}

verify_sha256() {
	_file="$1"
	_expected="$(printf '%s' "$2" | tr 'A-F' 'a-f')"
	if [ "${#_expected}" -ne 64 ]; then
		die "invalid SHA-256 digest for ${_file}: ${_expected}"
	fi
	case "$_expected" in
		*[!0-9a-f]*)
			die "invalid SHA-256 digest for ${_file}: ${_expected}"
			;;
	esac

	_actual="$(sha256sum "$_file" | awk '{print tolower($1)}')"
	if [ "$_actual" != "$_expected" ]; then
		die "SHA-256 mismatch for ${_file} (expected ${_expected}, got ${_actual})"
	fi
}

lookup_sha256sums() {
	_sums="$1"
	_name="$2"
	awk -v name="$_name" '
		{
			sub(/\r$/, "")
			f = $2
			sub(/^\*/, "", f)
			if (f == name) {
				print $1
				found = 1
				exit
			}
		}
		END { if (!found) exit 1 }
	' "$_sums"
}

parse_xray_dgst() {
	_dgst="$1"
	awk '
		{ sub(/\r$/, "") }
		/^SHA2-256=/ || /^SHA256=/ {
			sub(/^SHA2?-?256=[[:space:]]*/, "")
			gsub(/[[:space:]]+$/, "")
			print
			found = 1
			exit
		}
		END { if (!found) exit 1 }
	' "$_dgst"
}

extract_zip() {
	_zip="$1"
	_outdir="$2"
	mkdir -p "$_outdir"
	case "$UNZIP_METHOD" in
		unzip)
			unzip -q -o "$_zip" -d "$_outdir"
			;;
		bsdtar)
			bsdtar -xf "$_zip" -C "$_outdir"
			;;
		python3)
			python3 -c '
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as zf:
    zf.extractall(sys.argv[2])
' "$_zip" "$_outdir"
			;;
	esac
}

atomic_install() {
	_src="$1"
	_dest="$2"
	_mode="$3"
	_owner="$4"
	_dir="$(dirname "$_dest")"
	_tmp="${_dest}.tmp.$$"
	mkdir -p "$_dir"
	cp "$_src" "$_tmp"
	chown "$_owner" "$_tmp"
	chmod "$_mode" "$_tmp"
	mv -f "$_tmp" "$_dest"
}

install_binaries() {
	TMPDIR_WORK="$(mktemp -d)"

	_oolong_tag="$(resolve_release_tag "$OOLONG_REPO" "$OOLONG_VERSION")"
	_oolong_base="https://github.com/${OOLONG_REPO}/releases/download/${_oolong_tag}"
	info "Downloading oolong and sing-box (${_oolong_tag}, linux/${ARCH})"

	_sums="${TMPDIR_WORK}/SHA256SUMS"
	_oolong_asset="oolong-linux-${ARCH}"
	_singbox_asset="sing-box-linux-${ARCH}"

	download_file "${_oolong_base}/SHA256SUMS" "$_sums"
	download_file "${_oolong_base}/${_oolong_asset}" "${TMPDIR_WORK}/${_oolong_asset}"
	download_file "${_oolong_base}/${_singbox_asset}" "${TMPDIR_WORK}/${_singbox_asset}"

	_oolong_sha="$(lookup_sha256sums "$_sums" "$_oolong_asset")" \
		|| die "${_oolong_asset} not found in SHA256SUMS"
	verify_sha256 "${TMPDIR_WORK}/${_oolong_asset}" "$_oolong_sha"

	_singbox_sha="$(lookup_sha256sums "$_sums" "$_singbox_asset")" \
		|| die "${_singbox_asset} not found in SHA256SUMS"
	verify_sha256 "${TMPDIR_WORK}/${_singbox_asset}" "$_singbox_sha"

	_xray_tag="$(resolve_release_tag "$XRAY_REPO" "$XRAY_VERSION")"
	_xray_base="https://github.com/${XRAY_REPO}/releases/download/${_xray_tag}"
	_xray_zip="Xray-linux-${XRAY_ARCH}.zip"
	info "Downloading Xray-core (${_xray_tag}, linux/${XRAY_ARCH})"

	download_file "${_xray_base}/${_xray_zip}" "${TMPDIR_WORK}/${_xray_zip}"
	download_file "${_xray_base}/${_xray_zip}.dgst" "${TMPDIR_WORK}/${_xray_zip}.dgst"

	_xray_sha="$(parse_xray_dgst "${TMPDIR_WORK}/${_xray_zip}.dgst")" \
		|| die "failed to parse SHA-256 from ${_xray_zip}.dgst"
	verify_sha256 "${TMPDIR_WORK}/${_xray_zip}" "$_xray_sha"

	extract_zip "${TMPDIR_WORK}/${_xray_zip}" "${TMPDIR_WORK}/xray"
	[ -f "${TMPDIR_WORK}/xray/xray" ] || die "xray binary not found inside ${_xray_zip}"

	info "Installing binaries to /usr/local/bin"
	atomic_install "${TMPDIR_WORK}/${_oolong_asset}" /usr/local/bin/oolong 0755 root:root
	atomic_install "${TMPDIR_WORK}/${_singbox_asset}" /usr/local/bin/sing-box 0755 root:root
	atomic_install "${TMPDIR_WORK}/xray/xray" /usr/local/bin/xray 0755 root:root

	for _dat in geoip.dat geosite.dat; do
		if [ -f "${TMPDIR_WORK}/xray/${_dat}" ]; then
			atomic_install "${TMPDIR_WORK}/xray/${_dat}" "/usr/local/share/xray/${_dat}" 0644 root:root
		fi
	done
}

yaml_quote() {
	printf "'%s'" "$(printf '%s\n' "$1" | sed "s/'/''/g")"
}

write_config() {
	info "Writing /etc/oolong/oolong.yaml"
	mkdir -p /etc/oolong
	chown root:oolong /etc/oolong
	chmod 0750 /etc/oolong

	_cfg_tmp="/etc/oolong/.oolong.yaml.tmp.$$"
	(
		umask 077
		{
			printf 'dash: %s\n' "$DASH_URL"
			printf 'token: %s\n' "$(yaml_quote "$TOKEN")"
			printf 'nodes:\n'
			if [ -n "$VLESS_NODE" ]; then
				printf '  vless: %s\n' "$VLESS_NODE"
			fi
			if [ -n "$TUIC_NODE" ]; then
				printf '  tuic: %s\n' "$TUIC_NODE"
			fi
		} >"$_cfg_tmp"
	)
	chown oolong:oolong "$_cfg_tmp"
	chmod 0600 "$_cfg_tmp"
	mv -f "$_cfg_tmp" /etc/oolong/oolong.yaml
}

write_service() {
	info "Writing /etc/systemd/system/oolong.service"
	_svc_tmp="/etc/systemd/system/.oolong.service.tmp.$$"
	cat <<'EOF' >"$_svc_tmp"
[Unit]
Description=oolong proxy node agent
After=network-online.target
Wants=network-online.target

[Service]
User=oolong
ExecStart=/usr/local/bin/oolong -c /etc/oolong/oolong.yaml
Restart=always
RestartSec=5
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
StateDirectory=oolong
StateDirectoryMode=0700
LimitNOFILE=1048576

[Install]
WantedBy=multi-user.target
EOF
	chown root:root "$_svc_tmp"
	chmod 0644 "$_svc_tmp"
	mv -f "$_svc_tmp" /etc/systemd/system/oolong.service
}

check_conflicts() {
	_found=0

	for _svc in xray.service sing-box.service; do
		if systemctl is-active --quiet "$_svc" 2>/dev/null \
			|| systemctl is-enabled --quiet "$_svc" 2>/dev/null; then
			warn "existing ${_svc} is active or enabled; disable it to avoid port conflicts:"
			warn "  systemctl disable --now ${_svc}"
			_found=1
		fi
	done

	if command -v ss >/dev/null 2>&1; then
		_port443="$(ss -ltnup 2>/dev/null | awk 'NR > 1 && $5 ~ /:443$/')"
		if [ -n "$_port443" ]; then
			warn "port 443 is currently in use:"
			printf '%s\n' "$_port443" >&2
			_found=1
		fi
	else
		warn "'ss' command not found; skipping port 443 conflict check"
	fi

	if [ "$_found" -eq 1 ]; then
		warn "See coexistence options (DESIGN.md section 7):"
		warn "  https://github.com/${OOLONG_REPO}/blob/main/docs/DESIGN.md"
	fi
}

enable_service() {
	systemctl daemon-reload
	if [ "$NO_START" -eq 1 ]; then
		info "Installed oolong.service without starting (--no-start)"
		info "Start it when ready: systemctl enable --now oolong"
		return
	fi

	info "Enabling and starting oolong.service"
	if systemctl is-active --quiet oolong.service 2>/dev/null; then
		systemctl enable oolong.service
		systemctl restart oolong.service
	else
		systemctl enable --now oolong.service
	fi
}

main() {
	parse_args "$@"
	validate_inputs
	check_environment
	ensure_user
	install_binaries
	write_config
	write_service
	check_conflicts
	enable_service
	info "Done"
}

main "$@"
