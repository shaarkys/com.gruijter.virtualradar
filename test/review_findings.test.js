/* eslint-disable no-console */
"use strict";

const assert = require("assert");
const fs = require("fs");
const Module = require("module");
const path = require("path");

const originalLoad = Module._load;
class MockHomeyDevice {}

Module._load = function loadWithHomeyMock(request, parent, isMain) {
  if (request === "homey") return { Device: MockHomeyDevice };
  return originalLoad.call(this, request, parent, isMain);
};

let TrackerDevice;
try {
  TrackerDevice = require("../drivers/tracker/device");
} finally {
  Module._load = originalLoad;
}

async function testTrackerClearsDeclaredTimeCapability() {
  const device = new TrackerDevice();
  device.ac = { locString: "49.3, 16.5" };
  const calls = [];
  device.setCapability = (capability, value) => {
    calls.push({ capability, value });
  };

  await device.setAcCapabilities(null);

  assert.deepStrictEqual(
    calls.find(({ capability }) => capability === "ttime"),
    { capability: "ttime", value: "-" },
    "unavailable aircraft data must clear the declared ttime capability"
  );
  assert.strictEqual(
    calls.some(({ capability }) => capability === "tsecs"),
    false,
    "tsecs is a Flow token field, not a device capability"
  );
}

async function testTrackerSkipsOverlappingScans() {
  const device = new TrackerDevice();
  device.settings = { service: "openSky" };
  let requests = 0;
  let finish;
  device.radar = { getAc: () => {
    requests += 1;
    return new Promise((resolve, reject) => { finish = reject; });
  } };
  device.error = () => {};
  const first = device.scan();
  await device.scan();
  assert.strictEqual(requests, 1);
  finish(new Error("network timeout"));
  await first;
  const next = device.scan();
  assert.strictEqual(requests, 2);
  finish(new Error("network timeout"));
  await next;
}

async function testTrackerRecoversFromInterruptedLocationLookup() {
  const https = require("https");
  const { EventEmitter } = require("events");
  const original = https.request;
  const device = new TrackerDevice();
  device.settings = { service: "openSky" };
  device.radar = { getAc: async () => [{ lat: 49, lon: 16 }] };
  const errors = [];
  device.error = (err) => errors.push(err.message);
  try {
    for (const event of ["aborted", "timeout"]) {
      https.request = (options, callback) => {
        const req = new EventEmitter();
        req.destroy = () => {};
        req.end = () => {
          const res = new EventEmitter();
          callback(res);
          res.emit("data", Buffer.from("{"));
          (event === "timeout" ? req : res).emit(event);
        };
        return req;
      };
      let timer;
      try {
        await Promise.race([device.scan(), new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error("Tracker remained busy")), 1000);
        })]);
      } finally {
        clearTimeout(timer);
      }
    }
    assert.deepStrictEqual(errors, ["Reverse geolocation response was interrupted", "Reverse geolocation request timed out"]);
    let polled = false;
    device.radar.getAc = async () => { polled = true; return []; };
    device.setCapability = () => {};
    await device.scan();
    assert(polled);
  } finally {
    https.request = original;
  }
}

function testRadarPairDoesNotReadTrackerSelectors() {
  const radarPair = fs.readFileSync(
    path.join(__dirname, "..", "drivers", "radar", "pair", "pair.js"),
    "utf8"
  );
  const trackerPair = fs.readFileSync(
    path.join(__dirname, "..", "drivers", "tracker", "pair", "pair.js"),
    "utf8"
  );

  assert.strictEqual(radarPair.includes("trackIDSelection"), false);
  assert.strictEqual(radarPair.includes("trackID"), false);
  assert(trackerPair.includes("trackIDSelection"), "tracker pairing must retain track ID selection");
  assert(trackerPair.includes("trackID"), "tracker pairing must retain track ID input");
}

function testOperatorDescriptions() {
  const capability = require(path.join(__dirname, "..", ".homeycompose", "capabilities", "op.json"));
  assert.strictEqual(capability.desc.en, "Operator of the aircraft");
  assert.strictEqual(capability.desc.nl, "Operator van het vliegtuig");
}

async function run() {
  await testTrackerClearsDeclaredTimeCapability();
  await testTrackerSkipsOverlappingScans();
  await testTrackerRecoversFromInterruptedLocationLookup();
  testRadarPairDoesNotReadTrackerSelectors();
  testOperatorDescriptions();
  console.log("review findings tests passed");
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
