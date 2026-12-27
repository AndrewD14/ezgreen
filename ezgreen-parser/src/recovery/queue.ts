import type { RecoveryJournal } from "./journal.js";
import type { RecoveryEvent } from "./record.js";

export class RecoveryQueue
{
  private active: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private requested = false;
  private stopping = false;

  constructor(
    private readonly journal: RecoveryJournal,
    private readonly process: (event: RecoveryEvent) => Promise<boolean>,
    private readonly report: (error: unknown) => void,
    private readonly retryDelayMs = 10000,
  )
  {
    if(!Number.isInteger(retryDelayMs) || retryDelayMs < 1) throw new Error("Invalid recovery retry delay");
  }

  async stage(event: RecoveryEvent): Promise<void>
  {
    if(this.stopping) throw new Error("Recovery queue is stopping");
    try { await this.journal.stage(event); }
    catch(error)
    {
      this.report(error);
      this.defer();
      throw error;
    }
    this.request();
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
    await this.journal.flush();
    await this.active;
    await this.journal.flush();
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
      const entries = await this.journal.entries();
      const blocked = new Set<string>();
      for(const entry of entries)
      {
        if(this.stopping) return;
        const device = entry.event.record.device;
        if(blocked.has(device)) continue;
        if(!await this.process(entry.event))
        {
          blocked.add(device);
          continue;
        }
        await this.journal.remove(entry.name);
      }
      if(blocked.size)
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
  }
}
