/// <reference lib="dom" /> -- for the IndexedDB types of fake-indexeddb, which holds the crypto store
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deserialize, serialize } from "node:v8";

/** Small on-disk state. Holds secrets, so files are written with mode 0600. */
export interface BotState {
  /** The bot's device and its access token, so the next start can keep using it (ADR-0005). */
  deviceId?: string;
  accessToken?: string;
}

/** The prefix of the IndexedDB databases that hold the device's Rust crypto store. */
export const CRYPTO_STORE_PREFIX = "callbard";

/** A saved copy of the device's crypto store: every IndexedDB database under CRYPTO_STORE_PREFIX. */
interface CryptoStoreSnapshot {
  deviceId: string;
  databases: DatabaseDump[];
}
interface DatabaseDump {
  name: string;
  version: number;
  stores: {
    name: string;
    keyPath: string | string[] | null;
    autoIncrement: boolean;
    indexes: { name: string; keyPath: string | string[]; unique: boolean; multiEntry: boolean }[];
    records: [IDBValidKey, unknown][];
  }[];
}

export class StateStore {
  /** The save under way; saves of the crypto store run one at a time. */
  private saving: Promise<void> = Promise.resolve();
  /** A save waiting for the one under way. Further saves join it, since it will copy their changes too. */
  private queued: Promise<void> | undefined;

  constructor(private readonly dir: string) {}

  private get statePath(): string {
    return join(this.dir, "state.json");
  }

  private get cryptoStorePath(): string {
    return join(this.dir, "crypto-store");
  }

  get recoveryKeyPath(): string {
    return join(this.dir, "recovery-key.txt");
  }

  async load(): Promise<BotState> {
    const json = await readIfExists(this.statePath);
    return json ? (JSON.parse(json.toString("utf8")) as BotState) : {};
  }

  async save(state: BotState): Promise<void> {
    await this.writeSecret(this.statePath, JSON.stringify(state, null, 2));
  }

  async loadRecoveryKey(): Promise<string | undefined> {
    return (await readIfExists(this.recoveryKeyPath))?.toString("utf8").trim() || undefined;
  }

  async saveRecoveryKey(key: string): Promise<void> {
    await this.writeSecret(this.recoveryKeyPath, `${key}\n`);
  }

  /**
   * Loads the saved crypto store of `deviceId` into this process's IndexedDB, replacing what is there.
   * Returns false if no store was saved for that device.
   */
  async restoreCryptoStore(deviceId: string): Promise<boolean> {
    const bytes = await readIfExists(this.cryptoStorePath);
    if (!bytes) return false;
    const snapshot = deserialize(bytes) as CryptoStoreSnapshot;
    if (snapshot.deviceId !== deviceId) return false;
    await deleteDatabases();
    for (const db of snapshot.databases) await restoreDatabase(db);
    return true;
  }

  /**
   * Saves this process's crypto store for `deviceId`. A crash mid-save leaves the previous copy, since the new one
   * is written to a temporary file first.
   */
  saveCryptoStore(deviceId: string): Promise<void> {
    if (this.queued) return this.queued;
    const save = this.saving.then(async () => {
      this.queued = undefined;
      const databases: DatabaseDump[] = [];
      for (const info of await indexedDB.databases()) {
        if (info.name?.startsWith(CRYPTO_STORE_PREFIX)) databases.push(await dumpDatabase(info.name));
      }
      const tmp = `${this.cryptoStorePath}.tmp`;
      await this.writeSecret(tmp, serialize({ deviceId, databases } satisfies CryptoStoreSnapshot));
      await rename(tmp, this.cryptoStorePath);
    });
    this.queued = save;
    this.saving = save.catch(() => {});
    return save;
  }

  /** Deletes the device's access token and crypto store, so the next start makes a new device. */
  async forget(): Promise<void> {
    await this.saving;
    await rm(this.statePath, { force: true });
    await rm(this.cryptoStorePath, { force: true });
  }

  private async writeSecret(path: string, contents: string | Buffer): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFile(path, contents, { mode: 0o600 });
    await chmod(path, 0o600); // writeFile's mode only applies when it creates the file
  }
}

async function readIfExists(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

function done<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function deleteDatabases(): Promise<void> {
  for (const info of await indexedDB.databases()) {
    if (info.name?.startsWith(CRYPTO_STORE_PREFIX)) await done(indexedDB.deleteDatabase(info.name));
  }
}

/** Reads a whole database in one transaction, so the copy is consistent. */
async function dumpDatabase(name: string): Promise<DatabaseDump> {
  const db = await done(indexedDB.open(name));
  try {
    const names = [...db.objectStoreNames];
    if (names.length === 0) return { name, version: db.version, stores: [] };
    const tx = db.transaction(names, "readonly");
    const stores = await Promise.all(
      names.map(async (storeName) => {
        const store = tx.objectStore(storeName);
        const [keys, values] = await Promise.all([done(store.getAllKeys()), done(store.getAll())]);
        return {
          name: storeName,
          keyPath: store.keyPath,
          autoIncrement: store.autoIncrement,
          indexes: [...store.indexNames].map((i) => {
            const index = store.index(i);
            return { name: i, keyPath: index.keyPath, unique: index.unique, multiEntry: index.multiEntry };
          }),
          records: keys.map((key, i): [IDBValidKey, unknown] => [key, values[i]]),
        };
      }),
    );
    return { name, version: db.version, stores };
  } finally {
    db.close();
  }
}

async function restoreDatabase(dump: DatabaseDump): Promise<void> {
  const req = indexedDB.open(dump.name, dump.version);
  req.onupgradeneeded = () => {
    for (const s of dump.stores) {
      const store = req.result.createObjectStore(s.name, {
        ...(s.keyPath === null ? {} : { keyPath: s.keyPath }),
        autoIncrement: s.autoIncrement,
      });
      for (const i of s.indexes) store.createIndex(i.name, i.keyPath, { unique: i.unique, multiEntry: i.multiEntry });
      for (const [key, value] of s.records) {
        if (s.keyPath === null) store.put(value, key);
        else store.put(value);
      }
    }
  };
  (await done(req)).close();
}
