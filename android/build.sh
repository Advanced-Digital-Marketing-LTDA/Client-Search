#!/usr/bin/env bash
# Builds the signed Android app of the server at ORIGIN into android/clientsearch.apk.
# Needs: ORIGIN, VERSION_CODE (a whole number higher than the last version's), ANDROID_KEYSTORE (the keystore file),
# ANDROID_KEYSTORE_PASSWORD and ANDROID_HOME (the Android SDK). See docs/ANDROID.md.
set -euo pipefail
: "${ORIGIN:?Set ORIGIN to the address of the server, such as https://app.clientsearch.example}"
: "${VERSION_CODE:?Set VERSION_CODE to a whole number higher than the last version of the app}"
: "${ANDROID_KEYSTORE:?Set ANDROID_KEYSTORE to the keystore file that signs the app}"
: "${ANDROID_KEYSTORE_PASSWORD:?Set ANDROID_KEYSTORE_PASSWORD}"
: "${ANDROID_HOME:?Set ANDROID_HOME to the Android SDK}"
export ANDROID_KEYSTORE_PASSWORD

fail() {
  local why=$1
  echo "$why" >&2
  exit 1
}

[[ $ORIGIN =~ ^https://[a-z0-9.-]+$ ]] || fail "ORIGIN must be the https:// address of the server with no port or path, not $ORIGIN"
[[ $VERSION_CODE =~ ^[1-9][0-9]{0,8}$ ]] || fail "VERSION_CODE must be a whole number from 1 up, not $VERSION_CODE"
keystore=$(realpath "$ANDROID_KEYSTORE")
cd "$(dirname "$0")"

# The server says which app it vouches for. Any other would show the browser's address bar and open none of its links.
links=$(curl --fail --silent --show-error --max-time 30 "$ORIGIN/.well-known/assetlinks.json") || fail "$ORIGIN/.well-known/assetlinks.json could not be read, for the reason above. A 404 means the server vouches for no app: set ANDROID_CERT_SHA256 on it first"
package=$(jq --exit-status --raw-output '.[0].target.package_name' <<< "$links") || fail "$ORIGIN names no app it vouches for: $links"
vouched=$(jq --exit-status --raw-output '.[0].target.sha256_cert_fingerprints[0]' <<< "$links") || fail "$ORIGIN names no certificate it vouches for: $links"
certificate=$(keytool -list -v -keystore "$keystore" -storepass:env ANDROID_KEYSTORE_PASSWORD -alias clientsearch) || fail "The keystore $keystore could not be read: $certificate"
signer=$(sed -n 's/^[[:space:]]*SHA256: //p' <<< "$certificate")
[[ $signer == "$vouched" ]] || fail "$ORIGIN vouches for the certificate $vouched, but this keystore's is $signer"

./gradlew --no-daemon --quiet assembleRelease lintRelease "-Porigin=$ORIGIN" "-PpackageName=$package" "-PversionCode=$VERSION_CODE" "-Pkeystore=$keystore"
mv build/outputs/apk/release/clientsearch-release.apk clientsearch.apk

# What was built is what the server vouches for, and opens that server.
tools=$(find "$ANDROID_HOME/build-tools" -mindepth 1 -maxdepth 1 | sort --version-sort | tail -n 1)
holds() {
  local all=$1 part=$2
  grep --quiet --fixed-strings -- "$part" <<< "$all" || fail "The app does not hold $part"
}
signature=$("$tools/apksigner" verify --print-certs clientsearch.apk)
holds "$signature" "certificate SHA-256 digest: $(tr -d ':' <<< "$vouched" | tr '[:upper:]' '[:lower:]')"
badging=$("$tools/aapt2" dump badging clientsearch.apk)
holds "$badging" "package: name='$package' versionCode='$VERSION_CODE'"
manifest=$("$tools/aapt2" dump xmltree --file AndroidManifest.xml clientsearch.apk)
holds "$manifest" "=\"$ORIGIN/app\""
holds "$manifest" ":host(0x01010028)=\"${ORIGIN#https://}\""
strings=$("$tools/aapt2" dump strings clientsearch.apk)
holds "$strings" "\"site\": \"$ORIGIN\""
echo "Built android/clientsearch.apk: version $VERSION_CODE of $package, for $ORIGIN"
