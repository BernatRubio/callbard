import {
  ClientEvent,
  createClient,
  MatrixError,
  SyncState,
  type AuthDict,
  type MatrixClient,
} from "matrix-js-sdk";
import { decodeRecoveryKey, type GeneratedSecretStorageKey } from "matrix-js-sdk/lib/crypto-api/index.js";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";
import { StateStore } from "./state.js";

const DEVICE_DISPLAY_NAME = "callbard";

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
 * is cross-signed with keys loaded from secret storage so Element treats it as verified.
 */
export async function startBotClient(cfg: Config, log: Logger): Promise<BotClient> {
  const store = new StateStore(cfg.dataDir);
  await logOutPreviousDevice(cfg, store, log);

  const login = await createClient({ baseUrl: cfg.homeserverUrl }).loginRequest({
    type: "m.login.password",
    identifier: { type: "m.id.user", user: cfg.userId },
    password: cfg.password,
    initial_device_display_name: DEVICE_DISPLAY_NAME,
  });
  await store.save({ deviceId: login.device_id, accessToken: login.access_token });
  log.info({ userId: login.user_id, deviceId: login.device_id }, "logged in as a new device");

  const secretStorageKeys = new SecretStorageKeyCache();
  const client = createClient({
    baseUrl: cfg.homeserverUrl,
    userId: login.user_id,
    deviceId: login.device_id,
    accessToken: login.access_token,
    cryptoCallbacks: { getSecretStorageKey: (opts) => secretStorageKeys.get(opts.keys) },
  });
  await client.initRustCrypto({ useIndexedDB: false });
  await setUpCrossSigning(client, cfg, store, secretStorageKeys, log);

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
  await store.save({});
}

/** Supplies the secret storage key (recovery key) when the SDK needs to read or write secrets. */
class SecretStorageKeyCache {
  private key: Uint8Array<ArrayBuffer> | undefined;

  set(key: Uint8Array<ArrayBuffer>): void {
    this.key = key;
  }

  async get(keys: Record<string, unknown>): Promise<[string, Uint8Array<ArrayBuffer>] | null> {
    const keyId = Object.keys(keys)[0];
    if (!this.key || keyId === undefined) return null;
    return [keyId, this.key];
  }
}

async function setUpCrossSigning(
  client: MatrixClient,
  cfg: Config,
  store: StateStore,
  keys: SecretStorageKeyCache,
  log: Logger,
): Promise<void> {
  const crypto = client.getCrypto();
  if (!crypto) throw new Error("encryption failed to initialise");

  const recoveryKey = cfg.recoveryKey ?? (await store.loadRecoveryKey());
  if (recoveryKey) {
    const decoded = decodeRecoveryKey(recoveryKey);
    keys.set(decoded);
    await assertRecoveryKeyMatches(client, decoded);
    // A fresh device doesn't know the account's public cross-signing keys yet, and importing the
    // private keys fails without them. downloadUncached=true runs the /keys/query first.
    if (!(await crypto.userHasCrossSigningKeys(cfg.userId, true))) {
      throw new Error("A recovery key was given, but the account has no cross-signing keys on the server.");
    }
    // Imports the cross-signing keys from secret storage and signs this device.
    await crypto.bootstrapCrossSigning({});
    log.info("device cross-signed with keys from secret storage");
    return;
  }

  if (await crypto.userHasCrossSigningKeys(cfg.userId, true)) {
    throw new Error(
      "This account already has encryption set up (cross-signing keys exist), but no recovery key was given. " +
        "Set MATRIX_RECOVERY_KEY in .env to the account's recovery key. If it is lost, reset encryption for the " +
        "account in Element (Settings → Encryption) and use the new recovery key.",
    );
  }

  log.info("first run: setting up cross-signing and secret storage");
  const generated: GeneratedSecretStorageKey = await crypto.createRecoveryKeyFromPassphrase();
  keys.set(generated.privateKey);
  await crypto.bootstrapCrossSigning({
    authUploadDeviceSigningKeys: (makeRequest) => authWithPassword(makeRequest, cfg),
  });
  await crypto.bootstrapSecretStorage({
    createSecretStorageKey: async () => generated,
    setupNewSecretStorage: true,
  });
  if (!generated.encodedPrivateKey) throw new Error("SDK did not return an encoded recovery key");
  await store.saveRecoveryKey(generated.encodedPrivateKey);
  log.warn(
    { path: store.recoveryKeyPath },
    "Generated a recovery key for the bot account and saved it. Back it up somewhere safe; " +
      "you need it if the data directory is lost.",
  );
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
