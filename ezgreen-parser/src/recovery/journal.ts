import { createHash } from "node:crypto";
import { open, readdir, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { decodeRecoveryEvent, type RecoveryEvent } from "./record.js";

const namePattern = /^(\d{20})-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.(json|tmp)$/;

export interface JournalEntry
{
  name: string;
  event: RecoveryEvent;
}

async function syncDirectory(path: string): Promise<void>
{
  const directory = await open(path, "r");
  try { await directory.sync(); }
  finally { await directory.close(); }
}

function digest(payload: string): string
{
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

function decodeFile(content: string, id: string): RecoveryEvent
{
  const envelope: unknown = JSON.parse(content);
  if(!envelope || typeof envelope !== "object" || Array.isArray(envelope) ||
    !("version" in envelope) || envelope.version !== 1 ||
    !("payload" in envelope) || typeof envelope.payload !== "string" ||
    !("checksum" in envelope) || typeof envelope.checksum !== "string" ||
    digest(envelope.payload) !== envelope.checksum)
    throw new Error("Invalid recovery file or checksum");
  const event = decodeRecoveryEvent(envelope.payload);
  if(event.id !== id) throw new Error("Recovery file ID does not match its event");
  return event;
}

/**
 * One parser process owns a pre-existing, private recovery directory.
 */
export class RecoveryJournal
{
  private next = 1n;
  private pendingWrite: Promise<void> = Promise.resolve();

  private constructor(
    private readonly directory: string,
    private readonly sync: (directory: string) => Promise<void>,
  ) {}

  static async open(directory: string, sync: (directory: string) => Promise<void> = syncDirectory): Promise<RecoveryJournal>
  {
    if(!(await stat(directory)).isDirectory()) throw new Error("Recovery path is not a directory");
    directory = await realpath(directory);
    const journal = new RecoveryJournal(directory, sync);
    for(let current = directory;;)
    {
      await sync(current);
      const parent = dirname(current);
      if(parent === current) break;
      current = parent;
    }
    for(const entry of await readdir(directory, { withFileTypes: true }))
    {
      const match = namePattern.exec(entry.name);
      if(!entry.isFile() || !match) throw new Error(`Unexpected recovery directory entry: ${entry.name}`);
      const sequence = BigInt(match[1]);
      if(sequence >= journal.next) journal.next = sequence + 1n;
      if(match[3] === "tmp")
      {
        const path = join(directory, entry.name);
        decodeFile(await readFile(path, "utf8"), match[2]);
        const target = join(directory, entry.name.slice(0, -3) + "json");
        try { await stat(target); }
        catch(error)
        {
          if(error instanceof Error && "code" in error && error.code === "ENOENT")
          {
            await rename(path, target);
            await sync(directory);
            continue;
          }
          throw error;
        }
        throw new Error(`Both temporary and completed recovery files exist: ${entry.name}`);
      }
    }
    return journal;
  }

  stage(event: RecoveryEvent): Promise<string>
  {
    return this.enqueue(async () => {
      const payload = JSON.stringify(event);
      const decoded = decodeRecoveryEvent(payload);
      if(JSON.stringify(decoded.record) !== JSON.stringify(event.record))
        throw new Error("Recovery record cannot be replayed without changing it");
      const sequence = this.next++;
      if(sequence > 99999999999999999999n) throw new Error("Recovery journal sequence exhausted");
      const base = `${sequence.toString().padStart(20, "0")}-${event.id}`;
      const temporary = join(this.directory, `${base}.tmp`);
      const name = `${base}.json`;
      const file = await open(temporary, "wx", 0o600);
      try
      {
        await file.writeFile(JSON.stringify({ version: 1, checksum: digest(payload), payload }), "utf8");
        await file.sync();
      }
      finally
      {
        await file.close();
      }
      await rename(temporary, join(this.directory, name));
      await this.sync(this.directory);
      return name;
    });
  }

  entries(): Promise<JournalEntry[]>
  {
    return this.enqueue(async () => {
      await this.sync(this.directory);
      const names = (await readdir(this.directory)).sort();
      const result: JournalEntry[] = [];
      for(const name of names)
      {
        const match = namePattern.exec(name);
        if(!match || match[3] !== "json") throw new Error(`Incomplete or invalid recovery file: ${name}`);
        result.push({ name, event: decodeFile(await readFile(join(this.directory, name), "utf8"), match[2]) });
      }
      return result;
    });
  }

  remove(name: string): Promise<void>
  {
    return this.enqueue(async () => {
      const match = namePattern.exec(name);
      if(!match || match[3] !== "json") throw new Error("Invalid recovery filename");
      await unlink(join(this.directory, name));
      await this.sync(this.directory);
    });
  }

  async flush(): Promise<void>
  {
    await this.pendingWrite;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T>
  {
    const result = this.pendingWrite.then(operation);
    this.pendingWrite = result.then(() => undefined, () => undefined);
    return result;
  }
}
