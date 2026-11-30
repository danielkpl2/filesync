#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Builds a signed production APK locally and (optionally) publishes it as a GitHub release.
#   scripts/release-android.sh            # build dist/filesync-<version>.apk
#   scripts/release-android.sh --publish  # also create GitHub release v<version> with the APK (needs `gh auth login`)
# Signing key: ~/.config/filesync/android-release.env (FILESYNC_KEYSTORE, *_PASSWORD, FILESYNC_KEY_ALIAS).
# Keep the keystore and its passwords backed up: Android only accepts updates signed with the same key.
set -euo pipefail
cd "$(dirname "$0")/.."
SIGNING="${FILESYNC_SIGNING_ENV:-$HOME/.config/filesync/android-release.env}"
[ -f "$SIGNING" ] || { echo "Missing $SIGNING (release keystore settings)"; exit 1; }
set -a; . "$SIGNING"; set +a
export APP_VARIANT=production
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"

VERSION=$(node -e "console.log(require('./node_modules/expo/config').getConfig('.', {skipSDKVersionRequirement:true}).exp.version)")
APK="dist/filesync-$VERSION.apk"

echo "==> Prebuild (production)"
npx expo prebuild --platform android --clean --no-install >/dev/null
echo "==> Building signed release APK $VERSION"
(cd android && ./gradlew --quiet assembleRelease)
mkdir -p dist
cp android/app/build/outputs/apk/release/app-release.apk "$APK"

echo "==> Verifying signature"
APKSIGNER=$(ls -d "$ANDROID_HOME"/build-tools/*/apksigner | sort -V | tail -1)
"$APKSIGNER" verify --print-certs "$APK" | grep -E "Signer #1 certificate (DN|SHA-256)"
echo "Built $APK ($(du -h "$APK" | cut -f1))"

if [ "${1:-}" = "--publish" ]; then
  echo "==> Publishing GitHub release v$VERSION"
  gh release create "v$VERSION" "$APK" --title "FileSync $VERSION" --notes "Android APK (Android 7.0+). Install: allow installing unknown apps, open the APK, then sign in with your server URL and password."
fi
