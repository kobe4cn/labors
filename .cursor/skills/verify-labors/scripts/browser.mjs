#!/usr/bin/env node
// Headless Chrome via the DevTools protocol. Uses the google-chrome process
// launch.sh started. No Playwright dependency.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const args = process.argv.slice(2);

function option(name) {
  const index = args.indexOf(name);
  if (index === -1 || args[index + 1] === undefined) {
    throw new Error(`missing ${name}`);
  }
  return args[index + 1];
}

function optional(name) {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  return args[index + 1];
}

const flagsWithValues = new Set([
  "--state",
  "--name",
  "--url",
  "--path",
  "--out",
  "--user",
  "--lang",
  "--expect-h1",
  "--text",
  "--wait",
]);
let command;
for (let index = 0; index < args.length; index += 1) {
  if (flagsWithValues.has(args[index])) {
    index += 1;
    continue;
  }
  if (!args[index].startsWith("-")) {
    command = args[index];
    break;
  }
}
if (command === undefined) {
  throw new Error(
    "usage: browser.mjs --state DIR open|read|screenshot|submit-dev-session|click-text",
  );
}

const stateDir = option("--state");
const cdpPort = (await readFile(path.join(stateDir, "cdp-port"), "utf8")).trim();
const pagesPath = path.join(stateDir, "pages.json");

async function loadPages() {
  try {
    return JSON.parse(await readFile(pagesPath, "utf8"));
  } catch {
    return {};
  }
}

async function savePages(pages) {
  await writeFile(pagesPath, JSON.stringify(pages, null, 2));
}

function connect() {
  return new Promise((resolve, reject) => {
    const pending = new Map();
    const waiters = [];
    let seq = 0;
    fetch(`http://127.0.0.1:${cdpPort}/json/version`)
      .then((response) => response.json())
      .then((version) => {
        const browser = new WebSocket(version.webSocketDebuggerUrl);
        browser.addEventListener("message", (event) => {
          const message = JSON.parse(event.data);
          if (message.id && pending.has(message.id)) {
            const { resolve: ok, reject: fail } = pending.get(message.id);
            pending.delete(message.id);
            if (message.error) fail(new Error(JSON.stringify(message.error)));
            else ok(message.result);
            return;
          }
          if (message.method) {
            for (let i = 0; i < waiters.length; i += 1) {
              const waiter = waiters[i];
              if (
                waiter.method === message.method &&
                (waiter.sessionId === undefined ||
                  waiter.sessionId === message.sessionId)
              ) {
                waiters.splice(i, 1);
                waiter.resolve(message.params);
                break;
              }
            }
          }
        });
        browser.addEventListener("error", () => {
          reject(new Error("Chrome DevTools socket failed"));
        });
        browser.addEventListener("open", () => {
          function call(method, params = {}, sessionId) {
            const id = ++seq;
            return new Promise((ok, fail) => {
              pending.set(id, { resolve: ok, reject: fail });
              const payload = { id, method, params };
              if (sessionId !== undefined) payload.sessionId = sessionId;
              browser.send(JSON.stringify(payload));
            });
          }
          function waitEvent(method, sessionId) {
            return new Promise((ok) => {
              waiters.push({ method, sessionId, resolve: ok });
            });
          }
          resolve({ browser, call, waitEvent });
        });
      })
      .catch(reject);
  });
}

const READ_EXPRESSION = `({
  title: document.title,
  lang: document.documentElement.lang,
  h1: document.querySelector("h1")?.textContent ?? "",
  h2: document.querySelector("h2")?.textContent ?? "",
  text: document.body?.innerText ?? "",
  user: document.querySelector("#dev-user")?.value ?? "",
  langSelect: document.querySelector("#dev-lang")?.value ?? "",
  links: [...document.querySelectorAll("a")].map((a) => a.textContent.trim()).filter(Boolean)
})`;

async function attach(call, targetId) {
  const { sessionId } = await call("Target.attachToTarget", {
    targetId,
    flatten: true,
  });
  await call("Page.enable", {}, sessionId);
  await call(
    "Emulation.setDeviceMetricsOverride",
    { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false },
    sessionId,
  );
  return sessionId;
}

async function detach(call, sessionId) {
  await call("Target.detachFromTarget", { sessionId }).catch(() => {});
}

async function readPage(call, sessionId) {
  const result = await call(
    "Runtime.evaluate",
    { expression: READ_EXPRESSION, returnByValue: true },
    sessionId,
  );
  if (result.exceptionDetails) {
    throw new Error(JSON.stringify(result.exceptionDetails));
  }
  return result.result.value;
}

async function screenshot(call, sessionId, file) {
  const shot = await call(
    "Page.captureScreenshot",
    { format: "png" },
    sessionId,
  );
  await writeFile(file, Buffer.from(shot.data, "base64"));
}

const session = await connect();
const { browser, call, waitEvent } = session;

