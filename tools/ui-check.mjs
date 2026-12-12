#!/usr/bin/env node
// Headless DOM assertions for the dashboard, driven over the DevTools protocol.
// tools/ui-check.sh owns the server and Chrome lifecycle; this file only talks to Chrome.
//
//   node tools/ui-check.mjs --base http://127.0.0.1:8765 --cdp http://127.0.0.1:9223 --only inbox-loads --devices 2
//   add --shots /some/dir to write a PNG of every case for the visual pass
//
// Cases live in tests/ui/cases.mjs. A case passes when its `check` expression evaluates to
// exactly true and the page logged no console errors while it ran.
import { writeFileSync, mkdirSync } from "node:fs";
import { cases } from "../tests/ui/cases.mjs";

const DEFAULT_WIDTH = 1440;
const DEFAULT_HEIGHT = 1000;
const DEFAULT_WAIT = 2500; // let the view's fetches land
const SETUP_SETTLE = 600; // time for a setup click to repaint; a case whose setup chains async work declares `settle`
const COMMAND_TIMEOUT_MS = 30000;

const argv = process.argv.slice(2);
const opt = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : argv[i + 1];
};

const base = (opt("base") || "http://127.0.0.1:8765").replace(/\/$/, "");
const cdp = (opt("cdp") || "http://127.0.0.1:9223").replace(/\/$/, "");
const only = (opt("only") || "").split(",").map((name) => name.trim()).filter(Boolean);
const devices = Number(opt("devices") ?? 2);
const shots = opt("shots");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class DevTools {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
    this.errors = []; // console errors seen since the last case started

    // Node's built-in WebSocket is the WHATWG one: event listeners, not .on().
    this.connected = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve);
      this.ws.addEventListener("error", (event) => reject(new Error(`DevTools socket error: ${event.message}`)));
    });
    this.ws.addEventListener("message", (event) => this.handle(JSON.parse(event.data)));
    this.ws.addEventListener("close", (event) => {
      const reason = event.reason || "DevTools socket closed";
      for (const [, waiter] of this.pending) waiter.reject(new Error(reason));
      this.pending.clear();
    });
  }

  handle(message) {
    if (message.id) {
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(`${message.error.code}: ${message.error.message}`));
      else waiter.resolve(message.result);
      return;
    }
    if (message.method === "Log.entryAdded") {
      const entry = message.params.entry;
      if (entry.level === "error") this.errors.push(`${entry.source}: ${entry.text}`);
    } else if (message.method === "Runtime.exceptionThrown") {
      this.errors.push(`exception: ${message.params.exceptionDetails.text}`);
    } else if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") {
      const text = message.params.args.map((arg) => arg.value ?? arg.name ?? arg.type).join(" ");
      this.errors.push(`console.error: ${text}`);
    }
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${COMMAND_TIMEOUT_MS} ms`));
      }, COMMAND_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.ws.close();
  }
}

async function pageTarget(cdpUrl) {
  const response = await fetch(`${cdpUrl}/json/list`);
  if (!response.ok) throw new Error(`DevTools listing at ${cdpUrl}/json/list returned ${response.status}`);
  const targets = await response.json();
  // PUT /json/new is the only reliable way to open a target, and Chrome already gives us one:
  // navigate the existing page instead of creating a new one.
  const target = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!target) throw new Error("No page target available in the DevTools target list");
  return target.webSocketDebuggerUrl;
}

async function runCase(devtools, testCase, index) {
  const width = testCase.width ?? DEFAULT_WIDTH;
  const height = testCase.height ?? DEFAULT_HEIGHT;

  devtools.errors = [];
  await devtools.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    mobile: width < 500,
    deviceScaleFactor: 1,
  });
  await devtools.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: testCase.dark ? "dark" : "light" }],
  });
  // The unique query string forces a real document load: a hash-only navigate never reloads,
  // so page state mutated by one case would leak into the next.
  const url = `${base}/dashboard/?case=${index}#${testCase.view}`;
  try {
    await devtools.send("Page.navigate", { url });
  } catch (error) {
    // Chrome occasionally stalls a navigation that has to tear down the previous page's live
    // SSE stream; one retry keeps a transient stall from reading as a broken dashboard.
    try {
      await devtools.send("Page.navigate", { url });
    } catch (retryError) {
      throw new Error(`navigation failed twice: ${error.message}; retry: ${retryError.message}`);
    }
  }
  await sleep(testCase.wait ?? DEFAULT_WAIT);

  if (testCase.setup) {
    const setup = await devtools.send("Runtime.evaluate", { expression: testCase.setup, returnByValue: true });
    if (setup.exceptionDetails) {
      return { ok: false, value: null, detail: `setup failed: ${setup.exceptionDetails.text}` };
    }
    await sleep(testCase.settle ?? SETUP_SETTLE);
  }

  for (const key of testCase.keys ?? []) {
    // keyDown is the CDP event name ("keydown" is rejected); text is what actually lands in
    // a focused input.
    await devtools.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: key.key,
      code: key.code,
      text: key.text ?? key.key,
    });
  }
  // A key handler may be async (clipboard write before its toast), so instead of a fixed
  // pause we poll the check: evaluate it, and while it is false keep re-evaluating every 300
  // ms until the keySettle window (default 2 s) runs out. The console-error gate is unchanged.
  const deadline = testCase.keys?.length ? Date.now() + (testCase.keySettle ?? 2000) : 0;
  let value = null;
  for (;;) {
    const result = await devtools.send("Runtime.evaluate", { expression: testCase.check, returnByValue: true });
    if (result.exceptionDetails) {
      return { ok: false, value: null, detail: `check threw: ${result.exceptionDetails.text}` };
    }
    value = result.result?.value;
    if (value === true || Date.now() >= deadline) break;
    await sleep(300);
  }
  return { ok: value === true && devtools.errors.length === 0, value, detail: devtools.errors.length ? `${devtools.errors.length} console error(s)` : "" };
}

