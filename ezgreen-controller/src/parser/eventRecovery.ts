import type { JournalEntry, RecoveryEvent, RecoveryJournal } from "ezgreen-parser/events";
import type { ParserEventProcessor } from "./eventProcessor.ts";

type Journal = Pick<RecoveryJournal, "stage" | "entries" | "remove" | "flush">;

export class ParserEventRecovery
{
  private readonly pending = new Map<string, Promise<void>>();
  private readonly files = new Map<string, string>();
  private readonly counts = new Map<string, number>();
  private readonly failedStage = new Map<string, { id: string; payload: string }>();
  private readonly uncertainRemovals = new Set<string>();
  private readonly processor: ParserEventProcessor;
  private readonly journal: Journal;
  private readonly isOutage: (error: unknown) => boolean;
  private readonly report: (error: unknown) => void;
  private readonly retryDelayMs: number;
  private active: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private requested = false;
  private stopping = false;

  constructor(
    processor: ParserEventProcessor, journal: Journal, isOutage: (error: unknown) => boolean,
    report: (error: unknown) => void, retryDelayMs = 10000,
  )
  {
    if(!Number.isInteger(retryDelayMs) || retryDelayMs < 1) throw new Error("Invalid recovery retry delay");
    this.processor = processor;
    this.journal = journal;
    this.isOutage = isOutage;
    this.report = report;
    this.retryDelayMs = retryDelayMs;
  }

  async start(): Promise<void>
  {
    for(const entry of await this.journal.entries()) this.addFile(entry.name, entry.event.record.device);
    if(this.files.size) this.request();
  }

  submit(event: RecoveryEvent): Promise<{ changed: boolean; persistence: "committed" | "staged" }>
  {
    if(this.stopping) return Promise.reject(new Error("Parser event recovery is stopping"));
    return this.enqueue(event.record.device, async () => {
      const failed = this.failedStage.get(event.record.device);
      if(failed && (failed.id !== event.id || failed.payload !== JSON.stringify(event)))
        throw new Error("An earlier parser event could not be staged");
      if(failed || this.counts.has(event.record.device))
      {
        await this.stage(event);
        return { changed: false, persistence: "staged" };
      }
      try
      {
        return { changed: await this.processor.process(event), persistence: "committed" };
      }
      catch(error)
      {
        if(!this.isOutage(error)) throw error;
        this.report(error);
        await this.stage(event);
        return { changed: false, persistence: "staged" };
      }
    });
  }

  retry(): void
  {
    if(this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.request();
  }

  async close(): Promise<void>
  {
    this.stopping = true;
    if(this.timer) clearTimeout(this.timer);
    this.timer = null;
    await Promise.all(this.pending.values());
    await this.active;
    await this.journal.flush();
  }

  private async stage(event: RecoveryEvent): Promise<void>
  {
    try
    {
      const name = await this.journal.stage(event);
      this.addFile(name, event.record.device);
      this.failedStage.delete(event.record.device);
      this.request();
    }
    catch(error)
    {
      this.failedStage.set(event.record.device, { id: event.id, payload: JSON.stringify(event) });
      this.report(error);
      throw error;
    }
  }

  private request(): void
  {
    if(this.stopping) return;
    this.requested = true;
    if(this.active || this.timer) return;
    this.active = this.replay().catch((error: unknown) => {
      this.report(error);
      this.defer();
    }).finally(() => {
      this.active = null;
      if(this.requested && !this.timer) this.request();
    });
  }

  private async replay(): Promise<void>
  {
    while(this.requested && !this.stopping)
    {
      this.requested = false;
      const groups = new Map<string, JournalEntry[]>();
      const known = [...this.files.keys()];
      const entries = await this.journal.entries();
      const listed = new Set(entries.map((entry) => entry.name));
      for(const name of known)
      {
        if(listed.has(name)) continue;
        if(!this.uncertainRemovals.delete(name)) throw new Error("A pending recovery file is missing");
        this.removeFile(name);
      }
      for(const entry of entries)
      {
        const device = entry.event.record.device;
        this.addFile(entry.name, device);
        const group = groups.get(device) ?? [];
        group.push(entry);
        groups.set(device, group);
      }
      const results = await Promise.all([...groups.entries()].map(async ([device, entries]) => {
        for(const entry of entries)
        {
          if(this.stopping) return true;
          const processed = await this.enqueue(device, async () => {
            let committed = false;
            try
            {
              await this.processor.process(entry.event);
              committed = true;
              await this.journal.remove(entry.name);
              this.uncertainRemovals.delete(entry.name);
              this.removeFile(entry.name);
              return true;
            }
            catch(error)
            {
              if(committed) this.uncertainRemovals.add(entry.name);
              this.report(error);
              return false;
            }
          });
          if(!processed) return false;
        }
        return true;
      }));
      if(results.includes(false))
      {
        this.defer();
        return;
      }
    }
  }

  private defer(): void
  {
    if(this.stopping || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.request();
    }, this.retryDelayMs);
    this.timer.unref();
  }

  private addFile(name: string, device: string): void
  {
    if(this.files.has(name))
    {
      if(this.files.get(name) !== device) throw new Error("Recovery file belongs to a different board");
      return;
    }
    this.files.set(name, device);
    this.counts.set(device, (this.counts.get(device) ?? 0) + 1);
  }

  private removeFile(name: string): void
  {
    const device = this.files.get(name);
    if(device === undefined) throw new Error("Unknown recovery file");
    this.files.delete(name);
    const count = this.counts.get(device);
    if(count === undefined) throw new Error("Missing recovery board count");
    if(count === 1) this.counts.delete(device);
    else this.counts.set(device, count - 1);
  }

  private enqueue<T>(device: string, operation: () => Promise<T>): Promise<T>
  {
    const previous = this.pending.get(device) ?? Promise.resolve();
    const result = previous.then(operation);
    const settled = result.then(() => undefined, () => undefined);
    this.pending.set(device, settled);
    void settled.then(() => {
      if(this.pending.get(device) === settled) this.pending.delete(device);
    });
    return result;
  }
}
