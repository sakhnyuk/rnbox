#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
xcrun --sdk macosx clang -Wall -Werror -fobjc-arc -framework Foundation -framework ImageIO -framework CoreGraphics \
  Launch.m Tests/launch.m Pixels.m Tests/pixels.m Protocol.m Diagnostics.m Storage.m Sessions.m DevTools.m DevToolsValidation.m Tests/storage.m Tests/channel.m Tests/diagnostics.m Tests/main.m -o "$dir/tests"
"$dir/tests" "${1:-../../examples/ios.jsonl}"
xcrun --sdk macosx clang -Wall -Werror -fobjc-arc -framework Foundation \
  Protocol.m Diagnostics.m Storage.m Sessions.m DevTools.m DevToolsValidation.m Connection.m Tests/socket.m -o "$dir/socket"
node Tests/socket.cjs "$dir/socket" "${1:-../../examples/ios.jsonl}" "" 1 0

# Exercise the same handshake with a key supplied by the generated bundle.
bundle="$dir/RNBox.app/Contents"
mkdir -p "$bundle/MacOS"
key=$(printf 'b%.0s' {1..64})
plutil -create xml1 "$bundle/Info.plist"
plutil -insert CFBundleExecutable -string socket "$bundle/Info.plist"
plutil -insert RNBoxBuildKey -string "$key" "$bundle/Info.plist"
for async in 0 1; do
  for mmkv in 0 1; do
    xcrun --sdk macosx clang -Wall -Werror -fobjc-arc -framework Foundation \
      -DRNBOX_ASYNC_STORAGE="$async" -DRNBOX_MMKV="$mmkv" \
      Protocol.m Diagnostics.m Storage.m Sessions.m DevTools.m DevToolsValidation.m Connection.m Tests/socket.m -o "$bundle/MacOS/socket"
    node Tests/socket.cjs "$bundle/MacOS/socket" "${1:-../../examples/ios.jsonl}" "$key" "$async" "$mmkv"
  done
done
