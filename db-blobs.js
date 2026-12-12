"use strict";

/*
 * Optional Netlify Blobs storage for the encrypted database snapshot.
 *
 * Netlify injects the store credentials into server, function and build
 * contexts, so no token or site ID is needed here. Outside Netlify (or if the
 * package is missing) this module simply reports no store and db-cloud.js
 * falls back to the public snapshot in the repository.
 */

let store = null;
let error = "";

try {
  const { getStore } = require("@netlify/blobs");
  store = getStore({ name: "tuso-rng-db", consistency: "strong" });
} catch (cause) {
  error = cause && cause.message ? cause.message : String(cause);
}

module.exports = { store, error };
