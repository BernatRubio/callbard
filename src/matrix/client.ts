import {
  ClientEvent,
  createClient,
  MatrixError,
  Method,
  SyncState,
  type AuthDict,
  type MatrixClient,
} from "matrix-js-sdk";
import { decodeRecoveryKey } from "matrix-js-sdk/lib/crypto-api/index.js";
import type { Config } from "../shared/config.js";
import type { Logger } from "../shared/logger.js";
import { StateStore } from "./state.js";

export interface BotClient {
  client: MatrixClient;
  /** Stop syncing and log this device out (deletes it from the account). */
  shutdown(): Promise<void>;
}

/**
 * Logs in as a fresh device and sets up end-to-end encryption.
 *
 * matrix-js-sdk's Rust crypto has no persistent store in Node, so every run is a new device with
 * new keys. The previous run's device is logged out first so they don't pile up, and the new device
 * is cross-signed with keys loaded from secret storage so Element treats it as verified. It also
 * loads the key backup's key, to read messages encrypted for the previous device.
 */
export async function startBotClient(cfg: Config, log: Logger): Promise<BotClient> {
  const store = new StateStore(cfg.dataDir);
  await logOutPreviousDevice(cfg, store, log);

  const login = await createClient({ baseUrl: cfg.homeserverUrl }).loginRequest({
    type: "m.login.password",
    identifier: { type: "m.id.user", user: cfg.userId },
    password: cfg.password,
    initial_device_display_name: "callbard",
  });
  await store.save({ deviceId: login.device_id, accessToken: login.access_token });
  log.info({ userId: login.user_id, deviceId: login.device_id }, "logged in as a new device");

  // The SDK asks for the secret storage key (the recovery key) whenever it reads or writes secrets.
  let secretStorageKey: Uint8Array<ArrayBuffer> | undefined;
  const client = createClient({
    baseUrl: cfg.homeserverUrl,
    userId: login.user_id,
    deviceId: login.device_id,
    accessToken: login.access_token,
    cryptoCallbacks: {
      getSecretStorageKey: async ({ keys }) => {
        const keyId = Object.keys(keys)[0];
        return secretStorageKey && keyId !== undefined ? [keyId, secretStorageKey] : null;
      },
    },
  });
  await client.initRustCrypto({ useIndexedDB: false });
  await setUpCrossSigning(client, cfg, store, (key) => (secretStorageKey = key), log);
  await setUpKeyBackup(client, log);

  await startSync(client);
  log.info("initial sync complete");

  return {
    client,
    async shutdown() {
      client.stopClient();
      try {
        await client.logout(true);
        await store.save({});
        log.info("logged out");
      } catch (err) {
        log.warn({ err }, "logout failed; the device will be removed on the next start");
      }
    },
  };
}

async function logOutPreviousDevice(cfg: Config, store: StateStore, log: Logger): Promise<void> {
  const previous = await store.load();
  if (!previous.accessToken) return;
  try {
    // POST /logout deletes the device. This needs no extra auth, unlike DELETE /devices,
    // which matrix.org's account service (MAS) doesn't allow over the client API.
    await createClient({ baseUrl: cfg.homeserverUrl, accessToken: previous.accessToken }).logout();
    log.info({ deviceId: previous.deviceId }, "logged out the previous device");
  } catch (err) {
    if (err instanceof MatrixError && err.httpStatus === 401) {
      log.debug({ deviceId: previous.deviceId }, "previous device already gone");
    } else {
      log.warn({ err, deviceId: previous.deviceId }, "could not log out the previous device");
    }
  }
  // The token stays saved until the login replaces it: if the login fails too, the next start tries again.
}

/**
 * Cross-signs this device with the keys in secret storage, creating those keys first if the account has none.
 *
 * The first run publishes the cross-signing keys last, once the recovery key is saved. If it is interrupted
 * before that, the next start creates new ones; after, it finds them in secret storage. In any other order the
 * account could be left with keys nobody can unlock. Exported for its test only.
 */
