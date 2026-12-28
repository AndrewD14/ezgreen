import pg from "pg";
import { databaseSettings, loadEnv } from "./database.mjs";

async function main()
{
  loadEnv();
  const settings = databaseSettings();
  const args = process.argv.slice(2);
  const days = args.length === 0 ? 30 : args.length === 2 && args[0] === "--days" ? Number(args[1]) : NaN;

  if(process.env.NODE_ENV !== "development" || !/(?:_dev|_e2e)$/.test(settings.database))
  {
    throw new Error("Development seed requires NODE_ENV=development and a database name ending in _dev or _e2e");
  }
  if(!Number.isInteger(days) || days < 1 || days > 366)
  {
    throw new Error("Usage: npm run db:seed [-- --days N], where N is an integer from 1 to 366");
  }

  const client = new pg.Client(settings);

  await client.connect();
  try
  {
    await client.query("BEGIN");
    // Serialize competing seed runs and reject existing fixtures instead of deleting data.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('ezgreen development seed'))");
    const existing = await client.query("SELECT 1 FROM boards WHERE name IN ('seed:plant', 'seed:environment', 'seed:window') LIMIT 1");

    if(existing.rowCount) throw new Error("Development seed boards already exist; use a separate empty development database");

    const boards = await client.query(`
      INSERT INTO boards (name, board_type, port_path, baud_rate, enabled, plant_read_interval_seconds)
      VALUES ('seed:plant', 'plant', 'sim://127.0.0.1:18601', 1000000, false, 60),
             ('seed:environment', 'environment', 'sim://127.0.0.1:18602', 1000000, false, NULL),
             ('seed:window', 'window', 'sim://127.0.0.1:18603', 1000000, false, NULL)
      RETURNING id, name
    `);
    const ids = new Map(boards.rows.map((row) => [row.name, row.id]));
    const plantBoard = ids.get("seed:plant");
    const environmentBoard = ids.get("seed:environment");
    const windowBoard = ids.get("seed:window");

    const zone = await client.query(`
      INSERT INTO zones (name, board_id, zone_number, day_heat_on, day_heat_off, day_cool_on, day_cool_off,
                         night_heat_on, night_heat_off, night_cool_on, night_cool_off,
                         day_humidity_target, night_humidity_target, light_threshold,
                         automatic_heating, automatic_cooling, automatic_humidity, automatic_lighting)
      VALUES ('Seed greenhouse', $1, 1, 65, 70, 80, 75, 60, 65, 78, 73, 55, 60, 500, true, true, true, true)
      RETURNING id
    `, [environmentBoard]);
    const zoneId = zone.rows[0].id;
    await client.query(`
      INSERT INTO zone_schedules (zone_id, schedule_type, mode)
      SELECT $1, kind, 'automatic' FROM unnest(ARRAY['temperature', 'humidity', 'light']) AS kind
    `, [zoneId]);

    const plant = await client.query(`
      INSERT INTO plants (name, device, plant, board_id, moisture_low, moisture_high, watering_enabled, pot_size, plant_type)
      VALUES ('Seed basil', 'seed:plant', 1, $1, 40, 70, true, 1, 1) RETURNING id
    `, [plantBoard]);
    const plantId = plant.rows[0].id;
    await client.query(`
      INSERT INTO devices (name, device_type, board_id, device_number, serial_bus, expander_board, port,
                           sensor_model, calibration_low, calibration_high, assigned_plant_id, assigned_zone_id)
      VALUES ('Seed moisture', 'moisture_sensor', $1, NULL, 1, 1, 1, NULL, 1.2, 3.1, $3, NULL),
             ('Seed water level', 'water_level_sensor', $1, 1, 1, 1, 2, NULL, NULL, NULL, NULL, NULL),
             ('Seed climate', 'humidity_temperature_sensor', $2, 1, 1, 1, 1, 'dht22', NULL, NULL, NULL, $4),
             ('Seed light sensor', 'luminosity_sensor', $2, 1, 1, 1, 2, NULL, NULL, NULL, NULL, $4)
    `, [plantBoard, environmentBoard, plantId, zoneId]);
    await client.query(`
      INSERT INTO window_boards (board_id, zone_id, return_to_automatic) VALUES ($1, $2, true);
    `, [windowBoard, zoneId]);
    await client.query(`
      INSERT INTO window_settings (board_id, position, automatic_open, automatic_close, open_temperature, close_temperature)
      SELECT $1, position, true, true, 80, 70 FROM unnest(ARRAY['front', 'side', 'top']) AS position
    `, [windowBoard]);
    await client.query(`
      INSERT INTO alarms (name, measurement, zone_id, low_value, high_value, enabled)
      VALUES ('Seed temperature', 'temperature', $1, 50, 90, true)
    `, [zoneId]);
    await client.query(`
      INSERT INTO roles (code) VALUES ('developer'), ('regular')
      ON CONFLICT (code) WHERE deleted_at IS NULL DO NOTHING
    `);
    const users = await client.query(`
      INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
      VALUES ('Seed developer', true, 'F', false), ('Seed regular user', true, 'F', false)
      RETURNING id, display_name
    `);
    for(const user of users.rows)
    {
      await client.query("INSERT INTO user_roles (user_id, role_id) SELECT $1, id FROM roles WHERE code = $2 AND deleted_at IS NULL",
        [user.id, user.display_name === "Seed developer" ? "developer" : "regular"]);
    }

    for(const [table, expression] of [
      ["temperature", "68 + 6 * cos(phase)"],
      ["humidity", "55 - 10 * cos(phase)"],
      ["luminosity", "greatest(0, 800 * cos(phase))"],
    ])
    {
      await client.query(`
        INSERT INTO ${table} (device, zone, value, device_time, received_at)
        SELECT 'seed:environment', 1, ${expression}, extract(epoch FROM at)::bigint, at
        FROM (
          SELECT at, 2 * pi() * (extract(hour FROM at AT TIME ZONE 'UTC') - 15) / 24 AS phase
          FROM generate_series(date_trunc('hour', now()) - $1::integer * interval '24 hours',
                               date_trunc('hour', now()) - interval '1 hour', interval '1 hour') AS at
        ) readings
      `, [days]);
    }
    await client.query(`
      INSERT INTO plant_moisture (device, plant, value, watering_attempt, device_time, received_at, plant_id)
      SELECT 'seed:plant', 1, 1.2 + 1.9 * (0.4 + 0.3 * (1 + sin(extract(epoch FROM at) / 28800)) / 2),
             0, extract(epoch FROM at)::bigint, at, $2::bigint
      FROM generate_series(date_trunc('hour', now()) - $1::integer * interval '24 hours',
                           date_trunc('hour', now()) - interval '1 hour', interval '1 hour') AS at
    `, [days, plantId]);
    await client.query("COMMIT");
    console.info(`Seeded ${days} days of development data in ${settings.database}; simulator boards are disabled.`);
  }
  catch(error)
  {
    await client.query("ROLLBACK");
    throw error;
  }
  finally
  {
    await client.end();
  }
}

main().catch((error) => {
  console.error("Development seed failed:", error.message);
  process.exitCode = 1;
});
