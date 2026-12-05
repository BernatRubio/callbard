import { mkdir, readFile, writeFile, chmod } from "node:fs/promises";
import { join } from "node:path";

/** Small on-disk state. Holds secrets, so files are written with mode 0600. */
export interface BotState {
  /** Device and token of the previous run, so we can log that device out at startup. */
  deviceId?: string;
  accessToken?: string;
}

export class StateStore {
  constructor(private readonly dir: string) {}

  private get statePath(): string {
    return join(this.dir, "state.json");
  }

  get recoveryKeyPath(): string {
    return join(this.dir, "recovery-key.txt");
  }

  async load(): Promise<BotState> {
    try {
      return JSON.parse(await readFile(this.statePath, "utf8")) as BotState;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw err;
    }
  }

  async save(state: BotState): Promise<void> {
    await this.writeSecret(this.statePath, JSON.stringify(state, null, 2));
  }

  async loadRecoveryKey(): Promise<string | undefined> {
    try {
      return (await readFile(this.recoveryKeyPath, "utf8")).trim() || undefined;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
  }

  async saveRecoveryKey(key: string): Promise<void> {
    await this.writeSecret(this.recoveryKeyPath, `${key}\n`);
  }

  private async writeSecret(path: string, contents: string): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFile(path, contents, { mode: 0o600 });
    await chmod(path, 0o600);
  }
}
