import "dotenv/config";
import { pool } from "./db/pool.js";
import { nightlyMaintenance } from "./jobs/handlers.js";

// One-off run by hand; the worker runs the same as `maintenance.nightly`.
try {
  await nightlyMaintenance();
} finally {
  await pool.end();
}
