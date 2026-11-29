import * as SecureStore from "expo-secure-store";
import type { CredentialStore, DeviceCredentials } from "./api";

const KEY = "filesync.deviceCredentials";

// Readable after first unlock so background transfers (Phase 4) can refresh tokens while the phone is locked.
// Not migrated to other devices via backups: the token identifies this device only.
const OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

export const secureCredentialStore: CredentialStore = {
  async load() {
    const raw = await SecureStore.getItemAsync(KEY, OPTIONS);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as DeviceCredentials;
      return parsed.deviceId && parsed.deviceToken ? parsed : null;
    } catch {
      return null;
    }
  },
  save: (credentials) => SecureStore.setItemAsync(KEY, JSON.stringify(credentials), OPTIONS),
  clear: () => SecureStore.deleteItemAsync(KEY, OPTIONS),
};
