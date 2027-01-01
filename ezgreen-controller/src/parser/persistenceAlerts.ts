import { createHash } from "node:crypto";
import type pg from "pg";
import type { RecoveryEvent } from "ezgreen-parser/events";
import { databaseConnectionFailure } from "../errors.ts";
import { NotificationConflict } from "../parserBoardAlert.ts";
import { DailyScheduleBoardNotFound } from "../parserDailySchedule.ts";
import { InitializationBoardNotFound } from "../parserInitialization.ts";
import type { TopicHub } from "../topics.ts";
import { ParserEventRejected } from "./eventStore.ts";

function fingerprint(event: RecoveryEvent): Buffer
{
  return createHash("sha256").update(JSON.stringify([event.type, event.record])).digest();
}

export class ParserPersistenceAlerts
{
  private readonly pool: pg.Pool;
  private readonly topics: TopicHub;
  private readonly report: (error: unknown) => void;

  constructor(
    pool: pg.Pool, topics: TopicHub, report: (error: unknown) => void,
  )
  {
    this.pool = pool;
    this.topics = topics;
    this.report = report;
  }

  async failed(event: RecoveryEvent, error: unknown): Promise<void>
  {
    if(databaseConnectionFailure(error) || error instanceof ParserEventRejected || error instanceof NotificationConflict ||
      error instanceof InitializationBoardNotFound || error instanceof DailyScheduleBoardNotFound) return;
    try
    {
      const result = await this.pool.query<{ id: string }>(`
        INSERT INTO alerts (kind, message, board_id, parser_persistence_event_id, parser_persistence_fingerprint)
        VALUES ('parser_persistence', $1,
          (SELECT id FROM boards WHERE name = $2 AND deleted_at IS NULL), $3, $4)
        ON CONFLICT (parser_persistence_event_id, parser_persistence_fingerprint)
          WHERE parser_persistence_event_id IS NOT NULL AND closed_at IS NULL DO NOTHING
        RETURNING id
      `, [`${event.record.device}: Could not confirm saving parser ${event.type} event ${event.id}`, event.record.device,
        event.id, fingerprint(event)]);
      const id = result.rows[0]?.id;
      if(id) await this.topics.publish(["alert"], id);
    }
    catch(alertError)
    {
      this.report(alertError);
      this.topics.reportDatabaseFailure(alertError);
      await this.topics.reportParserPersistenceFailure(event.record.device, event.id);
    }
  }

  async committed(event: RecoveryEvent): Promise<void>
  {
    const result = await this.pool.query<{ id: string }>(`
      UPDATE alerts SET closed_at = now(), closing_reason = 'parser_event_committed'
      WHERE parser_persistence_event_id = $1 AND parser_persistence_fingerprint = $2 AND closed_at IS NULL
      RETURNING id
    `, [event.id, fingerprint(event)]);
    const id = result.rows[0]?.id;
    if(id) await this.topics.publish(["alert"], id);
  }
}
