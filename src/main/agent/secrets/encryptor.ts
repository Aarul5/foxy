// Foxy Agent — encryption abstraction for secrets at rest.
//
// The agent never stores OAuth token values in SQLite or in settings.json.
// Token values are encrypted with an OS-managed key (Electron safeStorage:
// DPAPI on Windows, Keychain on macOS, libsecret on Linux) and written as
// ciphertext files, referenced by oauth_tokens.secret_ref.
//
// The Encryptor interface is injectable so the TokenStore's storage logic is
// testable without Electron; SafeStorageEncryptor is the runtime adapter and
// lazily requires electron so importing this module under plain Node is safe.

export interface Encryptor {
  /** True only if a real OS encryption key is available. */
  isAvailable(): boolean;
  /** Encrypt a UTF-8 string to a base64 ciphertext string. */
  encryptToString(plain: string): string;
  /** Decrypt a base64 ciphertext string (from encryptToString) back to UTF-8. */
  decryptFromString(payload: string): string;
}

/**
 * Electron safeStorage-backed encryptor. The encryption key is managed by the
 * OS keychain/credential store — the ciphertext is safe to persist on disk.
 */
export class SafeStorageEncryptor implements Encryptor {
  private safeStorage(): typeof import("electron").safeStorage {
    // Lazy require: keeps this module import-safe outside an Electron runtime.
    const electron = require("electron") as typeof import("electron");
    return electron.safeStorage;
  }

  isAvailable(): boolean {
    try {
      return this.safeStorage().isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  encryptToString(plain: string): string {
    return this.safeStorage().encryptString(plain).toString("base64");
  }

  decryptFromString(payload: string): string {
    return this.safeStorage().decryptString(Buffer.from(payload, "base64"));
  }
}