try {
  if (command === "open") {
    const name = option("--name");
    const url = option("--url");
    const pages = await loadPages();
    if (pages[name]?.targetId) {
      await call("Target.closeTarget", { targetId: pages[name].targetId }).catch(
        () => {},
      );
    }
    const { targetId } = await call("Target.createTarget", { url: "about:blank" });
    const sessionId = await attach(call, targetId);
    // Cookie clearing is a page-session command in this Chrome. It is not on the browser socket.
    await call("Network.enable", {}, sessionId);
    await call("Network.clearBrowserCookies", {}, sessionId);
    const loaded = waitEvent("Page.loadEventFired", sessionId);
    await call("Page.navigate", { url }, sessionId);
    await Promise.race([
      loaded,
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error(`timed out loading ${url}`)), 15000);
      }),
    ]);
    pages[name] = { targetId };
    await savePages(pages);
    const snapshot = await readPage(call, sessionId);
    await detach(call, sessionId);
    process.stdout.write(`${JSON.stringify(snapshot)}\n`);
  } else if (command === "read" || command === "screenshot") {
    const name = option("--name");
    const pages = await loadPages();
    const targetId = pages[name]?.targetId;
    if (!targetId) throw new Error(`no Chrome target named ${name}`);
    const sessionId = await attach(call, targetId);
    if (command === "read") {
      const snapshot = await readPage(call, sessionId);
      const out = optional("--out");
      if (out) await writeFile(out, JSON.stringify(snapshot, null, 2));
      process.stdout.write(`${JSON.stringify(snapshot)}\n`);
    } else {
      await screenshot(call, sessionId, option("--path"));
    }
    await detach(call, sessionId);
  } else if (command === "submit-dev-session") {
    const name = option("--name");
    const userId = option("--user");
    const lang = option("--lang");
    const expectH1 = option("--expect-h1");
    const pages = await loadPages();
    const targetId = pages[name]?.targetId;
    if (!targetId) throw new Error(`no Chrome target named ${name}`);
    const sessionId = await attach(call, targetId);
    const loaded = waitEvent("Page.loadEventFired", sessionId);
    const clicked = await call(
      "Runtime.evaluate",
      {
        expression: `(() => {
          const user = document.querySelector("#dev-user");
          const lang = document.querySelector("#dev-lang");
          if (!user || !lang) throw new Error("dev switcher is missing");
          user.value = ${JSON.stringify(userId)};
          lang.value = ${JSON.stringify(lang)};
          const button = document.querySelector('form[action="/dev/session"] button[type="submit"]');
          if (!button) throw new Error("Switch button is missing");
          button.click();
          return "clicked";
        })()`,
        returnByValue: true,
      },
      sessionId,
    );
    if (clicked.exceptionDetails) {
      throw new Error(JSON.stringify(clicked.exceptionDetails));
    }
    const expectLiteral = JSON.stringify(expectH1);
    let snapshot;
    try {
      // Client-side navigation stays on this target. A native form POST
      // (before hydration) navigates the document and rejects this evaluate.
      const polled = await call(
        "Runtime.evaluate",
        {
          expression: `new Promise((resolve, reject) => {
            const start = Date.now();
            const tick = () => {
              const h1 = document.querySelector("h1")?.textContent ?? "";
              if (h1 === ${expectLiteral}) resolve(true);
              else if (Date.now() - start > 8000) reject(new Error("h1 stayed " + h1));
              else setTimeout(tick, 50);
            };
            tick();
          })`,
          awaitPromise: true,
          returnByValue: true,
        },
        sessionId,
      );
      if (polled.exceptionDetails) {
        throw new Error(JSON.stringify(polled.exceptionDetails));
      }
      snapshot = await readPage(call, sessionId);
    } catch (error) {
      await Promise.race([
        loaded,
        new Promise((_, reject) => {
          setTimeout(() => reject(error), 8000);
        }),
      ]);
      snapshot = await readPage(call, sessionId);
    }
    if (snapshot.h1 !== expectH1) {
      throw new Error(
        `expected h1 ${expectH1} after submit, got ${JSON.stringify(snapshot.h1)}`,
      );
    }
    const out = optional("--out");
    if (out) await writeFile(out, JSON.stringify(snapshot, null, 2));
    process.stdout.write(`${JSON.stringify(snapshot)}\n`);
    await detach(call, sessionId);
  } else if (command === "click-text") {
    const name = option("--name");
    const text = option("--text");
    const wait = option("--wait");
    const pages = await loadPages();
    const targetId = pages[name]?.targetId;
    if (!targetId) throw new Error(`no Chrome target named ${name}`);
    const sessionId = await attach(call, targetId);
    const result = await call(
      "Runtime.evaluate",
      {
        expression: `new Promise((resolve, reject) => {
          const start = Date.now();
          const wanted = ${JSON.stringify(text)};
          const needle = ${JSON.stringify(wait)};
          const tick = () => {
            const dialog = [...document.querySelectorAll("dialog")].find(
              (node) => node.open && node.textContent.includes(needle),
            );
            if (dialog) {
              resolve({
                h2: dialog.querySelector("h2")?.textContent ?? "",
                text: dialog.innerText,
              });
              return;
            }
            if (Date.now() - start > 10000) {
              reject(new Error("timed out waiting for " + needle));
              return;
            }
            const button = [...document.querySelectorAll("button")].find(
              (node) => node.textContent.trim() === wanted,
            );
            if (button) button.click();
            setTimeout(tick, 100);
          };
          tick();
        })`,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId,
    );
    if (result.exceptionDetails) {
      throw new Error(JSON.stringify(result.exceptionDetails));
    }
    const out = optional("--out");
    if (out) await writeFile(out, JSON.stringify(result.result.value, null, 2));
    process.stdout.write(`${JSON.stringify(result.result.value)}\n`);
    await detach(call, sessionId);
  } else {
    throw new Error(`unknown command ${command}`);
  }
} finally {
  browser.close();
}
