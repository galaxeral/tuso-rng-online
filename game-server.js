const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { promisify } = require("util");
const dbCloud = require("./db-cloud");

const scryptAsync = promisify(crypto.scrypt);

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: true, methods: ["GET", "POST"] },
  pingInterval: 25000,
  pingTimeout: 20000,
  // Profile images up to 10 MB become ~14 MB as base64 data URLs.
  maxHttpBufferSize: 14 * 1024 * 1024
});

const PORT = Number(process.env.PORT) || 13520;
const PUBLIC_DIR = path.join(__dirname, "public");
const { dataDir } = require("./data-dir");
const DB_FILE = path.join(dataDir, "database.json");

// The installed desktop app checks this value and shows an "update available"
// prompt whenever the server build differs from the build it is running.
const APP_VERSION = String(process.env.APP_VERSION || "1.8.8");

// The desktop installer carries its own Chromium game engine, so it is a large
// WinForms executable that installs itself and opens the game in a dedicated
// window (no Microsoft Edge or WebView2 needed). Its server address lives in a
// fixed-size, padded slot so one binary can be served from any deployment: the
// matching bytes are rewritten while the file is streamed to the client.
const LAUNCHER_TEMPLATE_FILE = path.join(__dirname, "launcher", "TusoRNG-Launcher.exe");
const LAUNCHER_URL_SLOTS = 512;
const LAUNCHER_URL_MARKER = "##TUSOURL##";
const LAUNCHER_BLOCK_BYTES = LAUNCHER_URL_SLOTS * 2;
let launcherTemplateSize = 0;
let launcherSlotOffset = -1;
try {
  const template = fs.readFileSync(LAUNCHER_TEMPLATE_FILE);
  launcherTemplateSize = template.length;
  const marker = Buffer.from(LAUNCHER_URL_MARKER, "utf16le");
  let offset = template.indexOf(marker);
  while (offset !== -1) {
    // Only the real placeholder counts: marker followed by '@' UTF-16 padding.
    let isPlaceholder = offset + LAUNCHER_BLOCK_BYTES <= template.length;
    for (let i = marker.length; isPlaceholder && i < LAUNCHER_BLOCK_BYTES; i += 2) {
      if (template[offset + i] !== 0x40 || template[offset + i + 1] !== 0x00) isPlaceholder = false;
    }
    if (isPlaceholder) {
      launcherSlotOffset = offset;
      break;
    }
    offset = template.indexOf(marker, offset + marker.length);
  }
  if (launcherSlotOffset < 0) {
    console.warn("[launcher] Installer URL slot not found; serving default address.");
  }
} catch (error) {
  console.warn(`[launcher] Installer not available (${error.message}).`);
}

/* -------------------------------------------------------------------------- */
/* Admin accounts                                                             */
/* -------------------------------------------------------------------------- */
// Only these usernames get the admin panel. Everything is re-checked on the
// server for every admin action; the client flag is cosmetic only.
const ADMIN_NAMES = new Set(["loving", "devlearn"]);

function isAdminName(value) {
  return typeof value === "string" && ADMIN_NAMES.has(value.trim().toLowerCase());
}

/* -------------------------------------------------------------------------- */
/* Profiles, badges and mini games                                             */
/* -------------------------------------------------------------------------- */
// Badge ids are stored in the database; labels stay in the client UI.
const BADGES = new Set(["collector", "champion", "voidwalker", "archivist"]);
const COLLECTOR_WIN_TARGET = 3;

/* -------------------------------------------------------------------------- */
/* The Void Market: inventory, collection index and trading                   */
/* -------------------------------------------------------------------------- */
// Every rarity roll is stored as an item the player owns. The collection index
// counts unique rarities ever obtained (rolling, meteor drops, admin gifts and
// trades all count). Inventory holds the current items and is capped so
// database.json cannot grow without limit; the oldest non-best item is dropped.
const INVENTORY_CAP = 500;
const ARCHIVIST_UNIQUE_TARGET = 15;
const TRADE_MAX_ITEMS = 5;
const TRADE_REQUEST_MS = 60000;
const TRADE_ACTIVE_MS = 5 * 60 * 1000;

/* -------------------------------------------------------------------------- */
/* Coins, the auction house and void storms                                   */
/* -------------------------------------------------------------------------- */
// Every player earns void coins from rolling, meteor drops, mini games and
// parkour. Coins are the only auction currency; every sale burns a small tax
// so the economy always has a sink instead of inflating forever.
const AUCTION_TAX_RATE = 0.05;
const AUCTION_MAX_LISTINGS = 10;
const AUCTION_MIN_DURATION_MS = 5 * 60 * 1000;
const AUCTION_MAX_DURATION_MS = 24 * 60 * 60 * 1000;
const AUCTION_DEFAULT_DURATION_MS = 6 * 60 * 60 * 1000;
const AUCTION_MIN_BID_STEP = 0.05; // next bid must beat the current one by 5%
const AUCTION_SETTLE_INTERVAL_MS = 15 * 1000;
const AUCTION_MAX_PRICE = 1000000000;
const AUCTION_BID_HISTORY_MAX = 25;

// Void storms rotate through world events. Times are environment-overridable
// so a local test server can run them every few seconds.
const VOID_STORM_FIRST_DELAY_MS = Math.max(5000, Number(process.env.VOID_STORM_FIRST_DELAY_MS) || 45000);
const VOID_STORM_INTERVAL_MS = Math.max(20000, Number(process.env.VOID_STORM_INTERVAL_MS) || 4 * 60 * 1000);
const VOID_STORM_DURATION_MS = Math.max(15000, Number(process.env.VOID_STORM_DURATION_MS) || 90000);
const RAINBOW_STORM_DURATION_MS = Math.max(15000, Number(process.env.RAINBOW_STORM_DURATION_MS) || 5 * 60 * 1000);
const RAINBOW_VALUE_MULTIPLIER = 10;
const ABUSE_COOLDOWN_MS = 15 * 1000;
const ADMIN_ABUSE_DURATION_MS = Math.max(60000, Number(process.env.ADMIN_ABUSE_DURATION_MS) || 30 * 60 * 1000);
const ABUSE_MYTHIC_FIRST_DELAY_MS = Math.max(1000, Number(process.env.ABUSE_MYTHIC_FIRST_DELAY_MS) || 6000);
const ABUSE_MYTHIC_INTERVAL_MIN_MS = Math.max(1000, Number(process.env.ABUSE_MYTHIC_INTERVAL_MIN_MS) || 30000);
const ABUSE_MYTHIC_INTERVAL_MAX_MS = Math.max(ABUSE_MYTHIC_INTERVAL_MIN_MS, Number(process.env.ABUSE_MYTHIC_INTERVAL_MAX_MS) || 60000);
const VOID_RIFT_PORTAL = Object.freeze({ x: 16, y: 1.4, z: -18 });
const VOID_STORMS = Object.freeze([
  {
    type: "meteor_shower",
    name: "METEOR SHOWER",
    description: "Luck surges: every roll rolls twice and keeps the rarer result.",
    color: "#ffe6a8"
  },
  {
    type: "void_rift",
    name: "VOID RIFT",
    description: "A rift opens near the pad. Parkour pays bonus void coins while it lasts.",
    color: "#c4b5ff"
  },
  {
    type: "blackout",
    name: "BLACKOUT",
    description: "The void goes dark. All coin rewards are doubled.",
    color: "#a9ecff"
  },
  {
    type: "rainbow_roll",
    name: "RAINBOW ROLL",
    description: "Every roll turns rainbow for 5 minutes. Rainbow items are worth 10x value.",
    color: "#ff7ad9",
    durationMs: RAINBOW_STORM_DURATION_MS
  }
]);
// Admin-only chaos event: never part of the automatic rotation.
const ADMIN_ABUSE_STORM = Object.freeze({
  type: "admin_abuse",
  name: "ADMIN ABUSE",
  description: "A 30 minute rainbow disco dimension: 15s rolls, rainbow items, 3x coins and mythic events that never happen otherwise.",
  color: "#ff4d6d",
  durationMs: ADMIN_ABUSE_DURATION_MS
});
// Mythic events that ONLY exist inside ADMIN ABUSE. The server picks one at
// random while the event runs and every client plays its spectacle.
const ABUSE_MYTHIC_EVENTS = Object.freeze([
  { id: "golden_swarm", name: "GOLDEN BUTTERFLY SWARM", description: "A mythic swarm of golden butterflies descends on the disco.", color: "#ffd75e" },
  { id: "supernova_bloom", name: "SUPERNOVA BLOOM", description: "The disco sun detonates into a rainbow supernova.", color: "#ff8a3d" },
  { id: "prism_eclipse", name: "PRISM ECLIPSE", description: "The bright sky goes dark and a prism corona ignites.", color: "#8f7bff" },
  { id: "candy_meteor_shower", name: "CANDY METEOR SHOWER", description: "Glowing candy meteors rain over the dance floor.", color: "#ff5ea8" },
  { id: "disco_inferno", name: "DISCO INFERNO", description: "Every light in the dimension goes completely berserk.", color: "#ff3b30" },
  { id: "rainbow_singularity", name: "RAINBOW SINGULARITY", description: "A rainbow black hole opens above the pad and eats the beat.", color: "#bf5af2" }
]);
const SCORCHING_SUN_STORM = Object.freeze({
  type: "scorching_sun",
  name: "SCORCHING SUN",
  description: "The sun is breaking. Survive the 10-minute solar awakening.",
  color: "#ff8733",
  durationMs: 10 * 60 * 1000
});

function stormDefinition(type) {
  if (type === ADMIN_ABUSE_STORM.type) return ADMIN_ABUSE_STORM;
  if (type === SCORCHING_SUN_STORM.type) return SCORCHING_SUN_STORM;
  return VOID_STORMS.find(storm => storm.type === type) || null;
}

let activeVoidStorm = null;
let voidStormIndex = -1;
let voidStormNextAt = 0;
let voidStormStartTimer = null;
let voidStormEndTimer = null;
let scorchingAttackTimers = [];

const MINIGAME_REQUIRED_PLAYERS = Object.freeze({ parkour: 1, meteor_rush: 3 });
const MINIGAME_MAX_PLAYERS = 100;
const MINIGAME_COUNTDOWN_MS = 16000;

function requiredPlayersFor(game) {
  return MINIGAME_REQUIRED_PLAYERS[game] || MINIGAME_REQUIRED_PLAYERS.meteor_rush;
}
const MINIGAME_PAD = { x: 0, y: 0, z: 5 };
const MINIGAME_LOBBY_PAD = { x: -90, y: 0, z: 90 };
const METEOR_RUSH_DURATION_MS = 60000;
const METEOR_RUSH_TARGET_SCORE = 10;
const METEOR_RUSH_SHARD_INTERVAL_MS = 1300;
const METEOR_RUSH_SHARD_LIFETIME_MS = 12000;
const METEOR_RUSH_SHARD_FALL_MS = 1200;
const METEOR_RUSH_COLLECT_RADIUS = 4.2;

/* -------------------------------------------------------------------------- */
/* Passwords                                                                  */
/* -------------------------------------------------------------------------- */
const PASSWORD_MIN = 6;
const PASSWORD_MAX = 100;
const AUTH_MAX_ATTEMPTS = 10; // per socket, per minute
const AUTH_LOCKOUT_MS = 30 * 1000;

// Optional deployment safety: set ADMIN_PASSWORD (both admin names) or
// ADMIN_PASSWORD_LOVING / ADMIN_PASSWORD_DEVLEARN in the environment. When a
// value is present, that admin name can only be logged into with it, and it
// cannot be registered with a different password.
const ADMIN_PASSWORD_ENV = new Map();
for (const name of ADMIN_NAMES) {
  const perName = process.env["ADMIN_PASSWORD_" + name.toUpperCase()];
  const shared = process.env.ADMIN_PASSWORD;
  const value = perName || shared;
  if (typeof value === "string" && value.length > 0) {
    ADMIN_PASSWORD_ENV.set(name, value);
  }
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = await scryptAsync(password, salt, 64);
  return { salt, hash: Buffer.from(derived).toString("hex") };
}

async function verifyPassword(password, salt, hash) {
  try {
    if (typeof salt !== "string" || typeof hash !== "string") return false;
    const derived = Buffer.from(await scryptAsync(password, salt, 64));
    const expected = Buffer.from(hash, "hex");
    return expected.length === derived.length && crypto.timingSafeEqual(derived, expected);
  } catch (error) {
    return false;
  }
}

function passwordMatchesEnv(password, expected) {
  const supplied = Buffer.from(String(password), "utf8");
  const target = Buffer.from(String(expected), "utf8");
  return supplied.length === target.length && crypto.timingSafeEqual(supplied, target);
}

function findPlayerByName(name) {
  if (!name) return null;
  const lower = name.toLowerCase();
  for (const key of Object.keys(db.players)) {
    if (key.toLowerCase() !== lower) continue;
    const player = db.players[key];
    if (player && typeof player === "object") return player;
  }
  return null;
}

function takeAuthAttempt(socket) {
  const now = Date.now();
  let state = socket.data.authState;
  if (!state || now > state.resetAt) {
    state = { attempts: 0, resetAt: now + 60 * 1000, blockedUntil: 0 };
  }
  if (state.blockedUntil > now) {
    socket.data.authState = state;
    return { ok: false, waitMs: state.blockedUntil - now };
  }
  state.attempts += 1;
  if (state.attempts > AUTH_MAX_ATTEMPTS) {
    state.blockedUntil = now + AUTH_LOCKOUT_MS;
    socket.data.authState = state;
    return { ok: false, waitMs: AUTH_LOCKOUT_MS };
  }
  socket.data.authState = state;
  return { ok: true };
}

function resetAuthAttempts(socket) {
  socket.data.authState = null;
}


/* -------------------------------------------------------------------------- */
/* Roll cooldown                                                              */
/* -------------------------------------------------------------------------- */
const NORMAL_COOLDOWN_MS = 30 * 1000; // 30 seconds for normal players
const FAST_COOLDOWN_MS = 2 * 1000; // 2 seconds, toggled from the admin panel

/* -------------------------------------------------------------------------- */
/* Rarities                                                                   */
/* -------------------------------------------------------------------------- */
// Rolls draw a whole number from 1..5,000,000. Every rarity below owns an exact
// slice of that range, so "1 in N" is the true chance. The final "Coal" tier
// takes whatever is left over (about 1 in 3.5) and is the junk roll.
const ROLL_RANGE = 5000000;

// Colours are monochrome for THE VOID UPDATE; names, order, and odds are unchanged.
const RARITIES = [
  { name: "Tuso", chance: 5000000, color: "#ffffff" },
  { name: "Impossible", chance: 2500000, color: "#fafafa" },
  { name: "Glitched", chance: 1250000, color: "#f4f4f4" },
  { name: "Secret", chance: 1000000, color: "#eeeeee" },
  { name: "Omega", chance: 625000, color: "#e8e8e8" },
  { name: "Ethereal", chance: 500000, color: "#e2e2e2" },
  { name: "Transcendent", chance: 250000, color: "#dcdcdc" },
  { name: "Galactic", chance: 125000, color: "#d6d6d6" },
  { name: "Cosmic", chance: 100000, color: "#d0d0d0" },
  { name: "Nebula", chance: 62500, color: "#c8c8c8" },
  { name: "Celestial", chance: 50000, color: "#c0c0c0" },
  { name: "Astral", chance: 25000, color: "#b8b8b8" },
  { name: "Divine", chance: 10000, color: "#b0b0b0" },
  { name: "Mythic", chance: 5000, color: "#a8a8a8" },
  { name: "Super Legendary", chance: 2500, color: "#a0a0a0" },
  { name: "Legendary", chance: 1000, color: "#989898" },
  { name: "Super Epic", chance: 500, color: "#909090" },
  { name: "Epic", chance: 250, color: "#888888" },
  { name: "Super Rare", chance: 100, color: "#808080" },
  { name: "Rare", chance: 50, color: "#787878" },
  { name: "Uncommon", chance: 25, color: "#707070" },
  { name: "Sparkle", chance: 20, color: "#686868" },
  { name: "Frost", chance: 16, color: "#606060" },
  { name: "Plain", chance: 10, color: "#585858" },
  { name: "Scrap", chance: 8, color: "#505050" },
  { name: "Common", chance: 5, color: "#484848" },
  { name: "Coal", chance: null, color: "#3f3f3f" }
];

// Give each rarity an exact numeric slice of 1..5,000,000.
let rangeCursor = 1;
for (const rarity of RARITIES) {
  if (!(Number(rarity.chance) > 0)) continue;
  const span = Math.max(1, Math.round(ROLL_RANGE / rarity.chance));
  rarity.start = rangeCursor;
  rarity.end = rangeCursor + span - 1;
  rangeCursor = rarity.end + 1;
}

const coalTier = RARITIES[RARITIES.length - 1];
coalTier.start = rangeCursor;
coalTier.end = ROLL_RANGE;
{
  const coalSpan = ROLL_RANGE - rangeCursor + 1;
  coalTier.chance = ROLL_RANGE / Math.max(1, coalSpan);
}
if (rangeCursor > ROLL_RANGE) {
  console.warn("Rarity table is larger than the roll range; check the chance list.");
}

// Event-exclusive rarity. It is registered for inventory/admin UI, but its
// roll is only possible while SCORCHING SUN is active.
const SOLAR_RARITY = Object.freeze({ name: "Solar", chance: 10000000, color: "#ff8a32" });
RARITIES.unshift(SOLAR_RARITY);

const RARITY_BY_NAME = new Map(RARITIES.map(rarity => [rarity.name, rarity]));

function rollRarity() {
  const ticket = 1 + Math.floor(Math.random() * ROLL_RANGE);
  for (const rarity of RARITIES) {
    if (rarity.start !== undefined && ticket >= rarity.start && ticket <= rarity.end) {
      return rarity;
    }
  }
  return coalTier;
}

