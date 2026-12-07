import "fake-indexeddb/auto"; // holds the Rust crypto store in memory; StateStore saves it to disk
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
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";
import { CRYPTO_STORE_PREFIX, StateStore } from "./state.js";

export interface BotClient {
  client: MatrixClient;
  /** Stops syncing and saves the device's keys. The device stays logged in, for the next start. */
  shutdown(): Promise<void>;
}

interface Device {
  userId: string;
  deviceId: string;
  accessToken: string;
}

/**
 * Logs in and sets up end-to-end encryption, keeping the same device across restarts (ADR-0005).
 *
 * The device's Rust crypto store lives in memory and is saved to the data directory after every sync and on
 * shutdown. With a saved store and a valid access token, the bot carries on as that device. Otherwise it logs
 * the old device out, logs in as a new one, and cross-signs it with keys loaded from secret storage so Element
 * treats it as verified.
 */
export async function startBotClient(cfg: Config, log: Logger): Promise<BotClient> {
  const store = new StateStore(cfg.dataDir);
  const kept = await keptDevice(cfg, store, log);
  const device = kept ?? (await logInAsNewDevice(cfg, store, log));

  // The SDK asks for the secret storage key (the recovery key) whenever it reads or writes secrets.
  let secretStorageKey: Uint8Array<ArrayBuffer> | undefined;
  const client = createClient({
    baseUrl: cfg.homeserverUrl,
    userId: device.userId,
    deviceId: device.deviceId,
    accessToken: device.accessToken,
    cryptoCallbacks: {
      getSecretStorageKey: async ({ keys }) => {
        const keyId = Object.keys(keys)[0];
        return secretStorageKey && keyId !== undefined ? [keyId, secretStorageKey] : null;
      },
    },
  });
  await client.initRustCrypto({ useIndexedDB: true, cryptoDatabasePrefix: CRYPTO_STORE_PREFIX });
  if (kept) {
    await enableKeyBackup(client, log);
  } else {
    await setUpCrossSigning(client, cfg, store, (key) => (secretStorageKey = key), log);
    await setUpKeyBackup(client, log);
  }

  const saveKeys = () =>
    store.saveCryptoStore(device.deviceId).catch((err: unknown) => log.error({ err }, "could not save the device's keys"));
  await saveKeys();
  client.on(ClientEvent.Sync, (state) => {
    if (state === SyncState.Prepared || state === SyncState.Syncing) void saveKeys();
  });

  await startSync(client);
  log.info("initial sync complete");

  return {
    client,
    async shutdown() {
      client.stopClient();
      await saveKeys();
      log.info({ deviceId: device.deviceId }, "stopped; the next start keeps this device");
    },
  };
}

/**
 * The device saved by the previous run, if its access token still works and its crypto store was saved. Rejects
 * if the homeserver can't be reached: making a new device then would lose the saved one for nothing.
 */
async function keptDevice(cfg: Config, store: StateStore, log: Logger): Promise<Device | undefined> {
  const saved = await store.load();
  if (!saved.deviceId || !saved.accessToken) return undefined;
  let whoami: { user_id: string; device_id?: string };
  try {
    whoami = await createClient({ baseUrl: cfg.homeserverUrl, accessToken: saved.accessToken }).whoami();
  } catch (err) {
    if (err instanceof MatrixError && err.httpStatus === 401) {
      log.info({ deviceId: saved.deviceId }, "the saved device was logged out; using a new device");
      return undefined;
    }
    throw err;
  }
  if (whoami.user_id !== cfg.userId || whoami.device_id !== saved.deviceId) return undefined;
  if (!(await store.restoreCryptoStore(saved.deviceId))) {
    log.warn({ deviceId: saved.deviceId }, "the device's keys weren't saved; using a new device");
    return undefined;
  }
  log.info({ userId: whoami.user_id, deviceId: saved.deviceId }, "using the same device as last time");
  return { userId: whoami.user_id, deviceId: saved.deviceId, accessToken: saved.accessToken };
}

async function logInAsNewDevice(cfg: Config, store: StateStore, log: Logger): Promise<Device> {
  await logOutPreviousDevice(cfg, store, log);
  const login = await createClient({ baseUrl: cfg.homeserverUrl }).loginRequest({
    type: "m.login.password",
    identifier: { type: "m.id.user", user: cfg.userId },
    password: cfg.password,
    initial_device_display_name: "callbard",
  });
  await store.save({ deviceId: login.device_id, accessToken: login.access_token });
  log.info({ userId: login.user_id, deviceId: login.device_id }, "logged in as a new device");
  return { userId: login.user_id, deviceId: login.device_id, accessToken: login.access_token };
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
  await store.forget();
}

/** Cross-signs this device with the keys in secret storage. On the first run, it creates those keys first. */
async function setUpCrossSigning(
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
    if (!hasCrossSigning) {
      throw new Error("A recovery key was given, but the account has no cross-signing keys on the server.");
    }
    // Imports the cross-signing keys from secret storage and signs this device.
    await crypto.bootstrapCrossSigning({});
    log.info("device cross-signed with keys from secret storage");
    return;
  }

  if (hasCrossSigning) {
    throw new Error(
      "This account already has encryption set up (cross-signing keys exist), but no recovery key was given. " +
        "Set MATRIX_RECOVERY_KEY in .env to the account's recovery key. If it is lost, reset encryption for the " +
        "account in Element (Settings → Encryption) and use the new recovery key.",
    );
  }

  log.info("first run: setting up cross-signing and secret storage");
  const generated = await crypto.createRecoveryKeyFromPassphrase();
  setSecretStorageKey(generated.privateKey);
  await crypto.bootstrapCrossSigning({
    authUploadDeviceSigningKeys: (makeRequest) => authWithPassword(makeRequest, cfg),
  });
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

/**
 * Loads the key backup's key from secret storage into a new device, so it backs up the room keys it receives
 * and can fetch the ones it is missing, such as keys for messages sent before it existed. Creates the backup
 * if the account has none.
 */
async function setUpKeyBackup(client: MatrixClient, log: Logger): Promise<void> {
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
    log.warn({ err }, "can't use the key backup; messages whose keys only the backup has can't be read");
  }
}

/**
 * Asks the server whether the account has a key backup. getKeyBackupInfo() returns null both for no
 * backup and for a failed request, and resetKeyBackup() deletes existing backups, so it must not run
 * after a mere network error.
 */
/** A kept device already has the backup's key in its crypto store: it only needs to check the backup is current. */
async function enableKeyBackup(client: MatrixClient, log: Logger): Promise<void> {
  try {
    await client.getCrypto()!.checkKeyBackupAndEnable();
  } catch (err) {
    log.warn({ err }, "can't use the key backup");
  }
}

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
