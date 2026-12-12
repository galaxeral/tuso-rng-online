"use strict";

// Restore the latest encrypted cloud snapshot before the game server reads
// database.json, then start the normal server.
const { restore } = require("./db-cloud");

(async () => {
  await restore();
  require("./server");
})().catch(error => {
  console.error("Tuso RNG failed to start:", error);
  process.exit(1);
});
