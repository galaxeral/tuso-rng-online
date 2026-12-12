"use strict";

/*
 * Durable storage for the hosted game.
 *
 * Hosting filesystems are ephemeral, so database.json is kept in two places:
 *
 *   1. Netlify Blobs (site-wide store, strong consistency) on Netlify, which
 *      keeps the latest snapshot close to the running instance.
 *   2. An AES-256-GCM encrypted copy on the public `db-backup` branch of the
 *      repository. The key only ever lives in the host environment variable
 *      TUSO_DB_KEY, so the public snapshot is just ciphertext.
 *
 * Local development is unchanged: without TUSO_DB_KEY this module is a no-op.
 * If a snapshot exists but cannot be read, cloud writes are blocked for the
 * lifetime of the process so a temporary network error can never replace good
 * data with an empty database.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const { dataDir } = require("./data-dir");
const { store: blobStore } = require("./db-blobs");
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
const BLOB_KEY = "database.json.enc";
const BLOB_MIN_INTERVAL_MS = 5000;
const ON_NETLIFY = Boolean(process.env.NETLIFY || process.env.NETLIFY_SITE_ID);

// "unknown" until restore() runs, then one of:
//   empty     - both stores had no snapshot; safe to create the first one
//   restored  - a snapshot was loaded successfully
//   local     - an existing local database.json was kept
//   blocked   - reading failed; never overwrite the remote snapshot
let state = "unknown";

let pendingBlob = null;
let blobTimer = null;
let blobBusy = false;
let blobLastWrite = 0;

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
  const attempts = ON_NETLIFY ? 1 : 3;
  const timeout = ON_NETLIFY ? 8000 : 20000;
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(`${BACKUP_URL}${separator}t=${Date.now()}`, {
        cache: "no-store",
        signal: AbortSignal.timeout(timeout)
      });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, 1500 * attempt));
    }
  }
  throw lastError;
}

async function readBlobSnapshot() {
  if (!blobStore) return null;
  const data = await blobStore.get(BLOB_KEY, { type: "arrayBuffer" });
  return data ? Buffer.from(data) : null;
}

function applySnapshot(blob, source) {
  const text = decrypt(blob).replace(/^\uFEFF/, "");
  const parsed = JSON.parse(text);
  if (!parsed || !parsed.players || typeof parsed.players !== "object") {
    throw new Error("snapshot has no players object");
  }
  if (fs.existsSync(DB_FILE) && process.env.TUSO_DB_RESTORE !== "always") {
    console.log("[db] local database.json exists; keeping it.");
    state = "local";
    return false;
  }
  fs.writeFileSync(DB_FILE + ".restore.tmp", text);
  fs.renameSync(DB_FILE + ".restore.tmp", DB_FILE);
  fs.writeFileSync(ENC_FILE, blob);
  state = "restored";
  console.log(`[db] restored ${Buffer.byteLength(text)} bytes from ${source}.`);
  return true;
}

async function restore() {
  if (!KEY) return false;

  if (blobStore) {
    try {
      const blob = await readBlobSnapshot();
      if (blob) return applySnapshot(blob, "Netlify Blobs");
      console.log("[db] Netlify Blobs has no snapshot yet.");
    } catch (error) {
      console.error("[db] Netlify Blobs restore failed:", error.message);
      state = "blocked";
      return false;
    }
  }

  try {
    const blob = await fetchSnapshot();
    if (!blob) {
      console.log("[db] no cloud snapshot yet; starting fresh.");
      state = "empty";
      return false;
    }
    return applySnapshot(blob, "the repository snapshot");
  } catch (error) {
    console.error("[db] cloud restore failed:", error.message);
    state = "blocked";
    return false;
  }
}

function toArrayBuffer(buffer) {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

function scheduleBlobWrite() {
  if (!blobStore || blobTimer || blobBusy) return;
  const wait = Math.max(0, BLOB_MIN_INTERVAL_MS - (Date.now() - blobLastWrite));
  blobTimer = setTimeout(runBlobWrite, wait);
}

async function runBlobWrite() {
  blobTimer = null;
  if (!blobStore || !pendingBlob) return;
  const data = pendingBlob;
  pendingBlob = null;
  blobBusy = true;
  try {
    await blobStore.set(BLOB_KEY, toArrayBuffer(data));
    blobLastWrite = Date.now();
  } catch (error) {
    console.error("[db] Netlify Blobs write failed:", error.message);
  } finally {
    blobBusy = false;
    if (pendingBlob) scheduleBlobWrite();
  }
}

function queueBlobWrite(blob) {
  if (!blobStore) return;
  pendingBlob = blob;
  scheduleBlobWrite();
}

async function flush() {
  if (blobTimer) {
    clearTimeout(blobTimer);
    blobTimer = null;
  }
  while (pendingBlob || blobBusy) {
    if (blobBusy) await new Promise(resolve => setTimeout(resolve, 25));
    else await runBlobWrite();
  }
}

function persist(serialized) {
  if (!KEY) return;
  if (state === "blocked") {
    console.warn("[db] cloud writes disabled because the last restore failed.");
    return;
  }
  try {
    const blob = encrypt(serialized);
    const tempFile = ENC_FILE + ".tmp";
    fs.writeFileSync(tempFile, blob);
    fs.renameSync(tempFile, ENC_FILE);
    queueBlobWrite(blob);
  } catch (error) {
    console.error("[db] cloud snapshot write failed:", error.message);
  }
}

module.exports = {
  enabled: Boolean(KEY),
  restore,
  persist,
  flush,
  canWriteCloud: () => state !== "blocked",
  shouldBootstrap: () => state === "empty",
  encFile: ENC_FILE,
  dbFile: DB_FILE
};
