"use strict";

const assert = require("assert");
const https = require("https");
const http = require("http");
const Module = require("module");
const { enrichRoutes } = require("../lib/flightRoutes");

const originalLoad = Module._load;
Module._load = function load(request, ...args) {
  if (request === "homey") return { Device: class {} };
  return originalLoad.call(this, request, ...args);
};
const Radar = require("../drivers/radar/device");
const Tracker = require("../drivers/tracker/device");
Module._load = originalLoad;

const openSky = { service: "openSky", sqk: "" };
const local = { service: "localFeeder", localFeederRoutes: true };
const from = "EHAM Amsterdam Airport Schiphol, Netherlands";
const to = "EGCC Manchester Airport, United Kingdom";
const paths = [];
let active = 0;
let peak = 0;

function serveRoute(req, res) {
  paths.push(req.url);
  active += 1;
  peak = Math.max(peak, active);
  res.once("close", () => { active -= 1; });
  const call = req.url.split("/").pop();
  if (call === "MISS1") return res.writeHead(404).end();
  if (call === "BUSY1") return res.writeHead(429, { "Retry-After": "45" }).end();
  if (call === "BAD1") return res.end("{");
  if (call === "BIG1") return res.end("x".repeat(33000));
  if (call === "SLOW1") return;
  const flightroute = {
    callsign: call === "WRONG1" ? "OTHER1" : call,
    origin: { icao_code: "EHAM", iata_code: "AMS", name: "Amsterdam Airport Schiphol", country_name: "Netherlands" },
    destination: { icao_code: "EGCC", name: "Manchester Airport", country_name: "United Kingdom" },
  };
  setImmediate(() => res.end(JSON.stringify({ response: { flightroute } })));
}

function aircraft(call) {
  return { call, icao: "123abc", from: "N/A", to: "N/A", lat: 49, lon: 16, dst: 1000, gnd: false };
}

async function testFlows() {
  const events = [];
  const trigger = { trigger: async (device, tokens) => events.push([tokens.from, tokens.to]) };
  const radar = new Radar();
  const tracker = new Tracker();
  for (const device of [radar, tracker]) {
    device.log = () => {};
    device.error = (err) => { throw err; };
    device.setCapability = (key, value) => { if (key === "to") device.destination = value; };
  }
  radar.settings = { ...openSky, onlyAir: true };
  radar.acList = [];
  radar.radar = { getAcInRange: async () => [aircraft("KLM47K"), { ...aircraft("GROUND1"), gnd: true }] };
  radar.flowCards = { acEnteringTrigger: trigger, acPresentTrigger: trigger, acLeftTrigger: trigger };
  tracker.settings = local;
  tracker.radar = { getAc: async () => [aircraft("KLM47K")] };
  tracker.flowCards = { trackerOnlineTrigger: trigger, trackerPresentTrigger: trigger, trackerOfflineTrigger: trigger };
  await Promise.all([radar.scan(), tracker.scan()]);
  assert.deepStrictEqual(paths, ["/v0/callsign/KLM47K"]);
  assert.strictEqual(radar.destination, to);
  assert.strictEqual(tracker.destination, to);
  radar.radar.getAcInRange = async () => [];
  tracker.radar.getAc = async () => [];
  await radar.scan();
  await tracker.scan();
  assert.deepStrictEqual(events, Array(6).fill([from, to]));

  radar.radar.getAcInRange = async () => [aircraft("SLOW1")];
  await radar.scan();
  assert.deepStrictEqual(events.slice(6), [["N/A", "N/A"], ["N/A", "N/A"]]);
}

async function run() {
  const server = http.createServer(serveRoute);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const originalGet = https.get;
  const originalNow = Date.now;
  let offset = 0;
  Date.now = () => originalNow() + offset;
  https.get = (opts, callback) => {
    assert.strictEqual(opts.hostname, "api.adsbdb.com");
    assert.deepStrictEqual(Object.keys(opts.headers).sort(), ["Accept", "User-Agent"]);
    return http.get({ hostname: "127.0.0.1", port: server.address().port, path: opts.path, agent: false }, callback);
  };
  try {
    await enrichRoutes([aircraft("KLM47K")], { service: "localFeeder" });
    await enrichRoutes([aircraft("KLM47K")], { service: "adsbExchangePaid" });
    await enrichRoutes([aircraft(""), aircraft("N/A"), aircraft("RANDOM"), aircraft("A/12")], openSky);
    assert.strictEqual(paths.length, 0);
    await testFlows();
    offset += 11000;
    const partial = { ...aircraft(" klm47k "), from: "Feeder origin" };
    const disabled = aircraft("KLM47K");
    await enrichRoutes([disabled], { ...local, localFeederRoutes: false });
    assert.strictEqual(disabled.to, "N/A");
    await enrichRoutes([partial, { ...aircraft("FULL1"), from, to }], local);
    assert.strictEqual(partial.from, "Feeder origin");
    assert.strictEqual(partial.to, to);
    assert.strictEqual(paths.length, 2);

    for (const call of ["MISS1", "WRONG1", "BAD1", "BIG1", "BUSY1"]) {
      const row = aircraft(call);
      const before = paths.length;
      await enrichRoutes([row], openSky);
      await enrichRoutes([row], openSky);
      assert.strictEqual(paths.length, before + 1);
      assert.strictEqual(row.to, "N/A");
      offset += 11000;
    }
    const before = paths.length;
    const many = Array.from({ length: 1000 }, (_, i) => aircraft(`ABC${i}`));
    await enrichRoutes(many, openSky);
    assert.strictEqual(paths.length, before, "honor Retry-After across devices");
    offset += 46000;
    await enrichRoutes(many, local);
    assert.strictEqual(paths.length, before + 16);
    assert(peak <= 3);
    assert.strictEqual(many[0].to, to);
    assert.strictEqual(many[16].to, "N/A");
    offset += 11000;
    await enrichRoutes(many, local);
    assert.strictEqual(many[16].to, to);
    assert.strictEqual(paths.length, before + 32);
    console.log("flight route tests passed");
  } finally {
    Date.now = originalNow;
    https.get = originalGet;
    await new Promise((resolve) => server.close(resolve));
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
