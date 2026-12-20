import type { ConnectionRecord, ReadingRecord, ReadingSink, UnparsedRecord } from "./sink.js";

/** Logs to stdout; the default until Postgres is set up. */
export class ConsoleSink implements ReadingSink
{
  reading(record: ReadingRecord): void
  {
    const { kind: _kind, ...fields } = record.message;

    console.info(`[${record.device}] ${record.key} ${JSON.stringify(fields)}`);
  }

  unparsed(record: UnparsedRecord): void
  {
    console.warn(
      `[${record.device}] UNPARSED "${JSON.stringify(record.line).slice(1, -1)}" ` +
      `(${record.reason}) gap=${record.gapMs}ms chunk=${record.chunkBytes}b`,
    );
  }

  connection(record: ConnectionRecord): void
  {
    console.info(`[${record.device}] ${record.event} on ${record.path}`);
  }

  async close(): Promise<void>
  {
  }
}
