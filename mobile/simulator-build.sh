#!/usr/bin/env bash
# Builds the installable app for an iPhone simulator (goliatt.app.zip) or an Android emulator
# (goliatt.apk), as .github/workflows/mobile.yml does. simulator-build.sh ios|android FOLDER
set -euo pipefail
mkdir -p "$2"
out=$(cd "$2" && pwd)
cd "$(dirname "$0")"
npx expo prebuild --platform "$1"
if [ "$1" = ios ]; then
  log=$(mktemp)
  xcodebuild -workspace ios/goliatt.xcworkspace -scheme goliatt -configuration Release -sdk iphonesimulator \
    -destination "generic/platform=iOS Simulator" -derivedDataPath build ARCHS=arm64 ONLY_ACTIVE_ARCH=YES \
    COMPILATION_CACHE_ENABLE_CACHING=YES \
    > "$log" 2>&1 || { grep -E "error:|\*\* BUILD" "$log" | head -40; tail -40 "$log"; exit 1; }
  ditto -c -k --keepParent build/Build/Products/Release-iphonesimulator/goliatt.app "$out/goliatt.app.zip"
else
  cd android
  ./gradlew :app:assembleRelease -PreactNativeArchitectures=x86_64 --build-cache --console=plain -q
  cp app/build/outputs/apk/release/app-release.apk "$out/goliatt.apk"
fi
