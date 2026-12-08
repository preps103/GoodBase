"use strict";

const fs = require("node:fs");
const path = require("node:path");
const database = require("../src/config/database");
const env = require("../src/config/env");

const MIGRATION_NAME = "20261208_goodframes_projects.sql";
const MIGRATION_PATH = path.join(__dirname, "..", "migrations", MIGRATION_NAME);
const LOCK_NAME = "goodbase:migration:goodframes-projects";

async function currentState(client) {
  const result = await client.query(`
    SELECT
      EXISTS (
        SELECT 1 FROM apps
        WHERE id = 'goodframes'
          AND name = 'Good Frames'
          AND domain = 'frames.goodos.app'
          AND status = 'active'
      ) AS app_ready,
      to_regclass('public.goodframes_projects') IS NOT NULL AS table_ready,
      EXISTS (
        SELECT 1 FROM backend_data_plane_publications
        WHERE api_schema = 'goodos_api'
          AND api_name = 'goodframes_projects'
          AND source_schema = 'public'
          AND source_name = 'goodframes_projects'
          AND status = 'active'
      ) AS publication_ready
  `);
  return result.rows[0];
}

function isCurrent(state) {
  return Boolean(state?.app_ready && state?.table_ready && state?.publication_ready);
}

async function main() {
  if (!env.databaseUrl) throw new Error("DATABASE_URL is required to apply production migrations.");
  const sql = fs.readFileSync(MIGRATION_PATH, "utf8");
  const client = await database.pool.connect();
  let locked = false;
  try {
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [LOCK_NAME]);
    locked = true;
    const before = await currentState(client);
    if (!isCurrent(before)) await client.query(sql);
    const after = await currentState(client);
    if (!isCurrent(after)) throw new Error("Good Frames registry, project table, and REST publication were not all applied.");
    console.log(JSON.stringify({
      migration: MIGRATION_NAME,
      status: isCurrent(before) ? "verified" : "applied",
      app: "goodframes",
      table: "goodframes_projects",
      publication: "goodos_api.goodframes_projects"
    }));
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    if (locked) await client.query("SELECT pg_advisory_unlock(hashtext($1))", [LOCK_NAME]).catch(() => {});
    client.release();
    await database.pool.end();
  }
}

main().catch((error) => {
  console.error(`Good Frames migration failed: ${error.message}`);
  process.exitCode = 1;
});
