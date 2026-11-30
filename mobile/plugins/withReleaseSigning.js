// SPDX-License-Identifier: MIT
// Signs Android release builds with the keystore named by environment variables at build time
// (FILESYNC_KEYSTORE, FILESYNC_KEYSTORE_PASSWORD, FILESYNC_KEY_ALIAS, FILESYNC_KEY_PASSWORD).
// Without them, release builds keep Expo's default debug signing (fine for local testing, never for publishing).
const { withAppBuildGradle } = require("expo/config-plugins");

const MARKER = "// filesync-release-signing";

module.exports = function withReleaseSigning(config) {
  return withAppBuildGradle(config, (cfg) => {
    let gradle = cfg.modResults.contents;
    if (gradle.includes(MARKER)) return cfg;

    gradle = gradle.replace(
      /signingConfigs\s*\{/,
      `signingConfigs {
        ${MARKER}
        release {
            if (System.getenv("FILESYNC_KEYSTORE")) {
                storeFile file(System.getenv("FILESYNC_KEYSTORE"))
                storePassword System.getenv("FILESYNC_KEYSTORE_PASSWORD")
                keyAlias System.getenv("FILESYNC_KEY_ALIAS")
                keyPassword System.getenv("FILESYNC_KEY_PASSWORD")
            }
        }`,
    );
    // In the release build type, use the release key when it is configured.
    gradle = gradle.replace(
      /(buildTypes\s*\{[\s\S]*?release\s*\{[\s\S]*?)signingConfig signingConfigs\.debug/,
      `$1signingConfig System.getenv("FILESYNC_KEYSTORE") ? signingConfigs.release : signingConfigs.debug`,
    );
    cfg.modResults.contents = gradle;
    return cfg;
  });
};
