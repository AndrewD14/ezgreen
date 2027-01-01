import type { RecoveryEvent } from "ezgreen-parser/events";
import type { ParserEventStore } from "./eventStore.ts";

type EventStore = Pick<ParserEventStore, "reading" | "unparsed" | "connection" | "status"> &
  Partial<Pick<ParserEventStore, "commandOutcome">>;
type PersistenceAlerts = {
  failed: (event: RecoveryEvent, error: unknown) => Promise<void>;
  committed: (event: RecoveryEvent) => Promise<void>;
};

export class ParserEventProcessor
{
  private readonly pending = new Map<string, Promise<void>>();
  private readonly store: EventStore;
  private readonly publish: (event: RecoveryEvent, changed: boolean) => Promise<void>;
  private readonly alerts: PersistenceAlerts | undefined;
  private readonly reportAlertFailure: (error: unknown) => void;

  constructor(
    store: EventStore,
    publish: (event: RecoveryEvent, changed: boolean) => Promise<void>,
    alerts?: PersistenceAlerts,
    reportAlertFailure: (error: unknown) => void = console.error,
  )
  {
    this.store = store;
    this.publish = publish;
    this.alerts = alerts;
    this.reportAlertFailure = reportAlertFailure;
  }

  process(event: RecoveryEvent): Promise<boolean>
  {
    const device = event.record.device;
    const previous = this.pending.get(device) ?? Promise.resolve();
    const result = previous.then(async () => {
      let changed: boolean;
      try
      {
        switch(event.type)
        {
          case "reading":
            changed = await this.store.reading(event.record, event.id);
            break;
          case "unparsed":
            await this.store.unparsed(event.record, event.id);
            changed = true;
            break;
          case "connection":
            await this.store.connection(event.record, event.id);
            changed = true;
            break;
          case "commandOutcome":
            if(!this.store.commandOutcome) throw new Error("Command outcome store is unavailable");
            await this.store.commandOutcome(event.record, event.id);
            changed = true;
            break;
          case "status":
            changed = await this.store.status(event.record, event.id);
            break;
        }
      }
      catch(error)
      {
        try { await this.alerts?.failed(event, error); }
        catch(alertError) { this.reportAlertFailure(alertError); }
        throw error;
      }
      await this.alerts?.committed(event);
      await this.publish(event, changed);
      return changed;
    });
    const settled = result.then(() => undefined, () => undefined);
    this.pending.set(device, settled);
    void settled.then(() => {
      if(this.pending.get(device) === settled) this.pending.delete(device);
    });
    return result;
  }

  async flush(): Promise<void>
  {
    await Promise.all(this.pending.values());
  }
}
