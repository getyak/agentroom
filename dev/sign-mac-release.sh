#!/usr/bin/env bash
set -euo pipefail
umask 077

: "${RUNNER_TEMP:?GitHub runner temporary directory is required}"
: "${AGENTSTUDIO_MAC_OUTPUT:?Set the package output directory}"
: "${AGENTSTUDIO_MAC_SIGN_IDENTITY:?Configure the Developer ID certificate SHA-1}"
: "${AGENTSTUDIO_MAC_SIGN_TEAM:?Configure the Apple Developer Team ID}"
: "${MAC_CERTIFICATE_BASE64:?Configure the Developer ID PKCS#12 secret}"
: "${MAC_CERTIFICATE_PASSWORD:?Configure the PKCS#12 password secret}"
: "${MAC_NOTARY_KEY_BASE64:?Configure the Apple notarization API key secret}"
: "${MAC_NOTARY_KEY_ID:?Configure the Apple notarization API key ID secret}"
: "${MAC_NOTARY_ISSUER_ID:?Configure the Apple notarization API issuer secret}"

if [[ "$(uname -m)" != arm64 || "${RUNNER_ENVIRONMENT:-}" != github-hosted ]]; then
  echo "Release signing requires a disposable GitHub-hosted Apple Silicon runner." >&2
  exit 1
fi

signing_dir=$(mktemp -d "$RUNNER_TEMP/agentroom-signing.XXXXXX")
keychain="$signing_dir/release.keychain-db"
cleanup() {
  security delete-keychain "$keychain" >/dev/null 2>&1 || true
  rm -rf -- "$signing_dir"
}
trap cleanup EXIT

keychain_password=$(openssl rand -hex 32)
printf '%s' "$MAC_CERTIFICATE_BASE64" | /usr/bin/base64 -D > "$signing_dir/release.p12"
printf '%s' "$MAC_NOTARY_KEY_BASE64" | /usr/bin/base64 -D > "$signing_dir/notary.p8"
security create-keychain -p "$keychain_password" "$keychain"
security set-keychain-settings -lut 3600 "$keychain"
security unlock-keychain -p "$keychain_password" "$keychain"
security import "$signing_dir/release.p12" -P "$MAC_CERTIFICATE_PASSWORD" -k "$keychain" -T /usr/bin/codesign
security set-key-partition-list -S apple-tool:,apple: -s -k "$keychain_password" "$keychain" >/dev/null
# codesign also resolves identity and certificate-chain items through the search list.
# This job runs on a disposable hosted VM and removes its keychain before exit.
security list-keychains -d user -s "$keychain"
identity=$(printf '%s' "$AGENTSTUDIO_MAC_SIGN_IDENTITY" | tr '[:lower:]' '[:upper:]')
if ! security find-identity -v -p codesigning "$keychain" | awk -v pin="$identity" '$2 == pin && /"Developer ID Application: / { found=1 } END { exit !found }'; then
  echo "The pinned Developer ID Application identity is not valid in the runner keychain." >&2
  exit 1
fi
cp /usr/bin/true "$signing_dir/signing-probe"
codesign --force --sign "$identity" --keychain "$keychain" --timestamp=none "$signing_dir/signing-probe"
export AGENTROOM_MAC_RELEASE_KEYCHAIN="$keychain"
export AGENTROOM_MAC_NOTARY_PROFILE=agentroom-github-release
xcrun notarytool store-credentials "$AGENTROOM_MAC_NOTARY_PROFILE" --keychain "$keychain" \
  --key "$signing_dir/notary.p8" --key-id "$MAC_NOTARY_KEY_ID" --issuer "$MAC_NOTARY_ISSUER_ID"
rm -f -- "$signing_dir/release.p12" "$signing_dir/notary.p8"
unset keychain_password MAC_CERTIFICATE_BASE64 MAC_CERTIFICATE_PASSWORD MAC_NOTARY_KEY_BASE64 MAC_NOTARY_KEY_ID MAC_NOTARY_ISSUER_ID

node apps/desktop/package-mac.mjs
