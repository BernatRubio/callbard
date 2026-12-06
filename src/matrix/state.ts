import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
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
    const json = await readIfExists(this.statePath);
    return json ? (JSON.parse(json) as BotState) : {};
  }

  async save(state: BotState): Promise<void> {
    await this.writeSecret(this.statePath, JSON.stringify(state, null, 2));
  }

  async loadRecoveryKey(): Promise<string | undefined> {
    return (await readIfExists(this.recoveryKeyPath))?.trim() || undefined;
  }

  async saveRecoveryKey(key: string): Promise<void> {
    await this.writeSecret(this.recoveryKeyPath, `${key}\n`);
  }

  private async writeSecret(path: string, contents: string): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFile(path, contents, { mode: 0o600 });
    await chmod(path, 0o600); // writeFile's mode only applies when it creates the file
  }
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}
