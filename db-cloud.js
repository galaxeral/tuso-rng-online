"use strict";

/*
 * Durable storage for the free Render deployment.
 *
 * Render's free web services have an ephemeral filesystem, so database.json is
 * lost whenever the service restarts or spins down. This module keeps an
 * AES-256-GCM encrypted copy on the public `db-backup` branch of the project
 * repository. The key only ever lives in the Render environment variable
 * TUSO_DB_KEY, so the public snapshot is just ciphertext.
 *
 * Local development is unchanged: without TUSO_DB_KEY this module is a no-op.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const { dataDir } = require("./data-dir");
const DB_FILE = path.join(dataDir, "database.json");
const ENC_FILE = path.join(dataDir, "database.json.enc");
const KEY = String(process.env.TUSO_DB_KEY || "").trim();
const BACKUP_URL = String(
  process.env.TUSO_DB_BACKUP_URL ||
    "https://raw.githubusercontent.com/galaxeral/tuso-rng-online/db-backup/database.json.enc"
).trim();

const MAGIC = Buffer.from("TUSODB1", "ascii");
const IV_BYTES = 12;
const TAG_BYTES = 16;

function keyBytes() {
  // Hash the passphrase so any sufficiently long secret can be used.
  return crypto.createHash("sha256").update("TusoRNG database key\0" + KEY, "utf8").digest();
}

function encrypt(plain) {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", keyBytes(), iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), body]);
}

function decrypt(blob) {
  if (!Buffer.isBuffer(blob) || blob.length < MAGIC.length + IV_BYTES + TAG_BYTES) {
    throw new Error("snapshot is too short");
  }
  if (!blob.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error("snapshot magic does not match");
  }
  const iv = blob.subarray(MAGIC.length, MAGIC.length + IV_BYTES);
  const tag = blob.subarray(MAGIC.length + IV_BYTES, MAGIC.length + IV_BYTES + TAG_BYTES);
  const body = blob.subarray(MAGIC.length + IV_BYTES + TAG_BYTES);
  const decipher = crypto.createDecipheriv("aes-256-gcm", keyBytes(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
}

async function fetchSnapshot() {
  if (!BACKUP_URL) return null;
  const separator = BACKUP_URL.includes("?") ? "&" : "?";
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(`${BACKUP_URL}${separator}t=${Date.now()}`, {
        cache: "no-store",
        signal: AbortSignal.timeout(20000)
      });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 1500 * attempt));
    }
  }
  throw lastError;
}

async function restore() {
  if (!KEY) return false;
  try {
    const blob = await fetchSnapshot();
    if (!blob) {
      console.log("[db] no cloud snapshot yet; starting fresh.");
      return false;
    }
    const text = decrypt(blob).replace(/^\uFEFF/, "");
    const parsed = JSON.parse(text);
    if (!parsed || !parsed.players || typeof parsed.players !== "object") {
      throw new Error("snapshot has no players object");
    }
    if (fs.existsSync(DB_FILE) && process.env.TUSO_DB_RESTORE !== "always") {
      console.log("[db] local database.json exists; keeping it.");
      return false;
    }
    fs.writeFileSync(DB_FILE + ".restore.tmp", text);
    fs.renameSync(DB_FILE + ".restore.tmp", DB_FILE);
    fs.writeFileSync(ENC_FILE, blob);
    console.log(`[db] restored ${Buffer.byteLength(text)} bytes from cloud snapshot.`);
    return true;
  } catch (error) {
    console.error("[db] cloud restore failed:", error.message);
    return false;
  }
}

function persist(serialized) {
  if (!KEY) return;
  try {
    const tempFile = ENC_FILE + ".tmp";
    fs.writeFileSync(tempFile, encrypt(serialized));
    fs.renameSync(tempFile, ENC_FILE);
  } catch (error) {
    console.error("[db] cloud snapshot write failed:", error.message);
  }
}

module.exports = {
  enabled: Boolean(KEY),
  restore,
  persist,
  encFile: ENC_FILE,
  dbFile: DB_FILE
};
