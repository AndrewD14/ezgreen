export class PeriodicTask
{
  private timer: NodeJS.Timeout | null = null;
  private active: Promise<void> | null = null;
  private stopped = false;
  private readonly run: () => Promise<void>;
  private readonly report: (error: unknown) => void;

  constructor(run: () => Promise<void>, report: (error: unknown) => void)
  {
    this.run = run;
    this.report = report;
  }

  start(): void
  {
    if(this.timer || this.stopped) throw new Error("Periodic task cannot be started");
    const request = (): void => {
      if(this.active) return;
      this.active = this.run().catch(this.report).finally(() => { this.active = null; });
    };
    request();
    this.timer = setInterval(request, 5000);
    this.timer.unref();
  }

  async close(): Promise<void>
  {
    this.stopped = true;
    if(this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.active;
  }
}
