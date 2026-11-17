#!/usr/bin/env bash
#
# Check which paid-team targets a built Daak.app embeds.
#
# Usage:
#   check-ipa-targets.sh <path to Daak.app> <off|on> [<entitlements plist>]
#
# The mode is the value of the build setting DAAK_EMBED_PAID_TARGETS.
#   off: the app embeds no .appex. The app requests no App Group, no
#        keychain access group, no aps-environment, and no key in the
#        com.apple.developer. namespace. A free Apple ID can sign this app.
#   on:  the app embeds each paid-team extension in EXPECTED_APPEX.
#
# Entitlements sources. The script checks EVERY source that it has:
#   1. The code signature of the app (codesign -d --entitlements -).
#   2. The third argument. Give the entitlements file that
#      CODE_SIGN_ENTITLEMENTS selects for the build. Read it with
#      `xcodebuild -showBuildSettings`. package-ipa.sh does this.
# An app built with CODE_SIGNING_ALLOWED=NO has no signature, and Xcode writes
# no .xcent file for it. In mode off, an unsigned app without a third argument
# FAILS, because the script has no entitlements to check. To state that the
# app has no entitlements, give a file that holds an empty dict.
# A third argument that does not exist, that the script cannot read, or that
# is not a property list FAILS.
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

# Each paid-team extension that the app embeds when the mode is on. In mode
# off the app embeds none of them, and no other .appex.
EXPECTED_APPEX=(DaakShareExtension.appex DaakLiveActivity.appex DaakNotificationContent.appex)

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

# The entitlements sources: one name and one XML document for each source.
SOURCE_NAMES=()
SOURCE_XML=()

if codesign -d "$APP" >/dev/null 2>&1; then
  SIG_XML="$(codesign -d --entitlements - --xml "$APP" 2>/dev/null || true)"
  # An ad-hoc signature with no entitlements prints nothing. That is an empty
  # dict, not a missing source.
  if [ -n "$SIG_XML" ]; then
    SIG_XML="$(plutil -convert xml1 -o - - <<<"$SIG_XML")" ||
      fail "the code signature holds entitlements that are not a valid property list."
  fi
  SOURCE_NAMES+=("code signature")
  SOURCE_XML+=("$SIG_XML")
fi

if [ -n "$ENT_FILE" ]; then
  [ -f "$ENT_FILE" ] || fail "$ENT_FILE does not exist."
  [ -r "$ENT_FILE" ] || fail "cannot read $ENT_FILE."
  FILE_XML="$(plutil -convert xml1 -o - "$ENT_FILE" 2>/dev/null)" ||
    fail "$ENT_FILE is not a valid property list."
  SOURCE_NAMES+=("$ENT_FILE")
  SOURCE_XML+=("$FILE_XML")
fi

APPEX_FOUND="$(find "$APP" -name '*.appex' -type d -prune -print | sed "s|^$APP/||" | sort)"

echo "check-ipa-targets: app: $APP"
echo "check-ipa-targets: platform: $PLATFORM"
echo "check-ipa-targets: mode: $MODE"
if [ "${#SOURCE_NAMES[@]}" -eq 0 ]; then
  echo "check-ipa-targets: entitlements source: none"
else
  for name in "${SOURCE_NAMES[@]}"; do
    echo "check-ipa-targets: entitlements source: $name"
  done
fi
echo "check-ipa-targets: embedded .appex: ${APPEX_FOUND:-none}"

if [ "$MODE" = off ]; then
  [ -z "$APPEX_FOUND" ] || fail "the mode is off, but the app embeds: $APPEX_FOUND"
  [ "${#SOURCE_NAMES[@]}" -gt 0 ] ||
    fail "no entitlements source: give the entitlements file as the third argument. The app is not signed."
  for i in "${!SOURCE_NAMES[@]}"; do
    name="${SOURCE_NAMES[$i]}"
    xml="${SOURCE_XML[$i]}"
    if grep -q "<key>keychain-access-groups</key>" <<<"$xml"; then
      fail "the mode is off, but the $name requests keychain-access-groups."
    fi
    # A free Apple ID cannot sign push, or any capability of the
    # com.apple.developer namespace. No simulator exception applies here.
    if grep -q "<key>aps-environment</key>" <<<"$xml"; then
      fail "the mode is off, but the $name requests aps-environment."
    fi
    dev_key="$(grep -o '<key>com\.apple\.developer\.[^<]*</key>' <<<"$xml" | head -n 1 || true)"
    if [ -n "$dev_key" ]; then
      dev_key="${dev_key#<key>}"
      fail "the mode is off, but the $name requests ${dev_key%</key>}."
    fi
    if grep -q "<key>com.apple.security.application-groups</key>" <<<"$xml"; then
      if [ "$PLATFORM" = iPhoneSimulator ]; then
        echo "check-ipa-targets: the simulator app has the App Group (simulator keychain) in the $name. Allowed."
      else
        fail "the mode is off, but the $name requests com.apple.security.application-groups."
      fi
    fi
  done
else
  for appex in "${EXPECTED_APPEX[@]}"; do
    [ -d "$APP/PlugIns/$appex" ] || fail "the mode is on, but PlugIns/$appex is missing."
  done
fi

echo "check-ipa-targets: PASS"