export async function setUpCrossSigning(
  client: MatrixClient,
  cfg: Config,
  store: StateStore,
  setSecretStorageKey: (key: Uint8Array<ArrayBuffer>) => void,
  log: Logger,
): Promise<void> {
  const crypto = client.getCrypto()!;
  // A fresh device doesn't know the account's public cross-signing keys yet, and importing the
  // private keys fails without them. downloadUncached=true runs the /keys/query first.
  const hasCrossSigning = await crypto.userHasCrossSigningKeys(cfg.userId, true);

  const recoveryKey = cfg.recoveryKey ?? (await store.loadRecoveryKey());
  if (recoveryKey) {
    const decoded = decodeRecoveryKey(recoveryKey);
    setSecretStorageKey(decoded);
    await assertRecoveryKeyMatches(client, decoded);
  } else if (hasCrossSigning) {
    throw new Error(
      "This account already has encryption set up (cross-signing keys exist), but no recovery key was given. " +
        "Set MATRIX_RECOVERY_KEY in .env to the account's recovery key. If it is lost, reset encryption for the " +
        "account in Element (Settings → Encryption) and use the new recovery key.",
    );
  } else {
    log.info("first run: setting up secret storage");
    const generated = await crypto.createRecoveryKeyFromPassphrase();
    setSecretStorageKey(generated.privateKey);
    await crypto.bootstrapSecretStorage({
      createSecretStorageKey: async () => generated,
      setupNewSecretStorage: true,
    });
    await store.saveRecoveryKey(generated.encodedPrivateKey!);
    log.warn(
      { path: store.recoveryKeyPath },
      "Generated a recovery key for the bot account and saved it. Back it up somewhere safe; " +
        "you need it if the data directory is lost.",
    );
  }

  // Imports the cross-signing keys from secret storage, or creates them and saves them there, and signs this device.
  await crypto.bootstrapCrossSigning({
    setupNewCrossSigning: !hasCrossSigning,
    authUploadDeviceSigningKeys: (makeRequest) => authWithPassword(makeRequest, cfg),
  });
  log.info({ created: !hasCrossSigning }, "device cross-signed");
}

/**
 * Senders' clients keep encrypting for the previous device until they notice the restart, so the
 * first messages after it use room keys only the previous device received. Its copies are in the
 * account's key backup, and the SDK fetches them from there once this device has the backup's key
 * from secret storage. Creates the backup if the account has none. Exported for its test only.
 */
export async function setUpKeyBackup(client: MatrixClient, log: Logger): Promise<void> {
  const crypto = client.getCrypto()!;
  try {
    if (await hasKeyBackup(client)) {
      await crypto.loadSessionBackupPrivateKeyFromSecretStorage();
      await crypto.checkKeyBackupAndEnable();
    } else {
      await crypto.resetKeyBackup(); // also saves the backup's key to secret storage
      log.info("created a key backup");
    }
  } catch (err) {
    log.warn({ err }, "can't use the key backup; the first commands after a restart may be ignored");
  }
}

/**
 * Asks the server whether the account has a key backup. getKeyBackupInfo() returns null both for no
 * backup and for a failed request, and resetKeyBackup() deletes existing backups, so it must not run
 * after a mere network error.
 */
async function hasKeyBackup(client: MatrixClient): Promise<boolean> {
  try {
    await client.http.authedRequest(Method.Get, "/room_keys/version");
    return true;
  } catch (err) {
    if (err instanceof MatrixError && err.errcode === "M_NOT_FOUND") return false;
    throw err;
  }
}

async function assertRecoveryKeyMatches(client: MatrixClient, key: Uint8Array<ArrayBuffer>): Promise<void> {
  const keyId = await client.secretStorage.getDefaultKeyId();
  const found = keyId ? await client.secretStorage.getKey(keyId) : null;
  if (!found) {
    throw new Error(
      "A recovery key was given, but the account has no secret storage. Remove MATRIX_RECOVERY_KEY to set it up.",
    );
  }
  if (!(await client.secretStorage.checkKey(key, found[1]))) {
    throw new Error("The recovery key does not match the account's secret storage. Check MATRIX_RECOVERY_KEY.");
  }
}

/**
 * Uploading cross-signing keys for the first time needs no auth on current Synapse.
 * If the server asks for user-interactive auth, answer with the password.
 */
async function authWithPassword(makeRequest: (auth: AuthDict | null) => Promise<void>, cfg: Config): Promise<void> {
  try {
    await makeRequest(null);
  } catch (err) {
    if (!(err instanceof MatrixError) || err.httpStatus !== 401) throw err;
    const session = (err.data as { session?: string }).session;
    await makeRequest({
      type: "m.login.password",
      identifier: { type: "m.id.user", user: cfg.userId },
      password: cfg.password,
      ...(session ? { session } : {}),
    });
  }
}

function startSync(client: MatrixClient): Promise<void> {
  return new Promise((resolve, reject) => {
    const onSync = (state: SyncState, _prev: SyncState | null, data?: { error?: Error }) => {
      if (state === SyncState.Prepared) {
        client.off(ClientEvent.Sync, onSync);
        resolve();
      } else if (state === SyncState.Error && data?.error instanceof MatrixError && data.error.httpStatus === 401) {
        client.off(ClientEvent.Sync, onSync);
        reject(data.error);
      }
    };
    client.on(ClientEvent.Sync, onSync);
    // Don't fetch old messages: we only react to new commands.
    void client.startClient({ initialSyncLimit: 1, lazyLoadMembers: true });
  });
}