/* -------------------------------------------------------------------------- */
/* Database                                                                   */
/* -------------------------------------------------------------------------- */
let db = { players: {}, settings: {} };
try {
  if (fs.existsSync(DB_FILE)) {
    const rawDB = fs.readFileSync(DB_FILE, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(rawDB);
    if (parsed && parsed.players && typeof parsed.players === "object") db = parsed;
  }
} catch (error) {
  console.error("Could not read database.json; starting with an empty database:", error);
}
if (!db.settings || typeof db.settings !== "object") db.settings = {};
if (!db.players || typeof db.players !== "object") db.players = {};
if (!db.settings.ipRegistrationBypass || typeof db.settings.ipRegistrationBypass !== "object") {
  db.settings.ipRegistrationBypass = {};
}
if (!db.friendships || typeof db.friendships !== "object") db.friendships = {};
if (!db.friendRequests || typeof db.friendRequests !== "object") db.friendRequests = {};
if (!db.directMessages || typeof db.directMessages !== "object") db.directMessages = {};
if (!Array.isArray(db.auctions)) db.auctions = [];
if (!db.stats || typeof db.stats !== "object") db.stats = {};
db.stats.auctionTaxCollected = Math.max(0, Math.floor(Number(db.stats.auctionTaxCollected) || 0));
let fastCooldown = db.settings.fastCooldown === true;

// Create the first cloud snapshot only when both stores were confirmed empty.
// After a failed restore this stays false, so an empty database can never
// replace a real snapshot. No-op without TUSO_DB_KEY.
if (dbCloud.shouldBootstrap()) dbCloud.persist(JSON.stringify(db, null, 2));

// Five minutes by default. TUSO_RITUAL_MS is only for local testing.
const TUSO_RITUAL_DURATION_MS = Math.max(
  30000,
  Number(process.env.TUSO_RITUAL_MS) || 5 * 60 * 1000
);
let activeTusoRitual = null;
let ritualEndTimer = null;
let ritualStage2Timer = null;
let ritualMeteorTimer = null;
const ritualMeteorTimeouts = new Set();
const activeMeteorDrops = new Map();

// Final-minute battle phase.
const BATTLE_READY_LEAD_MS = 60000;
const BATTLE_READY_WINDOW_MS = 15000;
const BATTLE_COUNTDOWN_MS = 3500;
const BATTLE_CRAZY_INTERVAL_MS = 1800;
const BATTLE_FALL_MS = 1200;
const BATTLE_HIT_RADIUS = 6.5;
const BATTLE_HIT_COOLDOWN_MS = 350;
const BATTLE_HIT_DAMAGE = 20;
const BATTLE_MAX_HP = 100;
const POSITION_HISTORY_MS = 2500;
const BATTLE_METEOR_POOL = RARITIES.filter(rarity =>
  String(rarity.name).toLowerCase() !== "tuso" && Number(rarity.chance) >= 5000
);
let battleReadyPhase = false;
let battleActive = false;
let battleCombatAt = 0;
let battleReadyTimer = null;
let battleStartTimer = null;
let battleWaiting = new Set();
let battleReadyVotes = new Set();

// The transformed moon triggers a meteor shower. Drops are collectible event
// rewards: they never grant Tuso and never touch normal roll counts or RNG.
const METEOR_STAGE_DELAY_MS = 30000;
const METEOR_INTERVAL_MS = 12000;
const METEOR_FALL_MS = 2200;
const METEOR_DROP_LIFETIME_MS = 90000;
const METEOR_COLLECT_RADIUS = 9;
const METEOR_POOL = RARITIES.filter(rarity =>
  !["tuso", "solar"].includes(String(rarity.name).toLowerCase()) && Number(rarity.chance) >= 50
);

function publicMeteorDrop(drop) {
  return {
    id: drop.id,
    rarity: drop.rarity,
    chance: drop.chance,
    color: drop.color,
    x: drop.x,
    z: drop.z,
    createdAt: drop.createdAt,
    expiresAt: drop.expiresAt
  };
}

function clearMeteorDrops() {
  for (const drop of activeMeteorDrops.values()) {
    clearTimeout(drop.expireTimer);
    ritualMeteorTimeouts.delete(drop.expireTimer);
  }
  activeMeteorDrops.clear();
}

function clearRitualEventTimers() {
  clearTimeout(ritualStage2Timer);
  ritualStage2Timer = null;
  clearInterval(ritualMeteorTimer);
  ritualMeteorTimer = null;
  clearTimeout(battleReadyTimer);
  battleReadyTimer = null;
  clearTimeout(battleStartTimer);
  battleStartTimer = null;
  battleReadyPhase = false;
  battleActive = false;
  battleCombatAt = 0;
  battleWaiting.clear();
  battleReadyVotes.clear();
  for (const player of Object.values(db.players)) {
    if (!player || typeof player !== "object") continue;
    player.battleHp = BATTLE_MAX_HP;
    player.battleAlive = true;
  }
  for (const timer of ritualMeteorTimeouts) clearTimeout(timer);
  ritualMeteorTimeouts.clear();
  clearMeteorDrops();
}

function broadcastBattleReady() {
  io.emit("battle_ready_update", {
    ready: [...battleReadyVotes],
    waiting: [...battleWaiting],
    total: battleWaiting.size
  });
}

function beginBattleReady() {
  if (!activeTusoRitual || activeTusoRitual.endsAt <= Date.now()) return;
  battleWaiting = new Set(online.keys());
  battleReadyVotes = new Set();
  battleReadyPhase = true;
  io.emit("battle_ready_phase", {
    endsAt: activeTusoRitual.endsAt,
    windowMs: BATTLE_READY_WINDOW_MS,
    players: [...battleWaiting]
  });
  broadcastBattleReady();
  // Solo players don't have to wait for imaginary teammates.
  battleReadyTimer = setTimeout(
    startBattle,
    battleWaiting.size <= 1 ? 1200 : BATTLE_READY_WINDOW_MS
  );
  console.log("[event] final-minute ready check started");
}

function markBattleReady(username) {
  if (!battleReadyPhase || !battleWaiting.has(username)) return;
  battleReadyVotes.add(username);
  broadcastBattleReady();
  if (battleReadyVotes.size >= battleWaiting.size) startBattle();
}

function startBattle() {
  if (battleActive) return;
  clearTimeout(battleReadyTimer);
  battleReadyTimer = null;
  battleReadyPhase = false;
  battleActive = true;
  const now = Date.now();
  battleCombatAt = now + BATTLE_COUNTDOWN_MS;

  for (const [username] of online) {
    const player = db.players[username];
    if (!player) continue;
    player.battleHp = BATTLE_MAX_HP;
    player.battleAlive = true;
  }

  clearInterval(ritualMeteorTimer);
  ritualMeteorTimer = setInterval(emitRitualMeteor, BATTLE_CRAZY_INTERVAL_MS);
  emitRitualMeteor();
  emitRitualMeteor();

  io.emit("battle_start", {
    startedAt: now,
    combatAt: battleCombatAt,
    endsAt: activeTusoRitual ? activeTusoRitual.endsAt : now + 60000
  });
  console.log("[event] battle began — rare meteor frenzy");
}

function battleStateFor(username) {
  return {
    active: battleActive,
    readyPhase: battleReadyPhase,
    combatAt: battleCombatAt,
    hp: (db.players[username] && Number(db.players[username].battleHp)) || BATTLE_MAX_HP,
    alive: !db.players[username] || db.players[username].battleAlive !== false,
    ready: battleReadyVotes.has(username),
    readyPlayers: [...battleReadyVotes],
    waiting: [...battleWaiting]
  };
}

function endBattle() {
  if (!battleActive && !battleReadyPhase) return;
  clearTimeout(battleReadyTimer);
  battleReadyTimer = null;
  battleReadyPhase = false;
  battleActive = false;
  battleCombatAt = 0;
  battleWaiting.clear();
  battleReadyVotes.clear();
  for (const player of Object.values(db.players)) {
    if (!player || typeof player !== "object") continue;
    player.battleHp = BATTLE_MAX_HP;
    player.battleAlive = true;
  }
  io.emit("battle_end", { endedAt: Date.now() });
  console.log("[event] battle ended — everyone respawned");
}

function positionAtTime(player, time) {
  const history = player && player.positionHistory;
  if (!Array.isArray(history) || !history.length) return null;
  let best = null;
  for (const entry of history) {
    if (entry.t > time) break;
    best = entry;
  }
  return best;
}

function handleBattleAttack(socket, username, data) {
  if (!battleActive || Date.now() < battleCombatAt) return;
  const attacker = db.players[username];
  if (!attacker || attacker.battleAlive === false) return;
  const now = Date.now();
  if (now - (socket.data.lastBattleAttackAt || 0) < BATTLE_HIT_COOLDOWN_MS) return;
  socket.data.lastBattleAttackAt = now;
  io.emit("battle_attack", { username });

  // Use the attacker's live swing position instead of the last 10Hz move tick.
  const payload = data && typeof data === "object" ? data : {};
  const givenX = Number(payload.x);
  const givenZ = Number(payload.z);
  const givenRotation = Number(payload.rotation);
  const ax = Number.isFinite(givenX) ? Math.max(-500, Math.min(500, givenX)) : (Number(attacker.x) || 0);
  const az = Number.isFinite(givenZ) ? Math.max(-500, Math.min(500, givenZ)) : (Number(attacker.z) || 0);
  const facing = Number.isFinite(givenRotation) ? givenRotation : (Number(attacker.rotation) || 0);
  attacker.x = ax;
  attacker.z = az;
  attacker.rotation = facing;

  // Lag compensation: check targets where the attacker actually saw them.
  const ping = Math.max(0, Math.min(400,
    Number(payload.ping) || Number(socket.data.pingMs) || 0
  ));
  const rewindTo = now - ping - 60;
  let targetName = null;
  let bestDistance = BATTLE_HIT_RADIUS;

  for (const [name] of online) {
    if (name === username) continue;
    const target = db.players[name];
    if (!target || target.battleAlive === false) continue;
    const past = positionAtTime(target, rewindTo);
    const tx = past ? past.x : (Number(target.x) || 0);
    const tz = past ? past.z : (Number(target.z) || 0);
    const dx = tx - ax;
    const dz = tz - az;
    const distance = Math.hypot(dx, dz);
    if (distance > bestDistance || distance < 0.01) continue;
    // Wider cone so a slightly laggy swing still counts in front.
    const dot = (Math.sin(facing) * dx + Math.cos(facing) * dz) / distance;
    if (dot < -0.2) continue;
    targetName = name;
    bestDistance = distance;
  }
  if (!targetName) return;

  const target = db.players[targetName];
  target.battleHp = Math.max(0, Number(target.battleHp) - BATTLE_HIT_DAMAGE);
  io.emit("battle_hit", {
    by: username, target: targetName, hp: target.battleHp, maxHp: BATTLE_MAX_HP
  });
  if (target.battleHp <= 0) {
    target.battleAlive = false;
    io.emit("battle_death", { username: targetName, by: username });
    console.log(`[event] ${targetName} was eliminated by ${username}`);
  }
}

function createMeteorDrop(meteor) {
  const now = Date.now();
  if (!activeTusoRitual || activeTusoRitual.endsAt <= now) return;
  const selected = RARITY_BY_NAME.get(meteor.rarity);
  if (!selected || String(selected.name).toLowerCase() === "tuso") return;

  const drop = {
    id: String(meteor.id),
    rarity: selected.name,
    chance: Number(meteor.chance) || 0,
    color: selected.color,
    x: Number(meteor.x) || 0,
    z: Number(meteor.z) || 0,
    createdAt: now,
    expiresAt: now + METEOR_DROP_LIFETIME_MS,
    expireTimer: null
  };
  drop.expireTimer = setTimeout(() => {
    if (activeMeteorDrops.get(drop.id) !== drop) return;
    ritualMeteorTimeouts.delete(drop.expireTimer);
    activeMeteorDrops.delete(drop.id);
    io.emit("void_meteor_expired", { id: drop.id, reason: "expired" });
  }, METEOR_DROP_LIFETIME_MS);
  ritualMeteorTimeouts.add(drop.expireTimer);
  activeMeteorDrops.set(drop.id, drop);

  io.emit("void_meteor_drop", publicMeteorDrop(drop));
  console.log(`[event] meteor drop ${drop.rarity} (1/${drop.chance}) landed at ${drop.x},${drop.z}`);
}

function collectMeteorDrop(socket, username, rawId) {
  const id = typeof rawId === "string" ? rawId : String(rawId || "");
  const drop = activeMeteorDrops.get(id);
  if (!drop) return;
  const player = db.players[username];
  if (!player) return;

  const now = Date.now();
  if (now > drop.expiresAt) {
    ritualMeteorTimeouts.delete(drop.expireTimer);
    activeMeteorDrops.delete(id);
    io.emit("void_meteor_expired", { id, reason: "expired" });
    return;
  }

  // The client only emits a collect request when the avatar is physically on
  // the drop. Do not reject it from a possibly stale 10Hz position snapshot.
  clearTimeout(drop.expireTimer);
  ritualMeteorTimeouts.delete(drop.expireTimer);
  activeMeteorDrops.delete(id);
  io.emit("void_meteor_collected", { id, username });

  const selected = RARITY_BY_NAME.get(drop.rarity);
  if (!selected || String(selected.name).toLowerCase() === "tuso") return;
  const chance = Number(drop.chance) || 0;
  const acquired = acquireItem(player, selected, chance, "meteor");
  const improved = chance > (Number(player.bestChance) || 0);
  if (improved) {
    player.bestRoll = selected.name;
    player.bestChance = chance;
  }
  const coinGain = awardCoins(player, coinRewardForChance(chance), "meteor drop");
  saveDB();

  socket.emit("roll_result", {
    player: username,
    name: selected.name,
    chance,
    color: selected.color,
    isNewBest: improved,
    isNewRarity: Boolean(acquired && acquired.isNew),
    itemId: acquired ? acquired.item.id : null,
    collectionUnique: acquired ? acquired.unique : uniqueCollectionCount(player),
    isMeteorDrop: true,
    totalRolls: Number(player.totalRolls) || 0,
    lastRoll: Number(player.lastRoll) || 0,
    nextRollAt: nextRollAtFor(player),
    cooldownMs: currentCooldownMs(),
    coins: player.coins,
    coinGain
  });
  socket.emit("player_stats", playerStatsFor(player));
  sendMarketUpdate(username);
  io.emit("leaderboard_update", leaderboard());
  io.emit("chat_message", {
    username: "VOID",
    message: `${username} collected ${selected.name} (1 in ${chance}) from a meteor drop.`,
    timestamp: now
  });
  console.log(`[event] ${username} collected meteor drop ${selected.name} (1/${chance})`);
}

// Use the real rarity odds for meteor rewards instead of picking uniformly
// from the list (which made Impossible/Secret drops far too common). Tuso is
// excluded; the battle pool only contains genuinely hard-to-get rolls.
function rollMeteorRarity(pool) {
  for (let attempt = 0; attempt < 250; attempt++) {
    const selected = rollRarity();
    if (pool.includes(selected)) return selected;
  }
  return pool[pool.length - 1];
}

function emitRitualMeteor() {
  const now = Date.now();
  if (!activeTusoRitual || activeTusoRitual.endsAt <= now) return;
  const pool = battleActive ? BATTLE_METEOR_POOL : METEOR_POOL;
  const fallMs = battleActive ? BATTLE_FALL_MS : METEOR_FALL_MS;
  const selected = rollMeteorRarity(pool);
  const meteor = {
    id: `${now}-${Math.floor(Math.random() * 100000)}`,
    x: Math.round((Math.random() * 2 - 1) * 26 * 10) / 10,
    z: Math.round((Math.random() * 2 - 1) * 26 * 10) / 10,
    rarity: selected.name,
    chance: Number(selected.chance) || 50,
    color: selected.color,
    fallMs,
    startedAt: now,
    impactAt: now + fallMs
  };
  io.emit("void_meteor", meteor);
  const timer = setTimeout(() => {
    ritualMeteorTimeouts.delete(timer);
    createMeteorDrop(meteor);
  }, fallMs + 60);
  ritualMeteorTimeouts.add(timer);
  console.log(`[event] meteor ${meteor.rarity} (1/${meteor.chance}) falls toward ${meteor.x},${meteor.z}`);
}

function startTusoRitual(playerName) {
  const now = Date.now();
  if (activeTusoRitual && activeTusoRitual.endsAt > now) return;
  activeTusoRitual = {
    startedAt: now,
    endsAt: now + TUSO_RITUAL_DURATION_MS,
    durationMs: TUSO_RITUAL_DURATION_MS,
    player: String(playerName || "A player")
  };
  clearRitualEventTimers();
  ritualEndTimer = setTimeout(() => {
    endBattle();
    clearRitualEventTimers();
    activeTusoRitual = null;
    io.emit("tuso_ritual_end", { endedAt: Date.now() });
    console.log("[event] TUSO ritual ended");
  }, TUSO_RITUAL_DURATION_MS + 50);

  // One minute before the event ends, everyone must click READY.
  battleStartTimer = setTimeout(
    beginBattleReady,
    Math.max(1000, TUSO_RITUAL_DURATION_MS - BATTLE_READY_LEAD_MS)
  );

  // At 30 seconds the moon transforms and the sky starts dropping meteors.
  ritualStage2Timer = setTimeout(() => {
    if (!activeTusoRitual || activeTusoRitual.endsAt <= Date.now()) return;
    io.emit("void_ritual_stage2", { at: Date.now(), endsAt: activeTusoRitual.endsAt });
    emitRitualMeteor();
    ritualMeteorTimer = setInterval(emitRitualMeteor, METEOR_INTERVAL_MS);
    console.log("[event] the moon transformed — meteor shower begun");
  }, Math.min(METEOR_STAGE_DELAY_MS, Math.max(1000, TUSO_RITUAL_DURATION_MS - 2000)));

  io.emit("tuso_ritual_start", activeTusoRitual);
  console.log(`[event] TUSO ritual started by ${activeTusoRitual.player} for ${Math.round(TUSO_RITUAL_DURATION_MS / 1000)}s`);
}


// Migrate older saves where chance was stored as a probability (0.01)
// instead of the denominator (100), and fill in fields added later.
for (const player of Object.values(db.players)) {
  if (!player || typeof player !== "object") continue;
  const oldChance = Number(player.bestChance);
  if (Number.isFinite(oldChance) && oldChance > 0 && oldChance < 1) {
    player.bestChance = Math.round(1 / oldChance);
  }
  player.totalRolls = Math.max(0, Math.floor(Number(player.totalRolls) || 0));
  player.coins = Math.max(0, Math.floor(Number(player.coins) || 0));
  if (!Array.isArray(player.adminPendingRewards)) player.adminPendingRewards = [];
  if (!player.profile || typeof player.profile !== "object") {
    player.profile = { bannerUrl: "", pfpUrl: "" };
  }
  player.profile.bannerUrl = typeof player.profile.bannerUrl === "string" ? player.profile.bannerUrl : "";
  player.profile.pfpUrl = typeof player.profile.pfpUrl === "string" ? player.profile.pfpUrl : "";
  if (!Array.isArray(player.badges)) player.badges = [];
  player.badges = [...new Set(player.badges.filter(badge => BADGES.has(badge)))];
  player.minigameWins = Math.max(0, Math.floor(Number(player.minigameWins) || 0));
  player.title = typeof player.title === "string" ? player.title : null;
  player.registrationIp = typeof player.registrationIp === "string" ? player.registrationIp : null;
  player.createdAt = Number(player.createdAt) || 0;
  player.lastSeen = Number(player.lastSeen) || 0;
  // The Void Market: clean any hand-edited or older item entries.
  if (!Array.isArray(player.inventory)) player.inventory = [];
  player.inventory = player.inventory
    .filter(item => item && typeof item === "object" && RARITY_BY_NAME.has(item.rarity))
    .map(item => ({
      id: typeof item.id === "string" && item.id ? item.id : makeItemId(),
      rarity: item.rarity,
      chance: Math.max(1, Math.floor(Number(item.chance) || Number(RARITY_BY_NAME.get(item.rarity).chance) || 1)),
      color: typeof item.color === "string" ? item.color : RARITY_BY_NAME.get(item.rarity).color,
      obtainedAt: Number(item.obtainedAt) || Date.now(),
      source: typeof item.source === "string" ? item.source.slice(0, 16) : "roll"
    }));
  if (!player.collection || typeof player.collection !== "object") player.collection = {};
  // Give returning players a starting point in the new collection index:
  // their best roll becomes the first discovered rarity and first item.
  if (Object.keys(player.collection).length === 0 && player.bestRoll && RARITY_BY_NAME.has(player.bestRoll)) {
    const best = RARITY_BY_NAME.get(player.bestRoll);
    const when = Number(player.lastRoll) || Number(player.createdAt) || Date.now();
    registerCollection(player, best.name, when);
    player.inventory.push({
      id: makeItemId(),
      rarity: best.name,
      chance: Math.max(1, Math.floor(Number(player.bestChance) || Number(best.chance) || 1)),
      color: best.color,
      obtainedAt: when,
      source: "legacy"
    });
  }
  trimInventory(player);
}

// Clean hand-edited or older auction entries. Listings whose item no longer
// matches a real rarity are dropped; expired listings settle on server start.
db.auctions = (Array.isArray(db.auctions) ? db.auctions : [])
  .filter(listing => listing && typeof listing === "object" &&
    typeof listing.seller === "string" && listing.item &&
    RARITY_BY_NAME.has(listing.item.rarity))
  .map(listing => {
    const rarity = RARITY_BY_NAME.get(listing.item.rarity);
    return {
      id: typeof listing.id === "string" && listing.id ? listing.id : makeItemId(),
      seller: listing.seller,
      item: {
        id: typeof listing.item.id === "string" && listing.item.id ? listing.item.id : makeItemId(),
        rarity: listing.item.rarity,
        chance: Math.max(1, Math.floor(Number(listing.item.chance) || Number(rarity.chance) || 1)),
        color: typeof listing.item.color === "string" ? listing.item.color : rarity.color,
        obtainedAt: Number(listing.item.obtainedAt) || Date.now(),
        source: typeof listing.item.source === "string" ? listing.item.source.slice(0, 16) : "roll"
      },
      startPrice: Math.max(1, Math.floor(Number(listing.startPrice) || 1)),
      buyoutPrice: Math.max(0, Math.floor(Number(listing.buyoutPrice) || 0)),
      createdAt: Number(listing.createdAt) || Date.now(),
      endsAt: Number(listing.endsAt) || (Date.now() + AUCTION_DEFAULT_DURATION_MS),
      highestBid: listing.highestBid && listing.highestBid.bidder ? {
        bidder: String(listing.highestBid.bidder),
        amount: Math.max(1, Math.floor(Number(listing.highestBid.amount) || 1)),
        at: Number(listing.highestBid.at) || Date.now()
      } : null,
      bids: Array.isArray(listing.bids) ? listing.bids.slice(-AUCTION_BID_HISTORY_MAX) : []
    };
  });

let saveTimer = null;
function writeLocalDB(serialized) {
  const tempFile = DB_FILE + ".tmp";
  fs.writeFileSync(tempFile, serialized);
  fs.renameSync(tempFile, DB_FILE);
  // Keeps the encrypted copy in sync for the Render backup workflow.
  dbCloud.persist(serialized);
}

function saveDB() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      writeLocalDB(JSON.stringify(db, null, 2));
    } catch (error) {
      console.error("Database save failed:", error);
    }
  }, 100);
}

