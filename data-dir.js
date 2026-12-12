"use strict";

/*
 * Pick a writable directory for database.json and its encrypted snapshot.
 *
 * Most hosts allow writes inside the app directory. Some free containers only
 * allow writes under the system temp directory, so probe both and fall back
 * cleanly instead of failing every save.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

function canWrite(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.tuso-write-test-${process.pid}`);
    fs.writeFileSync(probe, "ok");
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

function chooseDataDir() {
  const override = String(process.env.TUSO_DATA_DIR || "").trim();
  if (override && canWrite(override)) return override;
  if (canWrite(__dirname)) return __dirname;
  const fallback = path.join(os.tmpdir(), "tuso-rng");
  if (canWrite(fallback)) return fallback;
  return os.tmpdir();
}

module.exports = { dataDir: chooseDataDir() };
