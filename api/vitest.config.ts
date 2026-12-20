import { defineConfig } from "vitest/config";

// Every test file talks to the same Postgres database, and some assert on
// whole-table results (the GET /commitments paging tests), so files must not
// run concurrently.
export default defineConfig({
  test: { fileParallelism: false },
});