function flushDB() {
  clearTimeout(saveTimer);
  try {
    writeLocalDB(JSON.stringify(db, null, 2));
  } catch (error) {
    console.error("Database flush failed:", error);
  }
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */
const online = new Map(); // username -> socket id
const socketUsers = new Map(); // socket id -> username
const chatHistory = [];
const CHAT_MAX_LENGTH = 180;
const CHAT_COOLDOWN_MS = 900;
const DM_MAX_LENGTH = 500;
const DM_HISTORY_MAX = 200;
const FRIEND_REQUEST_LIMIT = 40;
const DM_COOLDOWN_MS = 220;

/* -------------------------------------------------------------------------- */
function currentCooldownMs() {
  // ADMIN ABUSE shortens every roll to 15 seconds while it is running.
  // Fast mode (2s) still wins if an admin already enabled it.
  if (activeVoidStorm && activeVoidStorm.type === ADMIN_ABUSE_STORM.type && !fastCooldown) return ABUSE_COOLDOWN_MS;
  return fastCooldown ? FAST_COOLDOWN_MS : NORMAL_COOLDOWN_MS;
}

function nextRollAtFor(player) {
  const lastRoll = Number(player.lastRoll) || 0;
  return lastRoll > 0 ? lastRoll + currentCooldownMs() : 0;
}

function ensurePlayer(username) {
  let player = db.players[username];
  if (!player) {
    player = db.players[username] = {
      username,
      x: 0, y: 0, z: 5, rotation: 0, color: 0xff3366,
      bestRoll: null, bestChance: 0, lastRoll: 0, totalRolls: 0,
      profile: { bannerUrl: "", pfpUrl: "" }, badges: [], minigameWins: 0,
      title: null, registrationIp: null, coins: 0,
      createdAt: Date.now(), lastSeen: Date.now()
    };
  }
  player.username = username;
  player.totalRolls = Math.max(0, Math.floor(Number(player.totalRolls) || 0));
  player.coins = Math.max(0, Math.floor(Number(player.coins) || 0));
  if (!Array.isArray(player.adminPendingRewards)) player.adminPendingRewards = [];
  if (!player.profile || typeof player.profile !== "object") {
    player.profile = { bannerUrl: "", pfpUrl: "" };
  }
  if (!Array.isArray(player.badges)) player.badges = [];
  player.badges = [...new Set(player.badges.filter(badge => BADGES.has(badge)))];
  player.minigameWins = Math.max(0, Math.floor(Number(player.minigameWins) || 0));
  player.title = typeof player.title === "string" ? player.title : null;
  player.registrationIp = typeof player.registrationIp === "string" ? player.registrationIp : null;
  player.createdAt = Number(player.createdAt) || Date.now();
  ensureInventory(player);
  return player;
}

function publicPlayer(player) {
  return {
    username: player.username,
    x: Number(player.x) || 0,
    y: Math.max(0, Math.min(6, Number(player.y) || 0)),
    z: Number(player.z) || 5,
    rotation: Number(player.rotation) || 0,
    color: Number(player.color) || 0xff3366,
    title: typeof player.title === "string" ? player.title : null,
    badges: Array.isArray(player.badges) ? [...player.badges] : [],
    profile: {
      bannerUrl: String((player.profile && player.profile.bannerUrl) || ""),
      pfpUrl: String((player.profile && player.profile.pfpUrl) || ""),
    }
  };
}

function onlinePlayersSnapshot() {
  const result = {};
  for (const [username] of online) {
    const player = db.players[username];
    if (player) result[username] = publicPlayer(player);
  }
  return result;
}

function playerStatsFor(player) {
  const rarity = player.bestRoll ? RARITY_BY_NAME.get(player.bestRoll) : null;
  return {
    username: player.username,
    bestRoll: player.bestRoll || null,
    bestChance: Number(player.bestChance) || 0,
    bestColor: rarity ? rarity.color : "#e6e6e6",
    totalRolls: Number(player.totalRolls) || 0,
    lastRoll: Number(player.lastRoll) || 0,
    nextRollAt: nextRollAtFor(player),
    cooldownMs: currentCooldownMs(),
    online: online.has(player.username),
    isAdmin: isAdminName(player.username),
    profile: {
      bannerUrl: String((player.profile && player.profile.bannerUrl) || ""),
      pfpUrl: String((player.profile && player.profile.pfpUrl) || ""),
    },
    badges: Array.isArray(player.badges) ? [...player.badges] : [],
    title: typeof player.title === "string" ? player.title : null,
    minigameWins: Math.max(0, Math.floor(Number(player.minigameWins) || 0)),
    coins: Math.max(0, Math.floor(Number(player.coins) || 0)),
    collection: collectionSummary(player),
    inventoryCount: Array.isArray(player.inventory) ? player.inventory.length : 0,
    createdAt: Number(player.createdAt) || 0,
    lastSeen: Number(player.lastSeen) || 0
  };
}

/* -------------------------------------------------------------------------- */
/* Void coins                                                                 */
/* -------------------------------------------------------------------------- */
// A roll pays coins based on the rarity odds, so rare discoveries matter even
// after they are sold. The curve is deliberately flat at the low end: Coal is
// worth 1 coin, a 1-in-5,000,000 Tuso is worth about 100.
function coinRewardForChance(chance) {
  const n = Math.max(1, Number(chance) || 1);
  return 1 + Math.max(1, Math.round(Math.pow(n, 0.3)));
}

// Display / trade value of an item. Rainbow variants are worth ten times as
// much, which is the whole point of the RAINBOW ROLL event.
function itemValueForChance(chance, rainbow) {
  const base = coinRewardForChance(chance) * 10;
  return rainbow ? base * RAINBOW_VALUE_MULTIPLIER : base;
}

function itemIsRainbow(item) {
  return Boolean(item && item.rainbow);
}

function voidStormCoinMultiplier() {
  if (!activeVoidStorm) return 1;
  if (activeVoidStorm.type === "blackout") return 2;
  if (activeVoidStorm.type === "admin_abuse") return 3;
  return 1;
}

function voidStormIsRainbow() {
  return Boolean(activeVoidStorm && (activeVoidStorm.type === "rainbow_roll" || activeVoidStorm.type === "admin_abuse"));
}

function voidStormHasLuckBoost() {
  return Boolean(activeVoidStorm && (activeVoidStorm.type === "meteor_shower" || activeVoidStorm.type === "admin_abuse"));
}

function emitPlayerStats(player) {
  if (!player || !player.username) return;
  const socketId = online.get(player.username);
  const socket = socketId && io.sockets.sockets.get(socketId);
  if (socket && socket.connected) socket.emit("player_stats", playerStatsFor(player));
}

// Raw credit: refunds and auction payouts never get the blackout multiplier.
function creditCoins(player, amount) {
  if (!player) return 0;
  const value = Math.max(0, Math.floor(Number(amount) || 0));
  if (!value) return 0;
  player.coins = Math.max(0, Math.floor(Number(player.coins) || 0)) + value;
  emitPlayerStats(player);
  return value;
}

function awardCoins(player, base, reason) {
  if (!player) return 0;
  const multiplier = voidStormCoinMultiplier();
  const amount = Math.max(0, Math.floor(Number(base) || 0)) * multiplier;
  if (!amount) return 0;
  player.coins = Math.max(0, Math.floor(Number(player.coins) || 0)) + amount;
  const socketId = online.get(player.username);
  const socket = socketId && io.sockets.sockets.get(socketId);
  if (socket && socket.connected) {
    socket.emit("coins:gain", {
      amount,
      balance: player.coins,
      reason: String(reason || "reward"),
      multiplier
    });
    socket.emit("player_stats", playerStatsFor(player));
  }
  return amount;
}

function spendCoins(player, amount) {
  if (!player) return false;
  const value = Math.max(0, Math.floor(Number(amount) || 0));
  if (!value || Math.floor(Number(player.coins) || 0) < value) return false;
  player.coins = Math.floor(Number(player.coins) || 0) - value;
  return true;
}

/* -------------------------------------------------------------------------- */
/* Void storms (timed world events)                                           */
/* -------------------------------------------------------------------------- */
function publicVoidStorm() {
  if (!activeVoidStorm) return null;
  return {
    type: activeVoidStorm.type,
    name: activeVoidStorm.name,
    description: activeVoidStorm.description,
    color: activeVoidStorm.color,
    startedAt: activeVoidStorm.startedAt,
    endsAt: activeVoidStorm.endsAt,
    durationMs: activeVoidStorm.durationMs,
    coinMultiplier: voidStormCoinMultiplier(),
    rainbow: voidStormIsRainbow(),
    luckBoost: voidStormHasLuckBoost(),
    cooldownMs: currentCooldownMs(),
    mythicEvents: activeVoidStorm.type === ADMIN_ABUSE_STORM.type,
    portal: activeVoidStorm.type === "void_rift" ? { ...VOID_RIFT_PORTAL } : null
  };
}

function voidStormState() {
  return {
    active: publicVoidStorm(),
    nextAt: activeVoidStorm ? 0 : voidStormNextAt,
    intervalMs: VOID_STORM_INTERVAL_MS,
    durationMs: VOID_STORM_DURATION_MS
  };
}

function broadcastVoidStorm() {
  io.emit("void:storm", voidStormState());
}

let abuseMythicTimer = null;
let abuseMythicCount = 0;
function stopAbuseMythicEvents() {
  clearTimeout(abuseMythicTimer);
  abuseMythicTimer = null;
}
function scheduleAbuseMythicEvent(delayMs) {
  stopAbuseMythicEvents();
  const delay = delayMs !== undefined
    ? Math.max(1000, Number(delayMs) || 1000)
    : ABUSE_MYTHIC_INTERVAL_MIN_MS + Math.random() * (ABUSE_MYTHIC_INTERVAL_MAX_MS - ABUSE_MYTHIC_INTERVAL_MIN_MS);
  abuseMythicTimer = setTimeout(() => {
    abuseMythicTimer = null;
    if (!activeVoidStorm || activeVoidStorm.type !== ADMIN_ABUSE_STORM.type) return;
    const event = ABUSE_MYTHIC_EVENTS[Math.floor(Math.random() * ABUSE_MYTHIC_EVENTS.length)];
    abuseMythicCount += 1;
    const payload = {
      ...event,
      index: abuseMythicCount,
      at: Date.now()
    };
    io.emit("void:abuse_event", payload);
    io.emit("chat_message", {
      username: "VOID",
      message: `MYTHIC EVENT UNLOCKED: ${event.name} — ${event.description}`,
      timestamp: Date.now()
    });
    console.log(`[abuse] mythic event ${event.name}`);
    scheduleAbuseMythicEvent();
  }, delay);
}

function clearScorchingAttacks() {
  for (const timer of scorchingAttackTimers) clearTimeout(timer);
  scorchingAttackTimers = [];
}

function scheduleScorchingAttacks(startedAt) {
  clearScorchingAttacks();
  // Start five seconds after the 50-second cinematic, then keep pressure on
  // players with frequent server-timed waves for almost the whole event.
  const waveOffsets = [];
  for (let offset = 55000; offset < 590000; offset += 22000) waveOffsets.push(offset);
  waveOffsets.forEach((offset, index) => {
    const delay = Math.max(0, startedAt + offset - Date.now());
    const attackType = index % 5 === 4 ? "crush" : (index % 3 === 1 ? "solar_barrage" : "missile");
    const warningTimer = setTimeout(() => {
      if (!activeVoidStorm || activeVoidStorm.type !== SCORCHING_SUN_STORM.type) return;
      const attackId = `solar-${startedAt}-${offset}`;
      for (const [username, socketId] of online) {
        io.to(socketId).emit("scorching:attack", {
          phase: "warning", attackId, target: username, impactIn: 1350,
          wave: index + 1, attackType
        });
      }
      const impactTimer = setTimeout(() => {
        if (!activeVoidStorm || activeVoidStorm.type !== SCORCHING_SUN_STORM.type) return;
        for (const [username, socketId] of online) {
          io.to(socketId).emit("scorching:attack", {
            phase: "impact", attackId, target: username,
            wave: index + 1, attackType
          });
        }
      }, 1350);
      scorchingAttackTimers.push(impactTimer);
    }, delay);
    scorchingAttackTimers.push(warningTimer);
  });
}

function beginVoidStorm(forcedType) {
  const now = Date.now();
  let storm;
  if (forcedType) {
    storm = stormDefinition(String(forcedType));
    if (!storm) return null;
    const index = VOID_STORMS.findIndex(entry => entry.type === storm.type);
    if (index >= 0) voidStormIndex = index;
  } else {
    voidStormIndex = (voidStormIndex + 1) % VOID_STORMS.length;
    storm = VOID_STORMS[voidStormIndex];
  }

  // Starting an admin event replaces whatever is running, cleanly.
  if (activeVoidStorm) {
    const replaced = activeVoidStorm;
    activeVoidStorm = null;
    clearScorchingAttacks();
    clearTimeout(voidStormEndTimer);
    voidStormEndTimer = null;
    io.emit("void:storm_end", { type: replaced.type, endedAt: now });
  }
  stopAbuseMythicEvents();
  clearTimeout(voidStormStartTimer);
  voidStormStartTimer = null;

  const duration = Math.max(5000, Number(storm.durationMs) || VOID_STORM_DURATION_MS);
  activeVoidStorm = {
    ...storm,
    startedAt: now,
    endsAt: now + duration,
    durationMs: duration
  };
  voidStormNextAt = 0;
  voidStormEndTimer = setTimeout(endVoidStorm, duration);
  if (storm.type === SCORCHING_SUN_STORM.type) scheduleScorchingAttacks(now);
  io.emit("void:storm_start", publicVoidStorm());
  broadcastVoidStorm();
  io.emit("chat_message", {
    username: "VOID",
    message: `VOID STORM: ${storm.name} — ${storm.description}`,
    timestamp: now
  });
  if (storm.type === ADMIN_ABUSE_STORM.type) {
    abuseMythicCount = 0;
    scheduleAbuseMythicEvent(ABUSE_MYTHIC_FIRST_DELAY_MS);
  }
  console.log(`[storm] ${storm.name} started for ${Math.round(duration / 1000)}s`);
  return publicVoidStorm();
}

function endVoidStorm() {
  if (!activeVoidStorm) return;
  const ended = activeVoidStorm;
  activeVoidStorm = null;
  stopAbuseMythicEvents();
  clearScorchingAttacks();
  clearTimeout(voidStormEndTimer);
  voidStormEndTimer = null;
  voidStormNextAt = Date.now() + VOID_STORM_INTERVAL_MS;
  io.emit("void:storm_end", { type: ended.type, endedAt: Date.now() });
  broadcastVoidStorm();
  scheduleVoidStorm(VOID_STORM_INTERVAL_MS);
  console.log(`[storm] ${ended.name} ended`);
}

function scheduleVoidStorm(delayMs) {
  clearTimeout(voidStormStartTimer);
  voidStormNextAt = Date.now() + Math.max(0, Number(delayMs) || 0);
  voidStormStartTimer = setTimeout(() => {
    voidStormStartTimer = null;
    beginVoidStorm();
  }, Math.max(0, Number(delayMs) || 0));
}

function startVoidStormLoop() {
  if (voidStormStartTimer || activeVoidStorm) return;
  scheduleVoidStorm(VOID_STORM_FIRST_DELAY_MS);
  console.log(`[storm] first void storm in ${Math.round(VOID_STORM_FIRST_DELAY_MS / 1000)}s`);
}

/* -------------------------------------------------------------------------- */
/* The Void Market: inventory, collection and trading                         */
/* -------------------------------------------------------------------------- */
function makeItemId() {
  return crypto.randomBytes(8).toString("hex");
}

function ensureInventory(player) {
  if (!Array.isArray(player.inventory)) player.inventory = [];
  if (!player.collection || typeof player.collection !== "object") player.collection = {};
  return player.inventory;
}

function trimInventory(player) {
  const inventory = ensureInventory(player);
  while (inventory.length > INVENTORY_CAP) {
    // Drop the oldest item that is not the player's rarest, so a Tuso or
    // another best roll is never silently thrown away by the cap.
    let maxChance = 0;
    for (const item of inventory) {
      maxChance = Math.max(maxChance, Number(item && item.chance) || 0);
    }
    let dropIndex = -1;
    for (let i = 0; i < inventory.length; i++) {
      if ((Number(inventory[i] && inventory[i].chance) || 0) < maxChance) {
        dropIndex = i;
        break;
      }
    }
    if (dropIndex < 0) dropIndex = 0;
    inventory.splice(dropIndex, 1);
  }
}

function registerCollection(player, rarityName, when) {
  ensureInventory(player);
  const name = String(rarityName || "");
  if (!name) return false;
  const entry = player.collection[name];
  const isNew = !entry || (Number(entry.count) || 0) <= 0;
  if (isNew) {
    player.collection[name] = { count: 1, firstAt: Number(when) || Date.now() };
  } else {
    entry.count = Math.max(0, Math.floor(Number(entry.count) || 0)) + 1;
    entry.firstAt = Number(entry.firstAt) || Number(when) || Date.now();
  }
  return isNew;
}

function uniqueCollectionCount(player) {
  const collection = player && player.collection;
  if (!collection || typeof collection !== "object") return 0;
  let unique = 0;
  for (const rarity of RARITIES) {
    const entry = collection[rarity.name];
    if (entry && Number(entry.count) > 0) unique += 1;
  }
  return unique;
}

function checkArchivistBadge(player) {
  if (!player || !Array.isArray(player.badges)) return false;
  if (uniqueCollectionCount(player) < ARCHIVIST_UNIQUE_TARGET) return false;
  if (player.badges.includes("archivist")) return false;
  player.badges.push("archivist");
  io.emit("chat_message", {
    username: "VOID",
    message: `${player.username} discovered ${ARCHIVIST_UNIQUE_TARGET} different rarities and earned the ARCHIVIST badge!`,
    timestamp: Date.now()
  });
  const socketId = online.get(player.username);
  const socket = socketId && io.sockets.sockets.get(socketId);
  if (socket && socket.connected) socket.emit("player_stats", playerStatsFor(player));
  broadcastPlayerProfile(player.username);
  return true;
}

function acquireItem(player, rarity, chance, source, options) {
  if (!player || !rarity) return null;
  ensureInventory(player);
  const now = Date.now();
  const rainbow = Boolean(options && options.rainbow);
  const mutation = options && options.mutation ? String(options.mutation) : null;
  const item = {
    id: makeItemId(),
    rarity: rarity.name,
    chance: Math.max(1, Math.floor(Number(chance) || Number(rarity.chance) || 1)),
    color: rarity.color,
    rainbow,
    mutation,
    obtainedAt: now,
    source: String(source || "roll").slice(0, 16)
  };
  player.inventory.push(item);
  trimInventory(player);
  const isNew = registerCollection(player, rarity.name, now);
  const badgeEarned = checkArchivistBadge(player);
  return { item, isNew, badgeEarned, unique: uniqueCollectionCount(player) };
}

function publicItem(item) {
  if (!item || typeof item !== "object") return null;
  const chance = Math.max(0, Math.floor(Number(item.chance) || 0));
  const rainbow = itemIsRainbow(item);
  return {
    id: String(item.id || ""),
    rarity: String(item.rarity || ""),
    chance,
    color: String(item.color || "#ffffff"),
    rainbow,
    mutation: typeof item.mutation === "string" ? item.mutation : null,
    value: itemValueForChance(chance, rainbow),
    obtainedAt: Number(item.obtainedAt) || 0,
    source: String(item.source || "roll")
  };
}

function inventoryItemById(player, id) {
  if (!player || !Array.isArray(player.inventory)) return null;
  const wanted = String(id || "");
  if (!wanted) return null;
  return player.inventory.find(item => item && String(item.id) === wanted) || null;
}

function removeInventoryItem(player, id) {
  const inventory = ensureInventory(player);
  const index = inventory.findIndex(item => item && String(item.id) === String(id));
  if (index < 0) return null;
  return inventory.splice(index, 1)[0];
}

function addTradedItem(player, item) {
  if (!player || !item) return;
  const inventory = ensureInventory(player);
  inventory.push({
    ...item,
    source: "trade",
    obtainedAt: Number(item.obtainedAt) || Date.now()
  });
  trimInventory(player);
  registerCollection(player, item.rarity, Date.now());
  checkArchivistBadge(player);
}

function collectionSummary(player) {
  const counts = {};
  let unique = 0;
  let total = 0;
  const collection = (player && player.collection) || {};
  for (const rarity of RARITIES) {
    const entry = collection[rarity.name];
    const count = entry ? Math.max(0, Math.floor(Number(entry.count) || 0)) : 0;
    if (count > 0) unique += 1;
    total += count;
    counts[rarity.name] = count;
  }
  return {
    unique,
    total,
    max: RARITIES.length,
    percent: Math.round((unique / RARITIES.length) * 100),
    counts
  };
}

function collectionLeaderboard(limit = 5) {
  return Object.values(db.players)
    .filter(player => player && player.username && player.collection)
    .map(player => {
      const summary = collectionSummary(player);
      return {
        username: player.username,
        unique: summary.unique,
        total: summary.total,
        percent: summary.percent
      };
    })
    .filter(entry => entry.unique > 0)
    .sort((a, b) =>
      b.unique - a.unique ||
      b.total - a.total ||
      a.username.localeCompare(b.username)
    )
    .slice(0, limit);
}

/* ------------------------------- Trading -------------------------------- */
const activeTrades = new Map(); // trade id -> trade
const tradeByUser = new Map(); // username -> trade id

function tradeOfUser(username) {
  const id = tradeByUser.get(username);
  if (!id) return null;
  const trade = activeTrades.get(id);
  if (!trade) { tradeByUser.delete(username); return null; }
  return trade;
}

function publicTrade(trade) {
  const pick = (username, ids) => [...ids]
    .map(id => inventoryItemById(db.players[username], id))
    .filter(Boolean)
    .map(publicItem);
  return {
    id: trade.id,
    status: trade.status,
    from: trade.from,
    to: trade.to,
    fromItems: pick(trade.from, trade.fromItems),
    toItems: pick(trade.to, trade.toItems),
    fromReady: Boolean(trade.fromReady),
    toReady: Boolean(trade.toReady),
    expiresAt: trade.expiresAt
  };
}

function tradeSummaryFor(username) {
  const trade = tradeOfUser(username);
  if (!trade) return { incoming: null, outgoing: null, active: null };
  if (trade.status === "pending") {
    if (trade.to === username) {
      return {
        incoming: { id: trade.id, from: trade.from, expiresAt: trade.expiresAt },
        outgoing: null,
        active: null
      };
    }
    return {
      incoming: null,
      outgoing: { id: trade.id, to: trade.to, expiresAt: trade.expiresAt },
      active: null
    };
  }
  return { incoming: null, outgoing: null, active: publicTrade(trade) };
}

function marketStateFor(player) {
  ensureInventory(player);
  const rarityOrder = new Map(RARITIES.map((rarity, index) => [rarity.name, index]));
  const items = [...player.inventory]
    .sort((a, b) =>
      (rarityOrder.get(a.rarity) ?? 99) - (rarityOrder.get(b.rarity) ?? 99) ||
      (Number(b.obtainedAt) || 0) - (Number(a.obtainedAt) || 0)
    )
    .map(publicItem)
    .filter(Boolean);
  return {
    username: player.username,
    coins: Math.max(0, Math.floor(Number(player.coins) || 0)),
    auctionCount: Array.isArray(db.auctions)
      ? db.auctions.filter(listing => listing && listing.seller === player.username).length
      : 0,
    items,
    totalItems: player.inventory.length,
    inventoryCap: INVENTORY_CAP,
    collection: collectionSummary(player),
    topCollectors: collectionLeaderboard(5),
    ...tradeSummaryFor(player.username)
  };
}

function sendMarketUpdate(username) {
  const player = db.players[username];
  if (!player) return;
  const socketId = online.get(username);
  const socket = socketId && io.sockets.sockets.get(socketId);
  if (socket && socket.connected) socket.emit("market:update", marketStateFor(player));
}

function closeTrade(trade, reason) {
  if (!trade || activeTrades.get(trade.id) !== trade) return;
  clearTimeout(trade.timer);
  activeTrades.delete(trade.id);
  if (tradeByUser.get(trade.from) === trade.id) tradeByUser.delete(trade.from);
  if (tradeByUser.get(trade.to) === trade.id) tradeByUser.delete(trade.to);
  for (const name of [trade.from, trade.to]) {
    const socketId = online.get(name);
    const socket = socketId && io.sockets.sockets.get(socketId);
    if (socket && socket.connected) {
      socket.emit("trade:closed", { id: trade.id, reason: String(reason || "CLOSED") });
      sendMarketUpdate(name);
    }
  }
}

function createTrade(from, to) {
  const now = Date.now();
  const trade = {
    id: crypto.randomBytes(6).toString("hex"),
    status: "pending",
    from,
    to,
    fromItems: new Set(),
    toItems: new Set(),
    fromReady: false,
    toReady: false,
    createdAt: now,
    expiresAt: now + TRADE_REQUEST_MS,
    timer: null
  };
  trade.timer = setTimeout(() => closeTrade(trade, "EXPIRED"), TRADE_REQUEST_MS);
  activeTrades.set(trade.id, trade);
  tradeByUser.set(from, trade.id);
  tradeByUser.set(to, trade.id);
  return trade;
}

function acceptTrade(trade) {
  if (!trade || trade.status !== "pending") return;
  clearTimeout(trade.timer);
  trade.status = "active";
  trade.expiresAt = Date.now() + TRADE_ACTIVE_MS;
  trade.timer = setTimeout(() => closeTrade(trade, "EXPIRED"), TRADE_ACTIVE_MS);
  sendMarketUpdate(trade.from);
  sendMarketUpdate(trade.to);
  for (const name of [trade.from, trade.to]) {
    const socketId = online.get(name);
    const socket = socketId && io.sockets.sockets.get(socketId);
    if (socket && socket.connected) {
      socket.emit("trade:opened", { id: trade.id, with: name === trade.from ? trade.to : trade.from });
    }
  }
}

function resetTradeReady(trade) {
  trade.fromReady = false;
  trade.toReady = false;
}

function closeTradesFor(username, reason) {
  const trade = tradeOfUser(username);
  if (trade) closeTrade(trade, reason || "LEFT");
}

function executeTrade(trade) {
  if (!trade || trade.status !== "active") return;
  const a = db.players[trade.from];
  const b = db.players[trade.to];
  if (!a || !b) { closeTrade(trade, "PLAYER_LEFT"); return; }

  const fromIds = [...trade.fromItems];
  const toIds = [...trade.toItems];
  for (const id of fromIds) {
    if (!inventoryItemById(a, id)) { closeTrade(trade, "ITEM_MISSING"); return; }
  }
  for (const id of toIds) {
    if (!inventoryItemById(b, id)) { closeTrade(trade, "ITEM_MISSING"); return; }
  }

  const aItems = fromIds.map(id => removeInventoryItem(a, id)).filter(Boolean);
  const bItems = toIds.map(id => removeInventoryItem(b, id)).filter(Boolean);
  for (const item of bItems) addTradedItem(a, item);
  for (const item of aItems) addTradedItem(b, item);

  saveDB();
  clearTimeout(trade.timer);
  activeTrades.delete(trade.id);
  if (tradeByUser.get(trade.from) === trade.id) tradeByUser.delete(trade.from);
  if (tradeByUser.get(trade.to) === trade.id) tradeByUser.delete(trade.to);

  for (const [self, other, received] of [
    [trade.from, trade.to, bItems],
    [trade.to, trade.from, aItems]
  ]) {
    const socketId = online.get(self);
    const socket = socketId && io.sockets.sockets.get(socketId);
    if (socket && socket.connected) {
      socket.emit("trade:complete", {
        id: trade.id,
        with: other,
        received: received.map(publicItem).filter(Boolean)
      });
      const player = db.players[self];
      if (player) socket.emit("player_stats", playerStatsFor(player));
      sendMarketUpdate(self);
    }
  }
  console.log(`[market] ${trade.from} traded ${aItems.length} item(s) with ${trade.to} for ${bItems.length} item(s)`);
}

function removeTradeItem(trade, username, itemId) {
  const set = trade.from === username ? trade.fromItems : trade.toItems;
  if (!set.delete(String(itemId || ""))) return false;
  resetTradeReady(trade);
  return true;
}

function addTradeItem(trade, username, itemId) {
  const player = db.players[username];
  if (!player) return { ok: false, error: "Player not found." };
  if (!inventoryItemById(player, itemId)) return { ok: false, error: "You do not own that item." };
  const own = trade.from === username ? trade.fromItems : trade.toItems;
  const other = trade.from === username ? trade.toItems : trade.fromItems;
  const id = String(itemId);
  if (own.has(id) || other.has(id)) return { ok: false, error: "That item is already in this trade." };
  if (own.size >= TRADE_MAX_ITEMS) {
    return { ok: false, error: `You can offer at most ${TRADE_MAX_ITEMS} items per trade.` };
  }
  own.add(id);
  resetTradeReady(trade);
  return { ok: true };
}

/* ------------------------------ Auction house ----------------------------- */
// Listings escrow the item and every bid escrows coins, so a crashed buyer or
// seller can never leave an auction in a half-completed state. Expired sales
// settle automatically on a timer (and again on server start).
function auctionMinimumBid(listing) {
  if (!listing) return 1;
  const current = listing.highestBid ? Number(listing.highestBid.amount) || 0 : 0;
  if (current > 0) {
    return current + Math.max(1, Math.ceil(current * AUCTION_MIN_BID_STEP));
  }
  return Math.max(1, Math.floor(Number(listing.startPrice) || 1));
}

function publicAuction(listing) {
  if (!listing || typeof listing !== "object") return null;
  const item = publicItem(listing.item);
  if (!item) return null;
  const current = listing.highestBid ? Math.max(0, Math.floor(Number(listing.highestBid.amount) || 0)) : 0;
  return {
    id: String(listing.id || ""),
    seller: String(listing.seller || ""),
    item,
    startPrice: Math.max(1, Math.floor(Number(listing.startPrice) || 1)),
    buyoutPrice: Math.max(0, Math.floor(Number(listing.buyoutPrice) || 0)),
    currentBid: current,
    minBid: auctionMinimumBid(listing),
    bidCount: Array.isArray(listing.bids) ? listing.bids.length : 0,
    highestBidder: listing.highestBid && listing.highestBid.bidder ? String(listing.highestBid.bidder) : null,
    createdAt: Number(listing.createdAt) || 0,
    endsAt: Number(listing.endsAt) || 0,
    timeLeftMs: Math.max(0, (Number(listing.endsAt) || 0) - Date.now())
  };
}

function listAuctions() {
  const now = Date.now();
  return db.auctions
    .filter(listing => listing && listing.seller && listing.item && Number(listing.endsAt) > now)
    .sort((a, b) => (Number(a.endsAt) || 0) - (Number(b.endsAt) || 0))
    .map(publicAuction)
    .filter(Boolean);
}

function notifyAuctionPlayer(username, event, payload) {
  const socketId = online.get(username);
  const socket = socketId && io.sockets.sockets.get(socketId);
  if (socket && socket.connected) socket.emit(event, payload);
}

function broadcastAuctions() {
  io.emit("auction:update", { auctions: listAuctions() });
}

function removeAuctionListing(listing) {
  const index = db.auctions.indexOf(listing);
  if (index < 0) return false;
  db.auctions.splice(index, 1);
  return true;
}

function withdrawAuctionItem(player, item, source) {
  if (!player || !item || !RARITY_BY_NAME.has(item.rarity)) return;
  const inventory = ensureInventory(player);
  inventory.push({
    ...item,
    source: String(source || "auction").slice(0, 16),
    obtainedAt: Date.now()
  });
  trimInventory(player);
  registerCollection(player, item.rarity, Date.now());
  checkArchivistBadge(player);
}

function settleAuction(listing) {
  if (!listing || !removeAuctionListing(listing)) return false;
  const seller = db.players[listing.seller];
  const bid = listing.highestBid;
  const gross = bid ? Math.max(0, Math.floor(Number(bid.amount) || 0)) : 0;
  let soldTo = null;

  if (bid && bid.bidder && gross > 0) {
    const buyer = db.players[bid.bidder];
    if (buyer) {
      withdrawAuctionItem(buyer, listing.item, "auction");
      const tax = Math.floor(gross * AUCTION_TAX_RATE);
      const net = gross - tax;
      if (seller) creditCoins(seller, net);
      db.stats.auctionTaxCollected = Math.max(0, Math.floor(Number(db.stats.auctionTaxCollected) || 0)) + tax;
      soldTo = buyer.username;
      notifyAuctionPlayer(buyer.username, "auction:won", {
        seller: listing.seller,
        item: publicItem(listing.item),
        price: gross
      });
      notifyAuctionPlayer(listing.seller, "auction:sold", {
        buyer: buyer.username,
        item: publicItem(listing.item),
        price: gross,
        net,
        tax
      });
      io.emit("chat_message", {
        username: "VOID",
        message: `AUCTION: ${buyer.username} won ${listing.item.rarity} from ${listing.seller} for ${gross} coins.`,
        timestamp: Date.now()
      });
    }
  }

  if (!soldTo) {
    if (seller) {
      withdrawAuctionItem(seller, listing.item, "auction");
      notifyAuctionPlayer(listing.seller, "auction:returned", { item: publicItem(listing.item) });
    }
  }

  saveDB();
  broadcastAuctions();
  return true;
}

function settleAuctions() {
  const now = Date.now();
  const expired = db.auctions.filter(listing => listing && Number(listing.endsAt) <= now);
  if (!expired.length) return 0;
  let settled = 0;
  for (const listing of expired) {
    if (settleAuction(listing)) settled += 1;
  }
  return settled;
}

function createAuction(player, itemId, startPrice, buyoutPrice, durationMs) {
  if (!player) return { ok: false, error: "Log in to sell items." };
  ensureInventory(player);
  const listings = db.auctions.filter(listing => listing && listing.seller === player.username);
  if (listings.length >= AUCTION_MAX_LISTINGS) {
    return { ok: false, error: `You can have at most ${AUCTION_MAX_LISTINGS} active listings.` };
  }
  const item = inventoryItemById(player, itemId);
  if (!item) return { ok: false, error: "You do not own that item." };

  const start = Math.floor(Number(startPrice) || 0);
  if (!Number.isSafeInteger(start) || start < 1 || start > AUCTION_MAX_PRICE) {
    return { ok: false, error: `Start price must be a whole number from 1 to ${AUCTION_MAX_PRICE.toLocaleString()}.` };
  }
  const buyoutRaw = Math.floor(Number(buyoutPrice) || 0);
  if (!Number.isSafeInteger(buyoutRaw) || buyoutRaw < 0 || buyoutRaw > AUCTION_MAX_PRICE) {
    return { ok: false, error: "Buyout must be empty or a valid whole number." };
  }
  const buyout = buyoutRaw > 0 ? buyoutRaw : 0;
  if (buyout && buyout < start) {
    return { ok: false, error: "Buyout must be at least the start price." };
  }
  const duration = Math.max(
    AUCTION_MIN_DURATION_MS,
    Math.min(AUCTION_MAX_DURATION_MS, Math.floor(Number(durationMs) || AUCTION_DEFAULT_DURATION_MS))
  );

  const now = Date.now();
  const listing = {
    id: crypto.randomBytes(8).toString("hex"),
    seller: player.username,
    item: { ...item },
    startPrice: start,
    buyoutPrice: buyout,
    createdAt: now,
    endsAt: now + duration,
    highestBid: null,
    bids: []
  };
  removeInventoryItem(player, item.id);
  db.auctions.push(listing);
  saveDB();
  broadcastAuctions();
  return { ok: true, listing: publicAuction(listing) };
}

function placeAuctionBid(player, listingId, amount) {
  if (!player) return { ok: false, error: "Log in to bid." };
  const listing = db.auctions.find(entry => entry && String(entry.id) === String(listingId));
  if (!listing) return { ok: false, error: "That auction is no longer available." };
  if (Number(listing.endsAt) <= Date.now()) {
    settleAuction(listing);
    return { ok: false, error: "That auction just ended." };
  }
  if (listing.seller === player.username) return { ok: false, error: "You cannot bid on your own listing." };

  const value = Math.floor(Number(amount) || 0);
  const buyout = Math.max(0, Math.floor(Number(listing.buyoutPrice) || 0));
  if (buyout && value >= buyout) return buyoutAuction(player, listingId);

  const minimum = auctionMinimumBid(listing);
  if (!Number.isSafeInteger(value) || value < minimum || value > AUCTION_MAX_PRICE) {
    return { ok: false, error: `Bid must be a whole number of at least ${minimum.toLocaleString()} coins.` };
  }
  if (Math.floor(Number(player.coins) || 0) < value) {
    return { ok: false, error: "You do not have enough coins for that bid." };
  }

  const previous = listing.highestBid;
  if (previous && previous.bidder) {
    const other = db.players[previous.bidder];
    if (other) creditCoins(other, previous.amount);
  }
  spendCoins(player, value);
  listing.highestBid = { bidder: player.username, amount: value, at: Date.now() };
  if (!Array.isArray(listing.bids)) listing.bids = [];
  listing.bids.push({ bidder: player.username, amount: value, at: Date.now() });
  while (listing.bids.length > AUCTION_BID_HISTORY_MAX) listing.bids.shift();

  saveDB();
  emitPlayerStats(player);
  notifyAuctionPlayer(listing.seller, "auction:bid", {
    bidder: player.username,
    amount: value,
    item: publicItem(listing.item)
  });
  broadcastAuctions();
  return { ok: true, auction: publicAuction(listing) };
}

function buyoutAuction(player, listingId) {
  if (!player) return { ok: false, error: "Log in to buy." };
  const listing = db.auctions.find(entry => entry && String(entry.id) === String(listingId));
  if (!listing) return { ok: false, error: "That auction is no longer available." };
  if (listing.seller === player.username) return { ok: false, error: "You cannot buy your own listing." };
  if (Number(listing.endsAt) <= Date.now()) {
    settleAuction(listing);
    return { ok: false, error: "That auction just ended." };
  }
  const price = Math.max(0, Math.floor(Number(listing.buyoutPrice) || 0));
  if (!price) return { ok: false, error: "This listing has no buyout price." };
  if (Math.floor(Number(player.coins) || 0) < price) {
    return { ok: false, error: "You do not have enough coins to buy that item." };
  }

  if (listing.highestBid && listing.highestBid.bidder) {
    const other = db.players[listing.highestBid.bidder];
    if (other) creditCoins(other, listing.highestBid.amount);
  }
  spendCoins(player, price);

  const seller = db.players[listing.seller];
  const tax = Math.floor(price * AUCTION_TAX_RATE);
  const net = price - tax;
  if (seller) creditCoins(seller, net);
  db.stats.auctionTaxCollected = Math.max(0, Math.floor(Number(db.stats.auctionTaxCollected) || 0)) + tax;

  removeAuctionListing(listing);
  withdrawAuctionItem(player, listing.item, "auction");
  saveDB();
  emitPlayerStats(player);
  notifyAuctionPlayer(listing.seller, "auction:sold", {
    buyer: player.username,
    item: publicItem(listing.item),
    price,
    net,
    tax
  });
  notifyAuctionPlayer(player.username, "auction:bought", {
    seller: listing.seller,
    item: publicItem(listing.item),
    price
  });
  broadcastAuctions();
  io.emit("chat_message", {
    username: "VOID",
    message: `AUCTION: ${player.username} bought ${listing.item.rarity} from ${listing.seller} for ${price} coins.`,
    timestamp: Date.now()
  });
  return { ok: true, price, tax };
}

function cancelAuction(player, listingId) {
  if (!player) return { ok: false, error: "Log in to manage listings." };
  const listing = db.auctions.find(entry => entry && String(entry.id) === String(listingId));
  if (!listing) return { ok: false, error: "That auction is no longer available." };
  if (listing.seller !== player.username) return { ok: false, error: "That is not your listing." };
  if (listing.highestBid) return { ok: false, error: "You cannot cancel a listing that already has a bid." };

  removeAuctionListing(listing);
  withdrawAuctionItem(player, listing.item, "auction");
  saveDB();
  emitPlayerStats(player);
  broadcastAuctions();
  return { ok: true };
}

function leaderboard() {
  return Object.values(db.players)
    .filter(player => player && player.bestRoll && Number(player.bestChance) > 0)
    .sort((a, b) => {
      const byChance = Number(b.bestChance) - Number(a.bestChance);
      if (byChance !== 0) return byChance;
      return (Number(b.totalRolls) || 0) - (Number(a.totalRolls) || 0);
    })
    .slice(0, 10)
    .map((player, index) => {
      const rarity = RARITY_BY_NAME.get(player.bestRoll);
      return {
        rank: index + 1,
        username: player.username,
        bestRoll: player.bestRoll,
        bestChance: Number(player.bestChance),
        color: rarity ? rarity.color : "#e6e6e6",
        totalRolls: Number(player.totalRolls) || 0,
      };
    });
}

function gameConfig() {
  return {
    version: APP_VERSION,
    cooldownMs: currentCooldownMs(),
    fastCooldown,
    normalCooldownMs: NORMAL_COOLDOWN_MS,
    fastCooldownMs: FAST_COOLDOWN_MS,
    rarities: RARITIES.map(rarity => ({
      name: rarity.name,
      chance: rarity.chance,
      color: rarity.color
    }))
  };
}

function isAdminSocket(socket, username) {
  return Boolean(username) && online.get(username) === socket.id && isAdminName(username);
}

function sendAck(ack, payload) {
  if (typeof ack === "function") ack(payload);
}

/* -------------------------------------------------------------------------- */
/* Chat filtering                                                             */
/* -------------------------------------------------------------------------- */
// Normalize common evasion patterns (case, accents, punctuation, spaces, leetspeak).
function normalizeChatText(value) {
  return String(value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[0@]/g, "o")
    .replace(/[1!|]/g, "i")
    .replace(/[3]/g, "e")
    .replace(/[4@]/g, "a")
    .replace(/[5$]/g, "s")
    .replace(/[7+]/g, "t")
    .replace(/[^a-z0-9]/g, "")
    .replace(/(.)\1{2,}/g, "$1$1");
}

// Keep the blocked terms private; compare normalized whole words/tokens and
// common disguised spellings. This is a baseline filter, not a substitute for moderation.
const BLOCKED_CHAT_TERMS = new Set([
  "nigger", "niggers", "nigga", "niggas", "nogger",
  "faggot", "fag", "faggots", "kike", "chink", "spic", "wetback",
  "tranny", "retard", "retarded"
]);
function containsBlockedSlur(message) {
  const words = String(message).split(/\s+/).map(normalizeChatText).filter(Boolean);
  const compact = normalizeChatText(message);
  return words.some(word => BLOCKED_CHAT_TERMS.has(word)) ||
    [...BLOCKED_CHAT_TERMS].some(term => compact.includes(term));
}

function safeUsername(value) {
  return typeof value === "string" &&
    /^[A-Za-z0-9_]{3,16}$/.test(value.trim())
    ? value.trim()
    : null;
}

/* -------------------------------------------------------------------------- */
/* Friends and direct messages                                                 */
/* -------------------------------------------------------------------------- */
function friendKey(a, b) {
  return [a, b].sort().join("::");
}
function hasFriend(a, b) {
  return Boolean(db.friendships[a] && db.friendships[a][b]);
}
function summaryForUsername(username) {
  const player = db.players[username];
  if (!player) return null;
  return {
    username,
    profile: {
      bannerUrl: String((player.profile && player.profile.bannerUrl) || ""),
      pfpUrl: String((player.profile && player.profile.pfpUrl) || "")
    },
    badges: Array.isArray(player.badges) ? [...player.badges] : [],
    title: player.title || null,
    online: online.has(username)
  };
}
function friendSummary(username, viewer) {
  const base = summaryForUsername(username);
  if (!base || !viewer) return base;
  return {
    ...base,
    friend: hasFriend(viewer, username),
    requestIn: Boolean(db.friendRequests[username] && db.friendRequests[username][viewer]),
    requestOut: Boolean(db.friendRequests[viewer] && db.friendRequests[viewer][username])
  };
}
function friendsOf(username) {
  return Object.keys(db.friendships[username] || {})
    .filter(name => name !== username && db.players[name])
    .sort((a, b) => a.localeCompare(b));
}
function incomingRequests(username) {
  return Object.keys(db.friendRequests)
    .filter(from => from !== username && db.players[from] && db.friendRequests[from] && db.friendRequests[from][username])
    .sort((a, b) => a.localeCompare(b));
}
function outgoingRequests(username) {
  return Object.keys(db.friendRequests[username] || {})
    .filter(to => to !== username && db.players[to])
    .sort((a, b) => a.localeCompare(b));
}
function friendsStateFor(username) {
  return {
    friends: friendsOf(username).map(name => friendSummary(name, username)),
    requestsIn: incomingRequests(username).map(name => friendSummary(name, username)),
    requestsOut: outgoingRequests(username).map(name => friendSummary(name, username)),
    players: Object.keys(db.players)
      .filter(name => name !== username)
      .sort((a, b) => a.localeCompare(b))
      .map(name => friendSummary(name, username))
  };
}
function emitFriendsUpdate(username) {
  const socketId = online.get(username);
  const socket = socketId && io.sockets.sockets.get(socketId);
  if (socket && socket.connected) socket.emit("friends:update", friendsStateFor(username));
}
function emitPendingFriendRequests(socket, username) {
  for (const name of incomingRequests(username)) {
    const summary = friendSummary(name, username);
    socket.emit("friend_request", { username: name, profile: summary.profile });
  }
}
function cleanDirectMessage(raw) {
  const text = String(raw == null ? "" : raw)
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .trim()
    .slice(0, DM_MAX_LENGTH);
  return text || null;
}
function directMessagesBetween(a, b) {
  return db.directMessages[friendKey(a, b)] || [];
}
function emitFriendsPresence(username, isOnline) {
  io.emit("friends:presence", { username, online: isOnline });
}
function notifyUser(username, message) {
  const socketId = online.get(username);
  const socket = socketId && io.sockets.sockets.get(socketId);
  if (socket && socket.connected) socket.emit("friend_notice", String(message));
}
function acceptFriendRequest(a, b) {
  if (db.friendRequests[a]) delete db.friendRequests[a][b];
  if (db.friendRequests[b]) delete db.friendRequests[b][a];
  if (!db.friendships[a] || typeof db.friendships[a] !== "object") db.friendships[a] = {};
  if (!db.friendships[b] || typeof db.friendships[b] !== "object") db.friendships[b] = {};
  db.friendships[a][b] = Date.now();
  db.friendships[b][a] = Date.now();
  saveDB();
  emitFriendsUpdate(a);
  emitFriendsUpdate(b);
  notifyUser(b, `${a} is now your friend. You can send messages!`);
  notifyUser(a, `You and ${b} are now friends.`);
}

/* -------------------------------------------------------------------------- */
/* Registration IP and profile helpers                                        */
/* -------------------------------------------------------------------------- */
function socketIp(socket) {
  return String(socket.handshake.address || socket.conn.remoteAddress || "");
}

function normalizeIp(value) {
  let ip = String(value || "").trim();
  // Socket.IO may report IPv4-mapped IPv6 addresses for ordinary IPv4 clients.
  const mapped = ip.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (mapped) return mapped[1];
  if (ip === "::1") return "127.0.0.1";
  return ip;
}

function ipBypassEnabled(ipKey) {
  if (!ipKey) return false;
  return db.settings.ipRegistrationBypass[ipKey] === true;
}

function accountOwnerForIp(ipKey, exceptUsername) {
  if (!ipKey) return null;
  for (const player of Object.values(db.players)) {
    if (!player || player.registrationIp !== ipKey) continue;
    if (exceptUsername && player.username === exceptUsername) continue;
    return player.username;
  }
  return null;
}

function sanitizeProfileImage(value) {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  if (!text) return "";
  if (text.length > 14 * 1024 * 1024) return null;
  if (/^https:\/\//i.test(text) || /^http:\/\//i.test(text)) {
    return text.length <= 1000 ? text : null;
  }
  // Small uploaded images are stored as data URLs in the player's own profile.
  if (/^data:image\/(png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(text)) return text;
  return null;
}

function broadcastPlayerProfile(username) {
  const player = db.players[username];
  if (!player) return;
  const data = publicPlayer(player);
  io.emit("player_profile_updated", data);
  // Friends, requesters and pending targets see the new pfp/banner immediately.
  const related = new Set([
    ...friendsOf(username),
    ...incomingRequests(username),
    ...outgoingRequests(username)
  ]);
  for (const name of related) emitFriendsUpdate(name);
}

/* -------------------------------------------------------------------------- */
/* Multiplayer mini game lobby                                                */
/* -------------------------------------------------------------------------- */
// Clicking a mini game puts the player in a lobby. Parkour starts as soon as
// one player is ready; Meteor Rush waits for three players, then starts a
// shared 16-second countdown while more players may still join.
const miniGame = {
  lobby: new Map(), // username -> game id
  lobbyId: { parkour: 0, meteor_rush: 0 },
  countdown: null, // { game, endsAt, timer }
  active: null // { game, participants, scores, shards, endsAt, timers, ... }
};

function isAuthedSocket(socket, username) {
  return Boolean(username) && online.get(username) === socket.id;
}

function miniGamePlayers(game) {
  const names = [];
  for (const [name, activeGame] of miniGame.lobby) {
    if (activeGame === game && online.has(name)) names.push(name);
  }
  return names;
}

function miniGameSocket(name) {
  const id = online.get(name);
  return id ? io.sockets.sockets.get(id) : null;
}

function emitMiniGameLobby(game) {
  const players = miniGamePlayers(game);
  const data = {
    game,
    players,
    count: players.length,
    max: MINIGAME_MAX_PLAYERS,
    required: requiredPlayersFor(game),
    lobbyId: miniGame.lobbyId[game],
    countdown: miniGame.countdown && miniGame.countdown.game === game
      ? { endsAt: miniGame.countdown.endsAt, ms: MINIGAME_COUNTDOWN_MS }
      : null
  };
  for (const name of players) {
    const target = miniGameSocket(name);
    if (target) target.emit("minigame:lobby", data);
  }

  // Everyone in the main void or parkour sees the invitation with the live
  // player count. Players already in a lobby/game or the Tuso battle do not.
  const canInvite = !miniGame.active && !(miniGame.countdown && miniGame.countdown.game === game);
  if (!canInvite || players.length === 0 || players.length >= MINIGAME_MAX_PLAYERS) {
    io.emit("minigame:invite_cancel", { game, reason: players.length === 0 ? "EMPTY" : "CLOSED" });
    return;
  }
  for (const [name] of online) {
    if (players.includes(name)) continue;
    if (miniGame.lobby.has(name)) continue;
    if (battleActive || battleReadyPhase) continue;
    const target = miniGameSocket(name);
    if (target) target.emit("minigame:invite_update", data);
  }
}

function cancelMiniGameCountdown(reason) {
  if (!miniGame.countdown) return;
  const game = miniGame.countdown.game;
  clearTimeout(miniGame.countdown.timer);
  miniGame.countdown = null;
  for (const name of miniGamePlayers(game)) {
    const target = miniGameSocket(name);
    if (target) target.emit("minigame:countdown_cancel", { game, reason });
  }
  emitMiniGameLobby(game);
}

function scheduleMiniGameStart(game) {
  if (miniGame.countdown || miniGame.active) return;
  const players = miniGamePlayers(game);
  const required = requiredPlayersFor(game);
  if (players.length < required) return;

  // Parkour is solo-friendly: one player is enough, so it starts immediately
  // instead of showing a countdown or a "need 3 players" lobby.
  if (game === "parkour") {
    startMiniGame(game);
    return;
  }

  const endsAt = Date.now() + MINIGAME_COUNTDOWN_MS;
  const timer = setTimeout(() => {
    if (miniGame.countdown && miniGame.countdown.game === game) miniGame.countdown = null;
    if (miniGamePlayers(game).length < required) {
      emitMiniGameLobby(game);
      return;
    }
    startMiniGame(game);
  }, MINIGAME_COUNTDOWN_MS);

  miniGame.countdown = { game, endsAt, timer };
  for (const name of players) {
    const target = miniGameSocket(name);
    if (target) target.emit("minigame:countdown", {
      game,
      endsAt,
      ms: MINIGAME_COUNTDOWN_MS,
      players
    });
  }
  emitMiniGameLobby(game);
  io.emit("minigame:invite_cancel", { game, reason: "STARTED" });
  console.log(`[minigame] ${game} lobby ready — 16 second countdown started`);
}

function clearMiniGameTimers(game) {
  if (!game) return;
  for (const timer of game.timers) clearTimeout(timer);
  game.timers.clear();
  if (game.interval) clearInterval(game.interval);
  game.interval = null;
  if (game.stateInterval) clearInterval(game.stateInterval);
  game.stateInterval = null;
  if (game.shards) {
    for (const shard of game.shards.values()) clearTimeout(shard.expireTimer);
    game.shards.clear();
  }
}

function endMiniGame(winner, reason) {
  const game = miniGame.active;
  if (!game) return;
  clearMiniGameTimers(game);
  miniGame.active = null;

  const scores = {};
  for (const [name, score] of game.scores) scores[name] = score;
  const payload = {
    game: game.game,
    winner: winner || null,
    reason: reason || "TIME",
    scores,
    participants: [...game.participants]
  };

  for (const name of game.participants) {
    const target = miniGameSocket(name);
    if (target) target.emit("minigame:end", payload);
    if (miniGame.lobby.get(name) === game.game) miniGame.lobby.delete(name);
  }

  // Coin prizes for shared mini games. Blackout doubles these automatically.
  if (game.game === "meteor_rush") {
    for (const name of game.participants) {
      const participant = db.players[name];
      if (!participant) continue;
      awardCoins(participant, name === winner ? 250 : 50, name === winner ? "meteor rush win" : "meteor rush");
    }
    saveDB();
  }

  emitMiniGameLobby(game.game);
  io.emit("minigame:invite_cancel", { game: game.game, reason: "ENDED" });

  if (winner && game.game === "meteor_rush") {
    const player = db.players[winner];
    if (player) {
      player.minigameWins = Math.max(0, Math.floor(Number(player.minigameWins) || 0)) + 1;
      player.title = "METEOR RUSH CHAMPION";
      let earnedBadge = false;
      if (player.minigameWins >= COLLECTOR_WIN_TARGET) {
        earnedBadge = !player.badges.includes("collector");
        if (earnedBadge) player.badges.push("collector");
        player.title = "COLLECTOR";
      }
      saveDB();
      const target = miniGameSocket(winner);
      if (target) target.emit("player_stats", playerStatsFor(player));
      broadcastPlayerProfile(winner);
      io.emit("chat_message", {
        username: "VOID",
        message: earnedBadge
          ? `${winner} won METEOR RUSH 3 times and earned the COLLECTOR badge!`
          : `${winner} won METEOR RUSH (${player.minigameWins}/${COLLECTOR_WIN_TARGET} wins toward COLLECTOR).`,
        timestamp: Date.now()
      });
    }
  }
  console.log(`[minigame] ${game.game} ended — winner: ${winner || "none"} (${reason})`);
}

function startMiniGame(gameId) {
  if (miniGame.active) return false;
  const names = miniGamePlayers(gameId);
  if (names.length < requiredPlayersFor(gameId)) return false;

  if (gameId === "parkour") {
    miniGame.active = {
      game: "parkour",
      participants: new Set(names),
      scores: new Map(names.map(name => [name, 0])),
      shards: new Map(),
      endsAt: 0,
      timers: new Set(),
      interval: null,
      stateInterval: null
    };
    for (const name of names) {
      const target = miniGameSocket(name);
      if (target) target.emit("minigame:begin", {
        game: "parkour",
        participants: names,
        startedAt: Date.now()
      });
    }
    io.emit("minigame:invite_cancel", { game: gameId, reason: "STARTED" });
    io.emit("chat_message", {
      username: "VOID",
      message: `PARKOUR started with ${names.length} players: ${names.join(", ")}.`,
      timestamp: Date.now()
    });
    console.log(`[minigame] parkour started with ${names.length} players`);
    return true;
  }

  if (gameId === "meteor_rush") {
    const now = Date.now();
    const game = {
      game: "meteor_rush",
      participants: new Set(names),
      scores: new Map(names.map(name => [name, 0])),
      shards: new Map(),
      startedAt: now,
      shardSeq: 0,
      endsAt: now + METEOR_RUSH_DURATION_MS,
      timers: new Set(),
      interval: null,
      stateInterval: null
    };
    miniGame.active = game;

    // Everyone spawns on the void pad. This is cosmetic movement state only;
    // rolls, cooldowns, rarities and leaderboard data are untouched.
    for (const name of names) {
      const player = db.players[name];
      if (!player) continue;
      player.x = MINIGAME_PAD.x;
      player.y = MINIGAME_PAD.y;
      player.z = MINIGAME_PAD.z;
      const target = miniGameSocket(name);
      if (target) {
        target.emit("minigame:teleport", { x: player.x, y: player.y, z: player.z });
        target.emit("minigame:begin", {
          game: "meteor_rush",
          participants: names,
          startedAt: now,
          endsAt: game.endsAt,
          durationMs: METEOR_RUSH_DURATION_MS,
          targetScore: METEOR_RUSH_TARGET_SCORE,
          origin: MINIGAME_PAD
        });
      }
    }

    game.interval = setInterval(() => {
      if (miniGame.active !== game) return;
      const shardId = `${game.startedAt}-${++game.shardSeq}`;
      const angle = Math.random() * Math.PI * 2;
      const distance = 7 + Math.random() * 17;
      const shard = {
        id: shardId,
        x: Math.round((MINIGAME_PAD.x + Math.cos(angle) * distance) * 10) / 10,
        z: Math.round((MINIGAME_PAD.z + Math.sin(angle) * distance) * 10) / 10,
        createdAt: Date.now(),
        expiresAt: Date.now() + METEOR_RUSH_SHARD_LIFETIME_MS,
        expireTimer: null
      };
      shard.expireTimer = setTimeout(() => {
        game.timers.delete(shard.expireTimer);
        if (game.shards.get(shard.id) !== shard) return;
        game.shards.delete(shard.id);
        for (const name of game.participants) {
          const target = miniGameSocket(name);
          if (target) target.emit("meteor_rush:shard_expired", { id: shard.id });
        }
      }, METEOR_RUSH_SHARD_LIFETIME_MS);
      game.timers.add(shard.expireTimer);
      game.shards.set(shard.id, shard);

      const shardData = {
        id: shard.id, x: shard.x, z: shard.z,
        createdAt: shard.createdAt, expiresAt: shard.expiresAt,
        fallMs: METEOR_RUSH_SHARD_FALL_MS
      };
      for (const name of game.participants) {
        const target = miniGameSocket(name);
        if (target) target.emit("meteor_rush:shard", shardData);
      }
    }, METEOR_RUSH_SHARD_INTERVAL_MS);

    const endTimer = setTimeout(() => endMiniGame(null, "TIME"), METEOR_RUSH_DURATION_MS);
    game.timers.add(endTimer);

    game.stateInterval = setInterval(() => {
      if (miniGame.active !== game) return;
      const scores = {};
      for (const [name, score] of game.scores) scores[name] = score;
      for (const name of game.participants) {
        const target = miniGameSocket(name);
        if (target) target.emit("minigame:state", {
          game: "meteor_rush",
          endsAt: game.endsAt,
          scores,
          participants: [...game.participants]
        });
      }
    }, 500);

    io.emit("chat_message", {
      username: "VOID",
      message: `METEOR RUSH started with ${names.length} players — first to ${METEOR_RUSH_TARGET_SCORE} shards wins!`,
      timestamp: Date.now()
    });
    console.log(`[minigame] meteor rush started with ${names.length} players`);
    return true;
  }

  return false;
}

function leaveMiniGame(username) {
  const gameId = miniGame.lobby.get(username);
  if (!gameId) return;
  miniGame.lobby.delete(username);

  // Parkour has no server session, so leaving only clears the lobby marker.
  if (gameId === "parkour") return;

  const waiting = miniGamePlayers(gameId);
  if (miniGame.countdown && miniGame.countdown.game === gameId && waiting.length < requiredPlayersFor(gameId)) {
    cancelMiniGameCountdown("NOT_ENOUGH_PLAYERS");
  }
  emitMiniGameLobby(gameId);

  const active = miniGame.active;
  if (active && active.game === gameId && active.participants.has(username)) {
    active.participants.delete(username);
    active.scores.delete(username);
    if (active.participants.size < requiredPlayersFor(gameId)) {
      endMiniGame(null, "PLAYER_LEFT");
    }
  }
}

function collectRushShard(socket, username, rawId) {
  if (!isAuthedSocket(socket, username)) return;
  const game = miniGame.active;
  if (!game || game.game !== "meteor_rush" || !game.participants.has(username)) return;
  const id = typeof rawId === "string" ? rawId : String(rawId || "");
  const shard = game.shards.get(id);
  if (!shard || Date.now() > shard.expiresAt) return;

  const player = db.players[username];
  if (!player) return;
  const distance = Math.hypot((Number(player.x) || 0) - shard.x, (Number(player.z) || 0) - shard.z);
  if (distance > METEOR_RUSH_COLLECT_RADIUS) return;

  clearTimeout(shard.expireTimer);
  game.timers.delete(shard.expireTimer);
  game.shards.delete(id);
  const score = (Number(game.scores.get(username)) || 0) + 1;
  game.scores.set(username, score);
  const scores = {};
  for (const [name, value] of game.scores) scores[name] = value;

  for (const name of game.participants) {
    const target = miniGameSocket(name);
    if (target) target.emit("meteor_rush:collected", { id, username, score, scores });
  }

  if (score >= METEOR_RUSH_TARGET_SCORE) endMiniGame(username, "TARGET_SCORE");
}

/* -------------------------------------------------------------------------- */
/* Desktop installer                                                          */
/* -------------------------------------------------------------------------- */
// The installer adds a desktop/Start-menu shortcut and opens the game in its
// own window with a bundled engine. It is stored as one template and the
// download route rewrites the embedded server address for the current host.
// The file is streamed in three parts so a ~200 MB installer never has to be
// copied into memory for each request.
function launcherUrlBlock(rawOrigin) {
  let origin = String(rawOrigin || "").trim();
  if (!/^https?:\/\//i.test(origin)) origin = `http://${origin}`;
  if (!origin.endsWith("/")) origin += "/";
  if (origin.length > LAUNCHER_URL_SLOTS) origin = "http://127.0.0.1:13520/";
  const block = Buffer.alloc(LAUNCHER_BLOCK_BYTES, 0);
  for (let i = 0; i < LAUNCHER_BLOCK_BYTES; i += 2) block[i] = 0x40; // '@' UTF-16
  Buffer.from(origin, "utf16le").copy(block, 0);
  return block;
}

function pipeLauncherRange(res, start, end) {
  return new Promise((resolve, reject) => {
    if (end < start) return resolve();
    const stream = fs.createReadStream(LAUNCHER_TEMPLATE_FILE, { start, end });
    stream.on("error", reject);
    stream.on("end", resolve);
    stream.pipe(res, { end: false });
  });
}

/* -------------------------------------------------------------------------- */
/* HTTP routes                                                                */
/* -------------------------------------------------------------------------- */
app.get("/version.json", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ name: "Tuso RNG", version: APP_VERSION });
});
// One-click desktop installer download for the current server address.
app.get("/api/launcher", async (req, res) => {
  if (!launcherTemplateSize) {
    // The web deployment does not carry the ~200 MB installer; send players
    // to the public desktop release instead of a redirect loop.
    return res.redirect(302, "https://github.com/galaxeral/TuSoRoll/releases/download/v1.8.8/Tuso-Built-in-Engine-v1.8.8.zip");
  }
  const origin = `${req.protocol}://${req.get("host")}`;
  res.set("Cache-Control", "no-store");
  res.set("Content-Type", "application/octet-stream");
  res.set("Content-Disposition", 'attachment; filename="Tuso RNG Setup.exe"');
  res.set("Content-Length", String(launcherTemplateSize));
  // Without a located URL slot the template simply keeps its default address.
  if (launcherSlotOffset < 0) {
    fs.createReadStream(LAUNCHER_TEMPLATE_FILE).on("error", () => res.destroy()).pipe(res);
    return;
  }
  try {
    await pipeLauncherRange(res, 0, launcherSlotOffset - 1);
    res.write(launcherUrlBlock(origin));
    await pipeLauncherRange(res, launcherSlotOffset + LAUNCHER_BLOCK_BYTES, launcherTemplateSize - 1);
    res.end();
  } catch (error) {
    console.warn(`[launcher] Download failed (${error.message}).`);
    res.destroy();
  }
});
// Encrypted-at-rest database snapshot, collected by the GitHub Actions backup
// workflow. The response is useless without TUSO_DB_KEY.
app.get("/api/db-backup", (_req, res) => {
  if (!dbCloud.enabled || !fs.existsSync(dbCloud.encFile)) {
    res.status(404).type("text/plain").send("No database backup available.");
    return;
  }
  res.set("Cache-Control", "no-store");
  res.set("Content-Type", "application/octet-stream");
  res.sendFile(dbCloud.encFile);
});
app.use(express.static(PUBLIC_DIR, { extensions: ["html"] }));
app.get("/api/leaderboard", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(leaderboard());
});
app.get("/api/rarities", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(gameConfig().rarities);
});
app.get("/", (_req, res) => res.sendFile(path.join(PUBLIC_DIR, "index.html")));

