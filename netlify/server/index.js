"use strict";

/*
 * Netlify Server entry point.
 *
 * Netlify keeps this process alive while players are connected, so Socket.IO
 * and the game's timers work exactly as they do in the desktop build. Static
 * files in public/ are served by Netlify's CDN first; everything else reaches
 * the Express app.
 */

const dbCloud = require("../../db-cloud");

try {
  const { onShutdown } = require("@netlify/server");
  onShutdown(async () => {
    // Make sure the newest snapshot reaches Netlify Blobs before the
    // instance scales to zero.
    await dbCloud.flush();
  });
} catch (error) {
  console.warn("[netlify] shutdown hook unavailable:", error.message);
}

require("../../index.js");
