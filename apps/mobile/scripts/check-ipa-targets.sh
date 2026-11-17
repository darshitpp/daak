#!/usr/bin/env bash
#
# Check which paid-team targets a built Daak.app embeds.
#
# Usage:
#   check-ipa-targets.sh <path to Daak.app> <off|on> [<entitlements plist>]
#
# The mode is the value of the build setting DAAK_EMBED_PAID_TARGETS.
#   off: the app embeds no .appex. The app requests no App Group and no
#        keychain access group. A free Apple ID can sign this app.
#   on:  the app embeds each paid-team extension in EXPECTED_APPEX.
#
# The script reads the entitlements from the code signature of the app.
# An app built with CODE_SIGNING_ALLOWED=NO has no signature, and Xcode
# writes no .xcent file for it. For that app, give the third argument: the
# entitlements file that CODE_SIGN_ENTITLEMENTS selects for the build. Read it
# with `xcodebuild -showBuildSettings`. package-ipa.sh does this.
# An unsigned app without a third argument has no entitlements to check.
#
# A SIMULATOR app carries the App Group on purpose. The iOS 26 simulator
# keychain grants access only to a process that has an access group. See
# Daak/Daak.simulator.entitlements. That entitlements file never goes into a
# device build. So for a simulator app the script allows the App Group, and it
# says so. The release gate runs this script on the DEVICE archive.
#
# Exit 0: the app obeys the rule for the mode.
# Exit 1: the app breaks the rule, or an argument is not valid.
set -euo pipefail

# Each paid-team extension that the app embeds when the mode is on.
# Tasks 13b and 13c add the widget and the notification content extension.
EXPECTED_APPEX=(DaakShareExtension.appex)

fail() {
  echo "check-ipa-targets: FAIL: $*" >&2
  exit 1
}

[ "$#" -ge 2 ] && [ "$#" -le 3 ] ||
  fail "usage: check-ipa-targets.sh <Daak.app> <off|on> [<entitlements plist>]"

APP="$1"
MODE="$2"
ENT_FILE="${3:-}"

[ -d "$APP" ] || fail "$APP is not a directory."
[ -f "$APP/Info.plist" ] || fail "$APP has no Info.plist."
case "$MODE" in
  off | on) ;;
  *) fail "the mode must be off or on, not '$MODE'." ;;
esac

PLATFORM="$(plutil -extract CFBundleSupportedPlatforms.0 raw -o - "$APP/Info.plist" 2>/dev/null || echo unknown)"

# The entitlements as XML. The code signature is the first source. The third
# argument is the second source.
ENT_XML=""
ENT_SOURCE="none"
if codesign -d "$APP" >/dev/null 2>&1; then
  ENT_XML="$(codesign -d --entitlements - --xml "$APP" 2>/dev/null || true)"
  ENT_SOURCE="code signature"
elif [ -n "$ENT_FILE" ]; then
  [ -f "$ENT_FILE" ] || fail "$ENT_FILE does not exist."
  ENT_XML="$(plutil -convert xml1 -o - "$ENT_FILE")"
  ENT_SOURCE="$ENT_FILE"
fi
if [ -n "$ENT_XML" ]; then
  ENT_XML="$(plutil -convert xml1 -o - - <<<"$ENT_XML")"
fi

has_key() {
  grep -q "<key>$1</key>" <<<"$ENT_XML"
}

APPEX_FOUND="$(find "$APP" -name '*.appex' -type d -prune -print | sed "s|^$APP/||" | sort)"

echo "check-ipa-targets: app: $APP"
echo "check-ipa-targets: platform: $PLATFORM"
echo "check-ipa-targets: mode: $MODE"
echo "check-ipa-targets: entitlements source: $ENT_SOURCE"
echo "check-ipa-targets: embedded .appex: ${APPEX_FOUND:-none}"

if [ "$MODE" = off ]; then
  [ -z "$APPEX_FOUND" ] || fail "the mode is off, but the app embeds: $APPEX_FOUND"
  if has_key keychain-access-groups; then
    fail "the mode is off, but the app requests keychain-access-groups."
  fi
  if has_key com.apple.security.application-groups; then
    if [ "$PLATFORM" = iPhoneSimulator ]; then
      echo "check-ipa-targets: the simulator app has the App Group (simulator keychain). Allowed."
    else
      fail "the mode is off, but the app requests com.apple.security.application-groups."
    fi
  fi
else
  for appex in "${EXPECTED_APPEX[@]}"; do
    [ -d "$APP/PlugIns/$appex" ] || fail "the mode is on, but PlugIns/$appex is missing."
  done
fi

echo "check-ipa-targets: PASS"
