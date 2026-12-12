"use strict";

const https = require("https");
const { isMissing } = require("./aircraftDiagnostics");

// Share the budget and duplicate lookups across Radar and Tracker devices.
const MAX_ACTIVE = 3;
const MAX_LOOKUPS = 16;
const RATE_WINDOW_MS = 10000;
const SCAN_BUDGET_MS = 2500;
const CACHE_LIMIT = 512;
const MINUTE = 60000;
const cache = new Map();
const pending = new Map();
const queue = [];
const requestTimes = [];
let active = 0;
let retryAt = 0;

function airportLabel(airport) {
  const code = airport?.icao_code || airport?.iata_code;
  const label = [code, airport?.name].filter((part) => typeof part === "string" && !isMissing(part)).join(" ");
  const country = airport?.country_name;
  return label && typeof country === "string" && !isMissing(country) ? `${label}, ${country}` : label;
}

function parseRoute(body, callsign) {
  let route;
  try {
    route = JSON.parse(body)?.response?.flightroute;
  } catch {
    throw new Error("Invalid JSON response");
  }
  if (!route || ![route.callsign, route.callsign_icao, route.callsign_iata].includes(callsign)) return null;
  const from = airportLabel(route.origin);
  const to = airportLabel(route.destination);
  return from || to ? { from, to } : null;
}

function fetchRoute(callsign, timeout) {
  let timer;
  return new Promise((resolve, reject) => {
    const request = https.get({
      hostname: "api.adsbdb.com",
      path: `/v0/callsign/${callsign}`,
      headers: { Accept: "application/json", "User-Agent": "com.gruijter.virtualradar" },
    }, (response) => {
      response.once("error", reject);
      response.once("aborted", () => reject(new Error("Interrupted response")));
      if (response.statusCode === 429) {
        const seconds = Number(response.headers["retry-after"]);
        const delay = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : MINUTE;
        retryAt = Math.max(retryAt, Date.now() + delay);
      }
      if (response.statusCode !== 200) {
        if (response.statusCode === 404) resolve(null);
        else reject(new Error(`HTTP ${response.statusCode}`));
        response.destroy();
        return;
      }

      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        if (body.length + chunk.length > 32768) {
          reject(new Error("Oversized response"));
          response.destroy();
          return;
        }
        body += chunk;
      });
      response.once("end", () => {
        try {
          resolve(parseRoute(body, callsign));
        } catch (error) {
          reject(error);
        }
      });
    });
    request.once("error", reject);
    timer = setTimeout(() => {
      reject(new Error("Request timed out"));
      request.destroy();
    }, timeout);
  }).finally(() => clearTimeout(timer));
}

async function runLookup({ callsign, deadline }) {
  const remaining = deadline - Date.now();
  // Skip work that cannot finish in this scan. A future scan can try again.
  if (remaining < 200 || Date.now() < retryAt) return;
  requestTimes.push(Date.now());
  let route = null;
  let ttl;
  try {
    route = await fetchRoute(callsign, remaining);
    ttl = route ? 60 * MINUTE : 15 * MINUTE;
  } catch (error) {
    ttl = MINUTE;
    if (Date.now() >= retryAt || error.message === "HTTP 429") {
      console.warn(`[ADSBDB] Route lookup failed: ${error.code || error.message}`);
    }
    retryAt = Math.max(retryAt, Date.now() + RATE_WINDOW_MS);
  }
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
  cache.set(callsign, { route, expiresAt: Date.now() + ttl });
}

function processQueue() {
  while (active < MAX_ACTIVE && queue.length) {
    const job = queue.shift();
    active += 1;
    runLookup(job).finally(() => {
      active -= 1;
      pending.delete(job.callsign);
      job.resolve();
      processQueue();
    });
  }
}

async function enrichRoutes(aircraft, settings) {
  const enabled = settings.service === "openSky"
    || (settings.service === "localFeeder" && settings.localFeederRoutes === true);
  if (!enabled) return;

  const now = Date.now();
  const waiting = new Set();
  while (requestTimes.length && requestTimes[0] <= now - RATE_WINDOW_MS) requestTimes.shift();
  for (const ac of aircraft) {
    if (!isMissing(ac.from) && !isMissing(ac.to)) continue;
    const callsign = (ac.call || "").trim().toUpperCase();
    if (!/^[A-Z0-9]{3,8}$/.test(callsign) || !/\d/.test(callsign) || !/[A-Z]/.test(callsign)) continue;
    if (cache.get(callsign)?.expiresAt > now) continue;
    cache.delete(callsign);
    if (!pending.has(callsign)) {
      if (now < retryAt || requestTimes.length + queue.length >= MAX_LOOKUPS) continue;
      const promise = new Promise((resolve) => {
        queue.push({ callsign, deadline: now + SCAN_BUDGET_MS, resolve });
      });
      pending.set(callsign, promise);
    }
    waiting.add(pending.get(callsign));
  }
  processQueue();
  await Promise.all(waiting);
  for (const ac of aircraft) {
    const route = cache.get((ac.call || "").trim().toUpperCase())?.route;
    if (!route) continue;
    if (route.from && isMissing(ac.from)) ac.from = route.from;
    if (route.to && isMissing(ac.to)) ac.to = route.to;
  }
}

module.exports = { enrichRoutes };
