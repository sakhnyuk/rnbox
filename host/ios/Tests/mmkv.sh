#!/bin/bash
set -eu
# Use the sources of a disposable installation, without linking a React runtime.
core=${1:?Expected the Core directory of MMKVCore 2.4.0}
package=${2:?Expected the react-native-mmkv 4.3.2 package directory}
grep -q 'MMKV_VERSION = "v2.4.0"' "$core/MMKVPredef.h"
node -e 'if (JSON.parse(require("node:fs").readFileSync(process.argv[1])).version !== "4.3.2") process.exit(1)' "$package/package.json"
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
mkdir "$dir/data"
cp -R "$core" "$dir/MMKVCore"
src="$dir/MMKVCore"
xcrun --sdk macosx clang -c "$src/aes/openssl/openssl_aesv8-armx.S" -o "$dir/arm.o"
xcrun --sdk macosx clang++ -std=gnu++20 -x objective-c++ -framework Foundation -lz \
  -I"$dir" -I"$package/cpp" -include algorithm -include functional -include vector \
  "$src"/*.cpp "$src"/aes/*.cpp "$src"/aes/openssl/*.cpp \
  "$package/cpp/MMKVValueChangedListenerRegistry.cpp" "$(dirname "$0")/mmkv.mm" \
  -x none "$dir/arm.o" -o "$dir/check"
"$dir/check" "$dir/data" write
"$dir/check" "$dir/data" read
echo "MMKVCore sharing, paths, restart, key removal and single native listener passed"