async function main() {
  const devtools = new DevTools(await pageTarget(cdp));
  await devtools.connected;
  await devtools.send("Page.enable");
  await devtools.send("Runtime.enable");
  await devtools.send("Log.enable");

  const selected = [];
  for (const testCase of cases) {
    if (only.length && !only.includes(testCase.name)) continue;
    if (testCase.devices !== undefined && testCase.devices !== devices) {
      console.log(`SKIP  ${testCase.name}  (needs DEVICES=${testCase.devices}, fixture has ${devices})`);
      continue;
    }
    selected.push(testCase);
  }
  if (!selected.length) {
    console.error(`ui-check: no case matches --only ${only.join(", ")} (known: ${cases.map((c) => c.name).join(", ")})`);
    return 1;
  }

  let passed = 0;
  for (const [index, testCase] of selected.entries()) {
    const viewport = testCase.width ? `${testCase.width}x${testCase.height}` : "desktop";
    let outcome;
    try {
      outcome = await runCase(devtools, testCase, index);
    } catch (error) {
      outcome = { ok: false, value: null, detail: error.message };
    }
    if (shots) {
      // Assertions prove the DOM exists; a picture is the only way to check that it looks right.
      // A capture failure is reported but never counts as a case failure.
      try {
        mkdirSync(shots, { recursive: true });
        const png = await devtools.send("Page.captureScreenshot", { format: "png" });
        const suffix = `${(testCase.width ?? DEFAULT_WIDTH) < 500 ? "-mobile" : ""}${testCase.dark ? "-dark" : ""}`;
        writeFileSync(`${shots}/${testCase.name}${suffix}.png`, Buffer.from(png.data, "base64"));
      } catch (error) {
        console.log(`      screenshot failed for ${testCase.name}: ${error.message}`);
      }
    }
    if (outcome.ok) {
      passed += 1;
      console.log(`PASS  ${testCase.name}  (${testCase.view}, ${viewport}${testCase.dark ? ", dark" : ""})`);
    } else {
      console.log(`FAIL  ${testCase.name}  (${testCase.view}, ${viewport}${testCase.dark ? ", dark" : ""})  got: ${JSON.stringify(outcome.value)}${outcome.detail ? ` — ${outcome.detail}` : ""}`);
      for (const error of devtools.errors) console.log(`      console error: ${error}`);
    }
  }

  console.log(`${passed}/${selected.length} cases passed`);
  devtools.close();
  return passed === selected.length ? 0 : 1;
}

main().then((code) => process.exit(code)).catch((error) => {
  console.error(`ui-check: ${error.message}`);
  process.exit(1);
});