/* -------------------------------------------------------------------------- */
/* Socket handling                                                            */
/* -------------------------------------------------------------------------- */
io.on("connection", socket => {
  let currentUsername = null;

  socket.emit("chat_history", chatHistory);

  socket.on("chat_message", rawMessage => {
    if (!currentUsername || online.get(currentUsername) !== socket.id) return;
    if (typeof rawMessage !== "string") return;
    const message = rawMessage.trim();
    if (!message || message.length > CHAT_MAX_LENGTH) {
      socket.emit("chat_notice", "Messages must be 1–180 characters.");
      return;
    }

    const now = Date.now();
    const lastSent = socket.data.lastChatAt || 0;
    if (now - lastSent < CHAT_COOLDOWN_MS) {
      socket.emit("chat_notice", "You're sending messages too quickly.");
      return;
    }
    socket.data.lastChatAt = now;

    if (containsBlockedSlur(message)) {
      socket.emit("chat_notice", "That message was blocked because it contains a slur or disguised slur.");
      return;
    }

    // Strip control characters; render on clients using textContent, never HTML.
    const cleanMessage = message.replace(/[\u0000-\u001F\u007F]/g, "").slice(0, CHAT_MAX_LENGTH);
    if (!cleanMessage) return;
    const chatEntry = { username: currentUsername, message: cleanMessage, timestamp: now };
    chatHistory.push(chatEntry);
    if (chatHistory.length > 60) chatHistory.shift();
    io.emit("chat_message", chatEntry);
  });

  /* Friends and direct messages -------------------------------------------- */
  function requireFriendsAuth(ack) {
    if (!currentUsername || online.get(currentUsername) !== socket.id) {
      sendAck(ack, { ok: false, error: "Log in first." });
      return false;
    }
    return true;
  }
  function friendsNotice(message) {
    socket.emit("friend_notice", String(message));
  }

  socket.on("friends:get", (payload, ack) => {
    if (typeof payload === "function") { ack = payload; payload = {}; }
    if (!requireFriendsAuth(ack)) return;
    sendAck(ack, { ok: true, ...friendsStateFor(currentUsername) });
  });

  socket.on("friends:add", (payload, ack) => {
    if (!requireFriendsAuth(ack)) return;
    const target = safeUsername(payload && (payload.username || payload.target));
    if (!target || !db.players[target]) {
      friendsNotice("Choose a real player.");
      sendAck(ack, { ok: false, error: "Choose a real player." });
      return;
    }
    if (target === currentUsername) {
      friendsNotice("You cannot add yourself.");
      sendAck(ack, { ok: false, error: "You cannot add yourself." });
      return;
    }
    if (hasFriend(currentUsername, target)) {
      friendsNotice("You are already friends.");
      sendAck(ack, { ok: true, friend: true, username: target });
      return;
    }
    // Two pending requests count as a mutual accept.
    if (db.friendRequests[target] && db.friendRequests[target][currentUsername]) {
      acceptFriendRequest(currentUsername, target);
      friendsNotice(`You and ${target} are now friends.`);
      sendAck(ack, { ok: true, friend: true, username: target, accepted: true });
      return;
    }
    if (db.friendRequests[currentUsername] && db.friendRequests[currentUsername][target]) {
      friendsNotice(`Friend request to ${target} is already pending.`);
      sendAck(ack, { ok: true, pending: true, username: target });
      return;
    }
    if (outgoingRequests(currentUsername).length >= FRIEND_REQUEST_LIMIT) {
      friendsNotice("You have too many pending requests. Try again later.");
      sendAck(ack, { ok: false, error: "You have too many pending requests. Try again later." });
      return;
    }
    if (!db.friendRequests[currentUsername] || typeof db.friendRequests[currentUsername] !== "object") {
      db.friendRequests[currentUsername] = {};
    }
    db.friendRequests[currentUsername][target] = Date.now();
    saveDB();
    emitFriendsUpdate(currentUsername);
    emitFriendsUpdate(target);
    const targetId = online.get(target);
    const targetSocket = targetId && io.sockets.sockets.get(targetId);
    if (targetSocket && targetSocket.connected) {
      const summary = friendSummary(currentUsername, target);
      targetSocket.emit("friend_request", {
        username: currentUsername,
        profile: summary ? summary.profile : { bannerUrl: "", pfpUrl: "" }
      });
    }
    friendsNotice(`Friend request sent to ${target}.`);
    sendAck(ack, { ok: true, pending: true, username: target });
  });

  socket.on("friends:respond", (payload, ack) => {
    if (!requireFriendsAuth(ack)) return;
    const from = safeUsername(payload && payload.username);
    if (!from || !db.friendRequests[from] || !db.friendRequests[from][currentUsername]) {
      // The other side may have already accepted (mutual request). If we are
      // already friends, treat it as success instead of showing a dead end.
      if (from && hasFriend(currentUsername, from)) {
        emitFriendsUpdate(currentUsername);
        sendAck(ack, { ok: true, friend: true, username: from });
        return;
      }
      friendsNotice("That friend request is no longer pending.");
      sendAck(ack, { ok: false, error: "That friend request is no longer pending." });
      return;
    }
    if (payload && payload.accept === true) {
      acceptFriendRequest(currentUsername, from);
      sendAck(ack, { ok: true, friend: true, username: from, accepted: true });
      return;
    }
    delete db.friendRequests[from][currentUsername];
    saveDB();
    emitFriendsUpdate(currentUsername);
    emitFriendsUpdate(from);
    notifyUser(from, `${currentUsername} declined your friend request.`);
    friendsNotice(`You denied ${from}'s friend request.`);
    sendAck(ack, { ok: true, denied: true, username: from });
  });

  socket.on("friends:remove", (payload) => {
    if (!requireFriendsAuth()) return;
    const target = safeUsername(payload && (payload.username || payload.target));
    if (!target || !db.players[target]) return;
    let changed = false;
    if (db.friendships[currentUsername] && db.friendships[currentUsername][target]) {
      delete db.friendships[currentUsername][target];
      changed = true;
    }
    if (db.friendships[target] && db.friendships[target][currentUsername]) {
      delete db.friendships[target][currentUsername];
      changed = true;
    }
    if (db.friendRequests[currentUsername] && db.friendRequests[currentUsername][target]) {
      delete db.friendRequests[currentUsername][target];
      changed = true;
    }
    if (db.friendRequests[target] && db.friendRequests[target][currentUsername]) {
      delete db.friendRequests[target][currentUsername];
      changed = true;
    }
    if (!changed) return;
    saveDB();
    emitFriendsUpdate(currentUsername);
    emitFriendsUpdate(target);
    friendsNotice(`${target} was removed.`);
  });

  socket.on("dm:get", (payload, ack) => {
    if (typeof payload === "function") { ack = payload; payload = {}; }
    if (!requireFriendsAuth(ack)) return;
    const target = safeUsername(payload && (payload.username || payload.with));
    if (!target || !db.players[target]) {
      sendAck(ack, { ok: false, error: "Choose a real player." });
      return;
    }
    if (!hasFriend(currentUsername, target)) {
      sendAck(ack, { ok: false, error: "Add them as a friend first." });
      return;
    }
    const messages = directMessagesBetween(currentUsername, target)
      .filter(entry => entry && typeof entry.message === "string" && typeof entry.from === "string")
      .slice(-DM_HISTORY_MAX)
      .map(entry => ({
        from: entry.from,
        message: entry.message,
        timestamp: Number(entry.timestamp) || Date.now()
      }));
    sendAck(ack, { ok: true, username: target, messages });
  });

  socket.on("dm:send", (payload) => {
    if (!requireFriendsAuth()) return;
    if (!payload || typeof payload !== "object") return;
    const target = safeUsername(payload.username || payload.to || payload.with);
    const message = cleanDirectMessage(payload.message);
    if (!target || !db.players[target]) { friendsNotice("Choose a real player."); return; }
    if (!hasFriend(currentUsername, target)) { friendsNotice("Add them as a friend first."); return; }
    if (!message) { friendsNotice("Messages must be 1–500 characters."); return; }
    const now = Date.now();
    if (now - (socket.data.lastDmAt || 0) < DM_COOLDOWN_MS) {
      friendsNotice("You're sending messages too quickly.");
      return;
    }
    if (containsBlockedSlur(message)) {
      friendsNotice("That message was blocked because it contains a slur or disguised slur.");
      return;
    }
    socket.data.lastDmAt = now;
    const key = friendKey(currentUsername, target);
    if (!Array.isArray(db.directMessages[key])) db.directMessages[key] = [];
    db.directMessages[key].push({
      from: currentUsername,
      to: target,
      message,
      timestamp: now
    });
    while (db.directMessages[key].length > DM_HISTORY_MAX) db.directMessages[key].shift();
    saveDB();

    const outgoing = { with: target, from: currentUsername, message, timestamp: now };
    socket.emit("dm:message", outgoing);
    const targetId = online.get(target);
    const targetSocket = targetId && io.sockets.sockets.get(targetId);
    if (targetSocket && targetSocket.connected) {
      targetSocket.emit("dm:message", { ...outgoing, with: currentUsername });
    }
  });

  /* ------------------------------ Void Market ----------------------------- */
  function marketNotice(message) {
    socket.emit("trade:notice", String(message || ""));
  }

  socket.on("market:get", (payload, ack) => {
    if (typeof payload === "function") { ack = payload; }
    if (!isAuthedSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "Log in to open the Void Market." });
      return;
    }
    const player = db.players[currentUsername];
    if (!player) {
      sendAck(ack, { ok: false, error: "Profile not found." });
      return;
    }
    sendAck(ack, { ok: true, market: marketStateFor(player) });
  });

  socket.on("trade:request", (payload, ack) => {
    if (!isAuthedSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "Log in to trade." });
      return;
    }
    const target = safeUsername(payload && payload.username);
    if (!target || !db.players[target]) {
      sendAck(ack, { ok: false, error: "Choose a real player." });
      return;
    }
    if (target === currentUsername) {
      sendAck(ack, { ok: false, error: "You cannot trade with yourself." });
      return;
    }
    if (!hasFriend(currentUsername, target)) {
      sendAck(ack, { ok: false, error: "You must be friends to trade." });
      return;
    }
    if (!online.has(target)) {
      sendAck(ack, { ok: false, error: "They are offline right now." });
      return;
    }
    const mine = tradeOfUser(currentUsername);
    if (mine) {
      sendAck(ack, {
        ok: false,
        error: mine.status === "pending" ? "You already have a trade request open." : "Finish your current trade first."
      });
      return;
    }
    if (tradeOfUser(target)) {
      sendAck(ack, { ok: false, error: `${target} is already in a trade.` });
      return;
    }
    const trade = createTrade(currentUsername, target);
    sendAck(ack, { ok: true, id: trade.id });
    const targetId = online.get(target);
    const targetSocket = targetId && io.sockets.sockets.get(targetId);
    if (targetSocket && targetSocket.connected) {
      targetSocket.emit("trade:request", { id: trade.id, from: currentUsername });
    }
    sendMarketUpdate(currentUsername);
    sendMarketUpdate(target);
  });

  socket.on("trade:respond", (payload, ack) => {
    if (!isAuthedSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "Log in to trade." });
      return;
    }
    const trade = activeTrades.get(String((payload && payload.id) || ""));
    if (!trade || trade.status !== "pending" || trade.to !== currentUsername) {
      sendAck(ack, { ok: false, error: "That trade request is no longer available." });
      return;
    }
    if (payload && payload.accept === true) {
      acceptTrade(trade);
      sendAck(ack, { ok: true, accepted: true });
      return;
    }
    closeTrade(trade, "DECLINED");
    sendAck(ack, { ok: true, accepted: false });
  });

  socket.on("trade:add", (payload, ack) => {
    if (!isAuthedSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "Log in to trade." });
      return;
    }
    const trade = activeTrades.get(String((payload && payload.id) || ""));
    if (!trade || trade.status !== "active" || (trade.from !== currentUsername && trade.to !== currentUsername)) {
      sendAck(ack, { ok: false, error: "That trade is not active." });
      return;
    }
    const result = addTradeItem(trade, currentUsername, payload && payload.itemId);
    sendAck(ack, result);
    if (result.ok) {
      sendMarketUpdate(trade.from);
      sendMarketUpdate(trade.to);
    }
  });

  socket.on("trade:remove", (payload, ack) => {
    if (!isAuthedSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "Log in to trade." });
      return;
    }
    const trade = activeTrades.get(String((payload && payload.id) || ""));
    if (!trade || trade.status !== "active" || (trade.from !== currentUsername && trade.to !== currentUsername)) {
      sendAck(ack, { ok: false, error: "That trade is not active." });
      return;
    }
    const removed = removeTradeItem(trade, currentUsername, payload && payload.itemId);
    sendAck(ack, removed ? { ok: true } : { ok: false, error: "That item is not in your offer." });
    if (removed) {
      sendMarketUpdate(trade.from);
      sendMarketUpdate(trade.to);
    }
  });

  socket.on("trade:ready", (payload, ack) => {
    if (!isAuthedSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "Log in to trade." });
      return;
    }
    const trade = activeTrades.get(String((payload && payload.id) || ""));
    if (!trade || trade.status !== "active" || (trade.from !== currentUsername && trade.to !== currentUsername)) {
      sendAck(ack, { ok: false, error: "That trade is not active." });
      return;
    }
    if (trade.from === currentUsername) trade.fromReady = !trade.fromReady;
    else trade.toReady = !trade.toReady;
    sendAck(ack, {
      ok: true,
      ready: trade.from === currentUsername ? trade.fromReady : trade.toReady
    });
    if (trade.fromReady && trade.toReady) {
      executeTrade(trade);
      return;
    }
    sendMarketUpdate(trade.from);
    sendMarketUpdate(trade.to);
  });

  socket.on("trade:cancel", (payload, ack) => {
    if (!isAuthedSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "Log in to trade." });
      return;
    }
    const trade = activeTrades.get(String((payload && payload.id) || ""));
    if (!trade || (trade.from !== currentUsername && trade.to !== currentUsername)) {
      sendAck(ack, { ok: false, error: "That trade is not open." });
      return;
    }
    closeTrade(trade, "CANCELLED");
    sendAck(ack, { ok: true });
  });

  /* ----------------------------- Auction house ----------------------------- */
  socket.on("auction:get", (payload, ack) => {
    if (!isAuthedSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "Log in to open the auction house." });
      return;
    }
    settleAuctions();
    const player = db.players[currentUsername];
    sendAck(ack, {
      ok: true,
      auctions: listAuctions(),
      coins: Math.max(0, Math.floor(Number(player && player.coins) || 0)),
      maxListings: AUCTION_MAX_LISTINGS,
      taxRate: AUCTION_TAX_RATE,
      minDurationMs: AUCTION_MIN_DURATION_MS,
      maxDurationMs: AUCTION_MAX_DURATION_MS,
      defaultDurationMs: AUCTION_DEFAULT_DURATION_MS
    });
  });

  socket.on("auction:list", (payload, ack) => {
    if (!isAuthedSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "Log in to sell items." });
      return;
    }
    const player = db.players[currentUsername];
    const result = createAuction(
      player,
      payload && payload.itemId,
      payload && payload.startPrice,
      payload && payload.buyoutPrice,
      payload && payload.durationMs
    );
    sendAck(ack, result);
    if (result.ok) {
      sendMarketUpdate(currentUsername);
      emitPlayerStats(player);
      socket.emit("auction:notice", { message: `Listed ${result.listing.item.rarity} for ${result.listing.startPrice} coins.`, tone: "good" });
    }
  });

  socket.on("auction:bid", (payload, ack) => {
    if (!isAuthedSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "Log in to bid." });
      return;
    }
    const player = db.players[currentUsername];
    const result = placeAuctionBid(player, payload && payload.id, payload && payload.amount);
    sendAck(ack, result);
    if (result.ok) {
      sendMarketUpdate(currentUsername);
      socket.emit("auction:notice", { message: "Bid placed. Coins are held until the auction ends.", tone: "good" });
    }
  });

  socket.on("auction:buy", (payload, ack) => {
    if (!isAuthedSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "Log in to buy items." });
      return;
    }
    const player = db.players[currentUsername];
    const result = buyoutAuction(player, payload && payload.id);
    sendAck(ack, result);
    if (result.ok) {
      sendMarketUpdate(currentUsername);
      socket.emit("auction:notice", { message: "Purchase complete. The item is in your inventory.", tone: "good" });
    }
  });

  socket.on("auction:cancel", (payload, ack) => {
    if (!isAuthedSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "Log in to manage listings." });
      return;
    }
    const player = db.players[currentUsername];
    const result = cancelAuction(player, payload && payload.id);
    sendAck(ack, result);
    if (result.ok) {
      sendMarketUpdate(currentUsername);
      socket.emit("auction:notice", { message: "Listing cancelled. The item is back in your inventory.", tone: "good" });
    }
  });

  // Attach an authenticated account to this socket and broadcast its arrival.
  function doJoin(username) {
    // One account per socket: drop a previous name if this socket switched.
    if (currentUsername && currentUsername !== username) {
      leaveMiniGame(currentUsername);
      closeTradesFor(currentUsername, "LEFT");
      if (online.get(currentUsername) === socket.id) {
        const oldName = currentUsername;
        online.delete(oldName);
        io.emit("player_left", oldName);
        emitFriendsPresence(oldName, false);
      }
    }

    // If the same account reconnects elsewhere, remove its previous live avatar.
    const previousSocketId = online.get(username);
    if (previousSocketId && previousSocketId !== socket.id) {
      const previousSocket = io.sockets.sockets.get(previousSocketId);
      // A socket that is already gone is just a reload race, not a real
      // second session — never log the fresh page out for it.
      if (previousSocket && previousSocket.connected) {
        previousSocket.emit("session_replaced");
        previousSocket.disconnect(true);
      }
      socketUsers.delete(previousSocketId);
    }

    currentUsername = username;
    online.set(username, socket.id);
    socketUsers.set(socket.id, username);
    socket.emit("friends:update", friendsStateFor(username));
    emitPendingFriendRequests(socket, username);
    emitFriendsPresence(username, true);

    const player = ensurePlayer(username);
    player.x = 0;
    player.y = 0;
    player.z = 5;
    player.lastSeen = Date.now();
    saveDB();

    socket.emit("game_config", gameConfig());
    socket.emit("init_state", onlinePlayersSnapshot());
    socket.emit("player_stats", playerStatsFor(player));
    socket.emit("market:update", marketStateFor(player));
    socket.emit("void:storm", voidStormState());
    socket.emit("admin_status", {
      isAdmin: isAdminName(username),
      admins: [...ADMIN_NAMES]
    });
    socket.broadcast.emit("player_joined", publicPlayer(player));
    socket.emit("leaderboard_update", leaderboard());
    if (activeTusoRitual && activeTusoRitual.endsAt > Date.now()) {
      socket.emit("tuso_ritual_start", activeTusoRitual);
      if (activeMeteorDrops.size) {
        socket.emit("void_meteor_state", [...activeMeteorDrops.values()].map(publicMeteorDrop));
      }
    } else {
      activeTusoRitual = null;
    }
    if (battleReadyPhase || battleActive) {
      if (battleReadyPhase && !battleWaiting.has(username)) {
        battleWaiting.add(username);
        broadcastBattleReady();
      }
      if (battleActive) {
        player.battleHp = BATTLE_MAX_HP;
        player.battleAlive = true;
      }
      socket.emit("battle_state", battleStateFor(username));
    }

    // Deliver admin-spawned rewards queued while this player was offline.
    if (player.adminPendingRewards.length) {
      const pending = player.adminPendingRewards.splice(0, 20);
      saveDB();
      for (const reward of pending) socket.emit("roll_result", reward);
      socket.emit("player_stats", playerStatsFor(player));
    }
  }

  socket.on("auth", async (payload, ack) => {
    const throttle = takeAuthAttempt(socket);
    if (!throttle.ok) {
      sendAck(ack, {
        ok: false,
        error: `Too many attempts. Try again in ${Math.ceil(throttle.waitMs / 1000)}s.`
      });
      return;
    }

    if (socket.data.authBusy) {
      sendAck(ack, { ok: false, error: "A login is already in progress." });
      return;
    }
    socket.data.authBusy = true;

    try {
      if (!payload || typeof payload !== "object") {
        sendAck(ack, { ok: false, error: "Bad login request." });
        return;
      }
      const mode = payload.mode === "register" ? "register" : "login";
      const username = safeUsername(payload.username);
      const password = typeof payload.password === "string" ? payload.password : "";

      if (!username) {
        sendAck(ack, { ok: false, error: "Username must be 3–16 characters (letters, numbers or _)." });
        return;
      }
      if (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
        sendAck(ack, { ok: false, error: `Password must be ${PASSWORD_MIN}–${PASSWORD_MAX} characters.` });
        return;
      }

      const existing = findPlayerByName(username);
      const canonical = existing ? existing.username : username;
      const adminPassword = ADMIN_PASSWORD_ENV.get(canonical.toLowerCase());

      // A configured admin password always wins, so a deployed admin name
      // cannot be taken over by registering it.
      if (adminPassword && !passwordMatchesEnv(password, adminPassword)) {
        sendAck(ack, { ok: false, error: "Wrong password." });
        return;
      }

      if (mode === "register") {
        if (existing && existing.passwordHash) {
          sendAck(ack, { ok: false, error: "That username is already taken. Try logging in instead." });
          return;
        }

        // One account per IP by default. An admin can allow extra accounts
        // from their own IP with the admin panel toggle.
        const ipKey = normalizeIp(socketIp(socket));
        if (!ipBypassEnabled(ipKey)) {
          const owner = accountOwnerForIp(ipKey, existing ? canonical : null);
          if (owner) {
            sendAck(ack, {
              ok: false,
              error: "Only one account can be created from this IP. Ask an admin to allow multiple accounts on this network."
            });
            return;
          }
        }

        const player = existing || ensurePlayer(canonical);
        if (!adminPassword) {
          const { salt, hash } = await hashPassword(password);
          player.passwordSalt = salt;
          player.passwordHash = hash;
          player.passwordUpdatedAt = Date.now();
        }
        if (ipKey) player.registrationIp = ipKey;
        player.lastSeen = Date.now();
        saveDB();

        resetAuthAttempts(socket);
        // Reply before joining so the client knows its own username when the
        // state packets arrive.
        sendAck(ack, {
          ok: true,
          username: player.username,
          isAdmin: isAdminName(player.username),
          created: true
        });
        doJoin(player.username);
        return;
      }

      // Login
      if (!existing) {
        sendAck(ack, { ok: false, error: "No account with that username. Use Create Account first." });
        return;
      }
      if (!adminPassword) {
        if (!existing.passwordHash) {
          sendAck(ack, {
            ok: false,
            error: "This account has no password yet. Use Create Account to set one."
          });
          return;
        }
        const valid = await verifyPassword(password, existing.passwordSalt, existing.passwordHash);
        if (!valid) {
          sendAck(ack, { ok: false, error: "Wrong password." });
          return;
        }
      }

      // Older accounts may not have an IP recorded yet. Claim it only when
      // no other account already owns this IP so normal logins still work.
      if (!existing.registrationIp) {
        const ipKey = normalizeIp(socketIp(socket));
        if (ipKey && !accountOwnerForIp(ipKey, existing.username)) {
          existing.registrationIp = ipKey;
          saveDB();
        }
      }

      resetAuthAttempts(socket);
      sendAck(ack, {
        ok: true,
        username: existing.username,
        isAdmin: isAdminName(existing.username),
        created: false
      });
      doJoin(existing.username);
    } catch (error) {
      console.error("Login failed:", error);
      sendAck(ack, { ok: false, error: "The server could not complete the login. Try again." });
    } finally {
      socket.data.authBusy = false;
    }
  });

  socket.on("move", data => {
    if (!currentUsername || online.get(currentUsername) !== socket.id) return;
    if (!data || !["x", "y", "z", "rotation"].every(k => Number.isFinite(Number(data[k])))) return;

    const player = db.players[currentUsername];
    if (!player) return;
    player.x = Math.max(-500, Math.min(500, Number(data.x)));
    // Y is the jump height so remote players can see each other jump.
    player.y = Math.max(0, Math.min(6, Number(data.y) || 0));
    player.z = Math.max(-500, Math.min(500, Number(data.z)));
    player.rotation = Number(data.rotation);
    const moveAt = Date.now();
    if (!Array.isArray(player.positionHistory)) player.positionHistory = [];
    player.positionHistory.push({ t: moveAt, x: player.x, z: player.z });
    while (player.positionHistory.length > 40 ||
           (player.positionHistory.length && moveAt - player.positionHistory[0].t > POSITION_HISTORY_MS)) {
      player.positionHistory.shift();
    }
    socket.broadcast.emit("player_moved", {
      username: currentUsername,
      x: player.x, y: player.y, z: player.z, rotation: player.rotation
    });
  });

  socket.on("change_skin", color => {
    if (!currentUsername || online.get(currentUsername) !== socket.id) return;
    const allowed = [0xff3366, 0x3366ff, 0x33ff66, 0xffcc00, 0xcc33ff];
    const numericColor = Number(color);
    if (!allowed.includes(numericColor)) return;
    const player = db.players[currentUsername];
    if (!player) return;
    player.color = numericColor;
    saveDB();
    socket.broadcast.emit("player_skin_changed", { username: currentUsername, color: numericColor });
  });

  /* ------------------------------ Rolling ------------------------------- */
  socket.on("roll", () => {
    if (!currentUsername || online.get(currentUsername) !== socket.id) return;
    const player = ensurePlayer(currentUsername);
    const now = Date.now();
    const cooldownMs = currentCooldownMs();
    const nextRollAt = nextRollAtFor(player);

    if (now < nextRollAt) {
      socket.emit("roll_denied", {
        remainingMs: nextRollAt - now,
        nextRollAt,
        cooldownMs
      });
      return;
    }

    // SOLAR is an event-only rarity: 1 in 2,000 successful rolls while the
    // Scorching Sun is active. It never enters the normal 5,000,000-ticket RNG.
    let selected = activeVoidStorm && activeVoidStorm.type === SCORCHING_SUN_STORM.type
      && Math.random() < 1 / 500
      ? SOLAR_RARITY
      : rollRarity();
    const luckBoost = voidStormHasLuckBoost();
    if (luckBoost) {
      // Meteor Shower (and admin abuse): roll twice and keep the rarer result.
      const second = rollRarity();
      if ((Number(second.chance) || 0) > (Number(selected.chance) || 0)) selected = second;
    }
    const rainbow = voidStormIsRainbow();
    player.lastRoll = now;
    player.lastSeen = now;
    player.totalRolls += 1;
    const mutation = activeVoidStorm && activeVoidStorm.type === SCORCHING_SUN_STORM.type ? "Scorched" : null;
    const acquired = acquireItem(player, selected, selected.chance, "roll", { rainbow, mutation });

    const previousBest = Number(player.bestChance) || 0;
    const improved = Number(selected.chance) > previousBest;
    if (improved) {
      player.bestRoll = selected.name;
      player.bestChance = selected.chance;
    }
    const coinGain = awardCoins(player, coinRewardForChance(selected.chance), "roll");
    saveDB();

    const result = {
      player: currentUsername,
      name: selected.name,
      chance: selected.chance,
      color: selected.color,
      isNewBest: improved,
      isNewRarity: Boolean(acquired && acquired.isNew),
      itemId: acquired ? acquired.item.id : null,
      collectionUnique: acquired ? acquired.unique : uniqueCollectionCount(player),
      totalRolls: player.totalRolls,
      lastRoll: now,
      nextRollAt: now + cooldownMs,
      cooldownMs,
      coins: player.coins,
      coinGain,
      luckBoost,
      rainbow,
      mutation,
      value: itemValueForChance(selected.chance, rainbow)
    };

    socket.emit("roll_result", result);
    if (String(selected.name).toLowerCase() === "tuso") startTusoRitual(currentUsername);
    socket.emit("player_stats", playerStatsFor(player));
    sendMarketUpdate(currentUsername);
    if (improved) io.emit("global_announcement", result);
    io.emit("leaderboard_update", leaderboard());

    // A successful roll has a 0.0001 (1 in 10,000) chance to awaken the Sun.
    // Never interrupt an already-running world event.
    if (!activeVoidStorm && Math.random() < 0.0001) {
      const solarStorm = beginVoidStorm(SCORCHING_SUN_STORM.type);
      if (solarStorm) {
        io.emit("chat_message", {
          username: "VOID",
          message: "☀ THE SUN IS BREAKING. SCORCHING SUN HAS BEGUN!",
          timestamp: Date.now()
        });
      }
    }

    // Let an open admin panel see fresh numbers right away.
    for (const [adminName] of online) {
      if (!isAdminName(adminName)) continue;
      const adminSocket = io.sockets.sockets.get(online.get(adminName));
      if (adminSocket) adminSocket.emit("admin:activity", { username: currentUsername });
    }
  });

  /* --------------------------- Admin panel ------------------------------- */
  socket.on("admin:get_players", (payload, ack) => {
    if (!isAdminSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "You are not authorized to use the admin panel." });
      return;
    }

    const search = payload && typeof payload.search === "string"
      ? payload.search.trim().toLowerCase()
      : "";

    const players = Object.values(db.players)
      .filter(player => player && player.username)
      .map(playerStatsFor)
      .filter(player => !search || player.username.toLowerCase().includes(search))
      .sort((a, b) => {
        if (a.online !== b.online) return a.online ? -1 : 1;
        const byChance = b.bestChance - a.bestChance;
        if (byChance !== 0) return byChance;
        return a.username.localeCompare(b.username);
      });

    sendAck(ack, {
      ok: true,
      players,
      totalPlayers: Object.keys(db.players).length,
      onlinePlayers: online.size,
      fastCooldown,
      cooldownMs: currentCooldownMs(),
      normalCooldownMs: NORMAL_COOLDOWN_MS,
      fastCooldownMs: FAST_COOLDOWN_MS,
      ipBypassEnabled: ipBypassEnabled(normalizeIp(socketIp(socket))),
      storm: publicVoidStorm()
    });
  });

  socket.on("admin:spawn_item", (payload, ack) => {
    if (!isAdminSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "You are not authorized to use the admin panel." });
      return;
    }

    const targetName = safeUsername(payload && payload.username);
    const rarityName = typeof (payload && payload.rarity) === "string" ? payload.rarity.trim() : "";
    const selected = RARITY_BY_NAME.get(rarityName);
    const customChance = Number(payload && payload.chance);
    if (!targetName) {
      sendAck(ack, { ok: false, error: "Enter a valid username (3–16 letters, numbers or underscores)." });
      return;
    }
    if (!selected) {
      sendAck(ack, { ok: false, error: "Choose a valid rarity." });
      return;
    }
    if (!Number.isSafeInteger(customChance) || customChance < 1 || customChance > 1000000000) {
      sendAck(ack, { ok: false, error: "Chance must be a whole number from 1 to 1,000,000,000." });
      return;
    }

    const target = db.players[targetName];
    if (!target) {
      sendAck(ack, { ok: false, error: "That player has not created an account yet." });
      return;
    }

    const now = Date.now();
    const improved = customChance > (Number(target.bestChance) || 0);
    if (improved) {
      target.bestRoll = selected.name;
      target.bestChance = customChance;
    }
    target.lastSeen = Number(target.lastSeen) || now;
    const acquired = acquireItem(target, selected, customChance, "admin");
    sendMarketUpdate(targetName);

    const result = {
      player: targetName,
      name: selected.name,
      chance: customChance,
      color: selected.color,
      isNewBest: improved,
      isAdminSpawn: true,
      isNewRarity: Boolean(acquired && acquired.isNew),
      itemId: acquired ? acquired.item.id : null,
      collectionUnique: acquired ? acquired.unique : uniqueCollectionCount(target),
      totalRolls: Number(target.totalRolls) || 0,
      lastRoll: Number(target.lastRoll) || 0,
      nextRollAt: nextRollAtFor(target),
      cooldownMs: currentCooldownMs()
    };

    const targetSocketId = online.get(targetName);
    if (targetSocketId) {
      const targetSocket = io.sockets.sockets.get(targetSocketId);
      if (targetSocket) {
        targetSocket.emit("roll_result", result);
        targetSocket.emit("player_stats", playerStatsFor(target));
      }
    } else {
      if (!Array.isArray(target.adminPendingRewards)) target.adminPendingRewards = [];
      target.adminPendingRewards.push(result);
      if (target.adminPendingRewards.length > 20) target.adminPendingRewards.shift();
    }

    // An admin-spawned Tuso is a global event even if the target is offline.
    if (String(selected.name).toLowerCase() === "tuso") startTusoRitual(targetName);

    saveDB();
    io.emit("leaderboard_update", leaderboard());
    for (const [adminName] of online) {
      if (!isAdminName(adminName)) continue;
      const adminSocket = io.sockets.sockets.get(online.get(adminName));
      if (adminSocket) adminSocket.emit("admin:activity", { username: targetName });
    }
    console.log(`[admin] ${currentUsername} spawned ${selected.name} (1 in ${customChance}) for ${targetName}`);
    sendAck(ack, { ok: true, username: targetName, name: selected.name, chance: customChance, online: Boolean(targetSocketId), improved });
  });

  socket.on("admin:set_cooldown_mode", (payload, ack) => {
    if (!isAdminSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "You are not authorized to use the admin panel." });
      return;
    }
    const fast = Boolean(payload && payload.fast);
    fastCooldown = fast;
    db.settings.fastCooldown = fast;
    saveDB();

    const config = gameConfig();
    io.emit("game_config", config);
    console.log(`[admin] ${currentUsername} set cooldown to ${fast ? "2 seconds" : "30 seconds"}`);

    sendAck(ack, {
      ok: true,
      fastCooldown: fast,
      cooldownMs: config.cooldownMs,
      normalCooldownMs: NORMAL_COOLDOWN_MS,
      fastCooldownMs: FAST_COOLDOWN_MS
    });
  });

  socket.on("admin:reset_cooldown", (payload, ack) => {
    if (!isAdminSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "You are not authorized to use the admin panel." });
      return;
    }
    const targetName = safeUsername(payload && payload.username);
    const target = targetName ? db.players[targetName] : null;
    if (!target) {
      sendAck(ack, { ok: false, error: "That player does not exist." });
      return;
    }

    target.lastRoll = 0;
    saveDB();

    const targetSocketId = online.get(targetName);
    if (targetSocketId) {
      const targetSocket = io.sockets.sockets.get(targetSocketId);
      if (targetSocket) {
        targetSocket.emit("cooldown_reset", {
          nextRollAt: 0,
          cooldownMs: currentCooldownMs()
        });
        targetSocket.emit("player_stats", playerStatsFor(target));
      }
    }

    console.log(`[admin] ${currentUsername} skipped the cooldown for ${targetName}`);
    sendAck(ack, { ok: true, username: targetName });
  });

  socket.on("admin:start_storm", (payload, ack) => {
    if (!isAdminSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "You are not authorized to use the admin panel." });
      return;
    }
    const type = String((payload && payload.type) || "").trim();
    if (!stormDefinition(type)) {
      sendAck(ack, { ok: false, error: "Choose a valid world event." });
      return;
    }
    const storm = beginVoidStorm(type);
    if (!storm) {
      sendAck(ack, { ok: false, error: "Could not start that event." });
      return;
    }
    console.log(`[admin] ${currentUsername} started event ${storm.name}`);
    sendAck(ack, { ok: true, storm });
  });

  socket.on("admin:end_storm", (_payload, ack) => {
    if (!isAdminSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "You are not authorized to use the admin panel." });
      return;
    }
    if (!activeVoidStorm) {
      sendAck(ack, { ok: false, error: "No world event is running." });
      return;
    }
    const name = activeVoidStorm.name;
    endVoidStorm();
    console.log(`[admin] ${currentUsername} ended event ${name}`);
    sendAck(ack, { ok: true, ended: name });
  });

  socket.on("admin:admin_abuse", (_payload, ack) => {
    if (!isAdminSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "You are not authorized to use the admin panel." });
      return;
    }
    const storm = beginVoidStorm(ADMIN_ABUSE_STORM.type);
    if (!storm) {
      sendAck(ack, { ok: false, error: "Could not start admin abuse." });
      return;
    }
    io.emit("admin:abuse", {
      by: currentUsername,
      startedAt: storm.startedAt,
      endsAt: storm.endsAt,
      durationMs: storm.durationMs
    });
    io.emit("chat_message", {
      username: "VOID",
      message: `⚡ ADMIN ABUSE by ${currentUsername}! A 30 minute rainbow disco dimension: 15 second rolls, rainbow loot, 3x coins and mythic events. ⚡`,
      timestamp: Date.now()
    });
    console.log(`[admin] ${currentUsername} triggered ADMIN ABUSE`);
    sendAck(ack, { ok: true, storm });
  });

  socket.on("admin:set_badge", (payload, ack) => {
    if (!isAdminSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "You are not authorized to use the admin panel." });
      return;
    }
    const targetName = safeUsername(payload && payload.username);
    const badge = String((payload && payload.badge) || "").trim().toLowerCase();
    const enabled = Boolean(payload && payload.enabled);
    if (!targetName || !db.players[targetName]) {
      sendAck(ack, { ok: false, error: "That player does not exist." });
      return;
    }
    if (!BADGES.has(badge)) {
      sendAck(ack, { ok: false, error: "Choose a valid badge." });
      return;
    }

    const target = db.players[targetName];
    if (!Array.isArray(target.badges)) target.badges = [];
    const hadBadge = target.badges.includes(badge);
    if (enabled && !hadBadge) target.badges.push(badge);
    if (!enabled && hadBadge) target.badges = target.badges.filter(item => item !== badge);
    saveDB();

    const targetSocketId = online.get(targetName);
    if (targetSocketId) {
      const targetSocket = io.sockets.sockets.get(targetSocketId);
      if (targetSocket) targetSocket.emit("player_stats", playerStatsFor(target));
    }
    broadcastPlayerProfile(targetName);
    console.log(`[admin] ${currentUsername} ${enabled ? "gave" : "removed"} ${badge} for ${targetName}`);
    sendAck(ack, { ok: true, username: targetName, badge, enabled });
  });

  socket.on("admin:set_ip_bypass", (payload, ack) => {
    if (!isAdminSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "You are not authorized to use the admin panel." });
      return;
    }
    const enabled = Boolean(payload && payload.enabled);
    const ipKey = normalizeIp(socketIp(socket));
    if (!ipKey) {
      sendAck(ack, { ok: false, error: "Could not detect your IP address." });
      return;
    }
    if (enabled) db.settings.ipRegistrationBypass[ipKey] = true;
    else delete db.settings.ipRegistrationBypass[ipKey];
    saveDB();
    console.log(`[admin] ${currentUsername} ${enabled ? "allowed" : "blocked"} multiple accounts from their IP`);
    sendAck(ack, { ok: true, enabled });
  });

  socket.on("admin:grant_all_rarities", (payload, ack) => {
    if (!isAdminSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "You are not authorized to use the admin panel." });
      return;
    }
    const targetName = safeUsername(payload && payload.username);
    if (!targetName || !db.players[targetName]) {
      sendAck(ack, { ok: false, error: "That player does not exist." });
      return;
    }
    const target = db.players[targetName];
    ensureInventory(target);

    let added = 0;
    let newDiscoveries = 0;
    const owned = new Set(target.inventory.map(item => item && item.rarity).filter(Boolean));
    const now = Date.now();
    for (const rarity of RARITIES) {
      // Only add an item if the player does not already own that rarity, so
      // pressing the button twice does not flood the inventory with duplicates.
      if (!owned.has(rarity.name)) {
        target.inventory.push({
          id: makeItemId(),
          rarity: rarity.name,
          chance: Math.max(1, Math.floor(Number(rarity.chance) || 1)),
          color: rarity.color,
          obtainedAt: now,
          source: "admin"
        });
        owned.add(rarity.name);
        added += 1;
        if (registerCollection(target, rarity.name, now)) newDiscoveries += 1;
      } else if (!target.collection[rarity.name] || (Number(target.collection[rarity.name].count) || 0) <= 0) {
        // Owned but somehow missing from the collection index: mark it found.
        if (registerCollection(target, rarity.name, now)) newDiscoveries += 1;
      }
    }
    trimInventory(target);

    // Keep best roll/leaderboard consistent with granted rarities.
    const best = RARITIES[0]; // rarest first
    if (best && (Number(target.bestChance) || 0) < Number(best.chance)) {
      target.bestRoll = best.name;
      target.bestChance = best.chance;
    }
    target.lastSeen = Number(target.lastSeen) || Date.now();

    const badgeEarned = checkArchivistBadge(target);
    saveDB();

    const targetSocketId = online.get(targetName);
    const targetSocket = targetSocketId && io.sockets.sockets.get(targetSocketId);
    if (targetSocket && targetSocket.connected) {
      targetSocket.emit("player_stats", playerStatsFor(target));
      sendMarketUpdate(targetName);
    }
    broadcastPlayerProfile(targetName);
    io.emit("leaderboard_update", leaderboard());
    for (const [adminName] of online) {
      if (!isAdminName(adminName)) continue;
      const adminSocket = io.sockets.sockets.get(online.get(adminName));
      if (adminSocket) adminSocket.emit("admin:activity", { username: targetName });
    }

    console.log(`[admin] ${currentUsername} granted all rarities (${added}) to ${targetName}`);
    sendAck(ack, {
      ok: true,
      username: targetName,
      added,
      newDiscoveries,
      total: RARITIES.length,
      badgeEarned
    });
  });

  socket.on("admin:clear_leaderboard", (payload, ack) => {
    if (!isAdminSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "You are not authorized to use the admin panel." });
      return;
    }

    const clearAll = Boolean(payload && payload.all);
    const targetName = clearAll ? null : safeUsername(payload && payload.username);
    if (!clearAll && (!targetName || !db.players[targetName])) {
      sendAck(ack, { ok: false, error: "Choose a valid player, or use Clear all." });
      return;
    }

    const targets = clearAll ? Object.values(db.players) : [db.players[targetName]];
    let cleared = 0;
    for (const player of targets) {
      if (!player) continue;
      const had = player.bestRoll || Number(player.bestChance) || Number(player.totalRolls) || Number(player.lastRoll);
      player.bestRoll = null;
      player.bestChance = 0;
      player.totalRolls = 0;
      player.lastRoll = 0;
      if (had) cleared += 1;
      const socketId = online.get(player.username);
      const targetSocket = socketId && io.sockets.sockets.get(socketId);
      if (targetSocket && targetSocket.connected) {
        targetSocket.emit("player_stats", playerStatsFor(player));
        targetSocket.emit("cooldown_reset", { nextRollAt: 0, cooldownMs: currentCooldownMs() });
      }
    }

    saveDB();
    io.emit("leaderboard_update", leaderboard());
    for (const [adminName] of online) {
      if (!isAdminName(adminName)) continue;
      const adminSocket = io.sockets.sockets.get(online.get(adminName));
      if (adminSocket) adminSocket.emit("admin:activity", { username: targetName || "ALL" });
    }

    console.log(`[admin] ${currentUsername} cleared leaderboard ${clearAll ? "for ALL players" : `for ${targetName}`} (${cleared} affected)`);
    sendAck(ack, { ok: true, all: clearAll, username: targetName, cleared });
  });

  /* ------------------------------ Ping ------------------------------------ */
  socket.on("ping:check", (payload, ack) => {
    const sentAt = Number(payload && payload.t) || Date.now();
    const rtt = Math.max(0, Math.min(1000, Date.now() - sentAt));
    socket.data.pingMs = rtt;
    sendAck(ack, { ok: true, t: sentAt, serverTime: Date.now(), ping: rtt });
  });

  /* ------------------------------ Profiles -------------------------------- */
  socket.on("profile:get", (payload, ack) => {
    if (!isAuthedSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "Log in to view your profile." });
      return;
    }
    const player = db.players[currentUsername];
    if (!player) {
      sendAck(ack, { ok: false, error: "Profile not found." });
      return;
    }
    sendAck(ack, {
      ok: true,
      username: currentUsername,
      profile: {
        bannerUrl: String((player.profile && player.profile.bannerUrl) || ""),
        pfpUrl: String((player.profile && player.profile.pfpUrl) || "")
      },
      badges: [...(Array.isArray(player.badges) ? player.badges : [])],
      title: player.title || null,
      minigameWins: Math.max(0, Math.floor(Number(player.minigameWins) || 0))
    });
  });

  socket.on("profile:save", (payload, ack) => {
    if (!isAuthedSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "Log in to edit your profile." });
      return;
    }
    const player = db.players[currentUsername];
    if (!player) {
      sendAck(ack, { ok: false, error: "Profile not found." });
      return;
    }
    const banner = sanitizeProfileImage(payload && payload.bannerUrl);
    const pfp = sanitizeProfileImage(payload && payload.pfpUrl);
    if (banner === null || pfp === null) {
      sendAck(ack, {
        ok: false,
        error: "Use http(s) image links or uploaded PNG/JPG/GIF/WEBP images up to 10 MB."
      });
      return;
    }
    if (!player.profile || typeof player.profile !== "object") {
      player.profile = { bannerUrl: "", pfpUrl: "" };
    }
    if (banner !== undefined) player.profile.bannerUrl = banner;
    if (pfp !== undefined) player.profile.pfpUrl = pfp;
    // Profile changes are written straight away: a later quick save or a
    // restart must never lose the picture the player just chose.
    flushDB();
    sendAck(ack, { ok: true, profile: { ...player.profile } });
    socket.emit("player_stats", playerStatsFor(player));
    broadcastPlayerProfile(currentUsername);
  });

  /* ------------------------------ Mini games ------------------------------ */
  socket.on("minigame:join", (payload, ack) => {
    if (!isAuthedSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "Log in to play mini games." });
      return;
    }
    const gameId = String((payload && payload.game) || "");
    if (!["parkour", "meteor_rush"].includes(gameId)) {
      sendAck(ack, { ok: false, error: "Unknown mini game." });
      return;
    }
    if (battleActive || battleReadyPhase) {
      sendAck(ack, { ok: false, error: "Finish the Tuso battle first." });
      return;
    }

    // Parkour is fully open: it is a personal, client-side course, so anyone can
    // join or leave at any time, even while a meteor rush or another parkour
    // run is already in progress. It never creates a server "active" game.
    if (gameId === "parkour") {
      if (miniGame.lobby.get(currentUsername) && miniGame.lobby.get(currentUsername) !== "parkour") {
        leaveMiniGame(currentUsername);
      }
      miniGame.lobby.set(currentUsername, "parkour");

      sendAck(ack, {
        ok: true,
        joined: true,
        game: "parkour",
        count: 1,
        max: MINIGAME_MAX_PLAYERS,
        required: 1,
        lobbyId: miniGame.lobbyId.parkour || 0,
        countdown: null,
        open: true
      });

      socket.emit("minigame:begin", {
        game: "parkour",
        participants: [currentUsername],
        startedAt: Date.now()
      });
      return;
    }

    if (miniGame.active) {
      sendAck(ack, { ok: false, error: "The mini game already started. You can't join now." });
      return;
    }
    if (miniGame.countdown) {
      sendAck(ack, { ok: false, error: "The countdown already started. You can't join now." });
      return;
    }
    if (miniGamePlayers(gameId).length >= MINIGAME_MAX_PLAYERS) {
      sendAck(ack, { ok: false, error: "This mini game lobby is full." });
      return;
    }
    if (miniGame.lobby.get(currentUsername) && miniGame.lobby.get(currentUsername) !== gameId) {
      leaveMiniGame(currentUsername);
    }
    if (!miniGame.lobby.has(currentUsername)) {
      if (miniGamePlayers(gameId).length === 0) miniGame.lobbyId[gameId] = Date.now();
      miniGame.lobby.set(currentUsername, gameId);
      // Entering the lobby teleports the player to the waiting pad.
      const player = db.players[currentUsername];
      if (player) {
        player.x = MINIGAME_LOBBY_PAD.x;
        player.y = MINIGAME_LOBBY_PAD.y;
        player.z = MINIGAME_LOBBY_PAD.z;
      }
      socket.emit("minigame:teleport", { ...MINIGAME_LOBBY_PAD, lobby: true });
    }

    const waiting = miniGamePlayers(gameId);
    sendAck(ack, {
      ok: true,
      joined: true,
      game: gameId,
      count: waiting.length,
      max: MINIGAME_MAX_PLAYERS,
      required: requiredPlayersFor(gameId),
      lobbyId: miniGame.lobbyId[gameId],
      countdown: null
    });
    emitMiniGameLobby(gameId);
    if (!miniGame.countdown && !miniGame.active) scheduleMiniGameStart(gameId);
  });

  socket.on("minigame:leave", (payload, ack) => {
    if (!isAuthedSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "Log in to play mini games." });
      return;
    }
    leaveMiniGame(currentUsername);
    socket.emit("minigame:teleport", { ...MINIGAME_PAD, lobby: false });
    sendAck(ack, { ok: true });
  });

  socket.on("minigame:collect_shard", (payload) => {
    collectRushShard(socket, currentUsername, payload && payload.id);
  });

  socket.on("minigame:parkour_complete", (_payload, ack) => {
    if (!isAuthedSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "Log in to play mini games." });
      return;
    }
    // Parkour is personal and client-side: finishing only clears the player's
    // own lobby marker. It never ends or interrupts anyone else's run.
    miniGame.lobby.delete(currentUsername);
    const player = db.players[currentUsername];
    let coinGain = 0;
    if (player) {
      const now = Date.now();
      const lastReward = Number(player.lastParkourRewardAt) || 0;
      // A full run takes minutes; this guard only stops a forged spam of the
      // completion packet from printing coins.
      if (now - lastReward >= 45000) {
        player.lastParkourRewardAt = now;
        const riftBonus = Boolean(activeVoidStorm && activeVoidStorm.type === "void_rift");
        coinGain = awardCoins(player, riftBonus ? 220 : 90, riftBonus ? "void rift parkour" : "parkour");
        saveDB();
      }
    }
    socket.emit("minigame:parkour_done", { username: currentUsername, personal: true, coinGain });
    sendAck(ack, { ok: true, username: currentUsername, coinGain });
  });

  function leaveCurrentSocket() {
    if (!currentUsername) return;
    leaveMiniGame(currentUsername);
    closeTradesFor(currentUsername, "DISCONNECTED");
    if (battleReadyPhase) {
      battleWaiting.delete(currentUsername);
      battleReadyVotes.delete(currentUsername);
      broadcastBattleReady();
    }
    if (online.get(currentUsername) === socket.id) {
      const leavingName = currentUsername;
      online.delete(leavingName);
      socketUsers.delete(socket.id);
      const player = db.players[leavingName];
      if (player) {
        player.lastSeen = Date.now();
        saveDB();
      }
      io.emit("player_left", leavingName);
      emitFriendsPresence(leavingName, false);
    }
    currentUsername = null;
  }

  // Quit / Change Username keeps the socket alive so the next login reuses it
  // instead of dropping into a stale, half-disconnected state.
  socket.on("logout", () => leaveCurrentSocket());

  socket.on("void:collect_meteor", (payload) => {
    if (!currentUsername || online.get(currentUsername) !== socket.id) return;
    collectMeteorDrop(socket, currentUsername, payload && payload.id);
  });

  socket.on("battle:ready", () => {
    if (!currentUsername || online.get(currentUsername) !== socket.id) return;
    markBattleReady(currentUsername);
  });

  socket.on("battle:attack", (payload) => {
    if (!currentUsername || online.get(currentUsername) !== socket.id) return;
    handleBattleAttack(socket, currentUsername, payload);
  });

  socket.on("disconnect", () => {
    if (battleReadyPhase && currentUsername) {
      battleWaiting.delete(currentUsername);
      battleReadyVotes.delete(currentUsername);
      broadcastBattleReady();
    }
    leaveCurrentSocket();
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Tuso RNG server listening on ${PORT}`);
  console.log(`Admins: ${[...ADMIN_NAMES].join(", ")}`);
  console.log("Accounts are password-protected.");
  if (ADMIN_PASSWORD_ENV.size > 0) {
    console.log(`Admin password override active for: ${[...ADMIN_PASSWORD_ENV.keys()].join(", ")}`);
  } else {
    console.log("Tip: set ADMIN_PASSWORD (or ADMIN_PASSWORD_LOVING / ADMIN_PASSWORD_DEVLEARN) to protect admin names.");
  }
  console.log(`Cooldown: ${fastCooldown ? "2 seconds (fast)" : "30 seconds (normal)"}`);
  const settled = settleAuctions();
  if (settled) console.log(`[auction] settled ${settled} expired listing(s) on startup`);
  setInterval(settleAuctions, AUCTION_SETTLE_INTERVAL_MS);
  startVoidStormLoop();
});

process.on("SIGINT", () => {
  flushDB();
  process.exit(0);
});
process.on("SIGTERM", () => {
  flushDB();
  process.exit(0);
});
