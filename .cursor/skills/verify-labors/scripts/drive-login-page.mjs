// Drive the real /login page in the Chrome process launch.sh started.
// Reads the dev-server log for the masked [sms] line. Does not print the code
// into result.json.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const args = process.argv.slice(2);
function option(name) {
  const index = args.indexOf(name);
  if (index === -1 || args[index + 1] === undefined) {
    throw new Error(`missing ${name}`);
  }
  return args[index + 1];
}

const stateDir = option("--state");
const outDir = option("--out");
const phone = option("--phone");
await mkdir(outDir, { recursive: true });

const base = `http://127.0.0.1:${(await readFile(path.join(stateDir, "port"), "utf8")).trim()}`;
const cdpPort = (await readFile(path.join(stateDir, "cdp-port"), "utf8")).trim();
const devLog = path.join(stateDir, "dev.log");
const suffix = phone.replace(/\s+/g, "").slice(-3);

function connect() {
  return new Promise((resolve, reject) => {
    const pending = new Map();
    let seq = 0;
    fetch(`http://127.0.0.1:${cdpPort}/json/version`)
      .then((response) => response.json())
      .then((version) => {
        const browser = new WebSocket(version.webSocketDebuggerUrl);
        browser.addEventListener("message", (event) => {
          const message = JSON.parse(event.data);
          if (!message.id || !pending.has(message.id)) return;
          const { resolve: ok, reject: fail } = pending.get(message.id);
          pending.delete(message.id);
          if (message.error) fail(new Error(JSON.stringify(message.error)));
          else ok(message.result);
        });
        browser.addEventListener("error", () => reject(new Error("cdp socket failed")));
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
          resolve({ browser, call });
        });
      })
      .catch(reject);
  });
}

async function readSnap(call, sessionId) {
  const result = await call(
    "Runtime.evaluate",
    {
      expression: `({
        href: location.href,
        title: document.title,
        h1: document.querySelector("h1")?.textContent ?? "",
        h2: document.querySelector("h2")?.textContent ?? "",
        text: document.body?.innerText ?? "",
        cookie: document.cookie
      })`,
      returnByValue: true,
    },
    sessionId,
  );
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}

async function shot(call, sessionId, name) {
  const snap = await readSnap(call, sessionId);
  const image = await call("Page.captureScreenshot", { format: "png" }, sessionId);
  const file = path.join(outDir, name);
  await writeFile(file, Buffer.from(image.data, "base64"));
  await writeFile(path.join(outDir, `${name}.json`), JSON.stringify(snap, null, 2));
  return snap;
}

async function waitFor(call, sessionId, label, pred, timeout = 12000) {
  const start = Date.now();
  let last = "";
  while (Date.now() - start < timeout) {
    try {
      const snap = await readSnap(call, sessionId);
      last = `${snap.href} ${snap.h1} ${snap.h2} ${snap.text.slice(0, 180).replaceAll("\n", " | ")}`;
      if (pred(snap)) return snap;
    } catch (error) {
      last = String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`timeout ${label}: ${last}`);
}

async function evalOk(call, sessionId, expression) {
  const result = await call(
    "Runtime.evaluate",
    { expression, returnByValue: true },
    sessionId,
  );
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}

async function fill(call, sessionId, selector, value) {
  const status = await evalOk(
    call,
    sessionId,
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return "missing";
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return "ok";
    })()`,
  );
  if (status !== "ok") throw new Error(`fill ${selector} -> ${status}`);
}

async function clickButton(call, sessionId, text) {
  const status = await evalOk(
    call,
    sessionId,
    `(() => {
      const button = [...document.querySelectorAll("button")].find(
        (node) => node.textContent.trim() === ${JSON.stringify(text)},
      );
      if (!button) return "missing";
      button.click();
      return "ok";
    })()`,
  );
  if (status !== "ok") throw new Error(`click ${JSON.stringify(text)} -> ${status}`);
}

async function smsLines() {
  const text = await readFile(devLog, "utf8");
  return text.split("\n").filter((line) => line.includes("[sms]"));
}

async function waitSms(previousCount) {
  const start = Date.now();
  while (Date.now() - start < 8000) {
    const lines = await smsLines();
    const fresh = lines.slice(previousCount).filter((line) => line.includes(suffix));
    if (fresh.length > 0) return fresh.at(-1);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`no [sms] line containing ${suffix}`);
}

const session = await connect();
const { browser, call } = session;
try {
  const { targetId } = await call("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true });
  await call("Page.enable", {}, sessionId);
  await call("Network.enable", {}, sessionId);
  await call(
    "Emulation.setDeviceMetricsOverride",
    { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false },
    sessionId,
  );
  await call("Network.clearBrowserCookies", {}, sessionId);
  await call("Page.navigate", { url: `${base}/login` }, sessionId);
  await waitFor(call, sessionId, "login", (snap) => snap.h1 === "Log in");
  await new Promise((resolve) => setTimeout(resolve, 400));
  const opened = await shot(call, sessionId, "01-login-phone.png");

  const before = (await smsLines()).length;
  await fill(call, sessionId, 'input[name="phone"]', phone);
  await clickButton(call, sessionId, "Send code");
  await waitFor(
    call,
    sessionId,
    "code",
    (snap) => snap.text.includes("Enter the 6-digit code sent to") && snap.text.includes(phone),
  );
  const codeStep = await shot(call, sessionId, "02-code-step.png");
  const smsLine = await waitSms(before);
  const digits = phone.replace(/\s+/g, "");
  if (smsLine.includes(digits) || !smsLine.includes(`[sms] ${"*".repeat(9)}${suffix} `)) {
    throw new Error(`sms line is not masked to the last 3 digits: ${smsLine}`);
  }
  const codeMatch = smsLine.match(/(\d{6})\s*$/);
  if (!codeMatch) throw new Error(`sms line has no 6-digit code: ${smsLine}`);
  await writeFile(path.join(outDir, "sms.txt"), `${smsLine}\n`);

  await fill(call, sessionId, 'input[name="code"]', "000000");
  await clickButton(call, sessionId, "Log in");
  await waitFor(call, sessionId, "wrong", (snap) => snap.text.includes("That code is incorrect"));
  const wrong = await shot(call, sessionId, "03-wrong-code.png");

  await fill(call, sessionId, 'input[name="code"]', codeMatch[1]);
  await clickButton(call, sessionId, "Log in");
  await waitFor(call, sessionId, "role", (snap) => snap.h2 === "Choose your role");
  const role = await shot(call, sessionId, "04-role-choice.png");

  await clickButton(call, sessionId, "Worker — grab and complete jobs");
  await waitFor(
    call,
    sessionId,
    "home",
    (snap) => snap.href.replace(/\/$/, "") === base && snap.text.includes("What's next?"),
  );
  const home = await shot(call, sessionId, "05-home.png");
  const { cookies } = await call("Network.getCookies", { urls: [`${base}/`] }, sessionId);
  const sessionCookie = (cookies ?? []).find((cookie) => cookie.name === "labors_session");
  if (!sessionCookie) throw new Error("labors_session cookie missing after login");
  await writeFile(
    path.join(outDir, "cookie.json"),
    JSON.stringify(
      {
        name: sessionCookie.name,
        httpOnly: sessionCookie.httpOnly,
        secure: sessionCookie.secure,
        sameSite: sessionCookie.sameSite,
        path: sessionCookie.path,
      },
      null,
      2,
    ),
  );

  await evalOk(
    call,
    sessionId,
    `(() => {
      const form = document.createElement("form");
      form.method = "post";
      form.action = "/logout";
      document.body.appendChild(form);
      form.submit();
      return "ok";
    })()`,
  );
  await waitFor(
    call,
    sessionId,
    "logout",
    (snap) => snap.h1 === "Log in" && snap.href.includes("/login"),
  );
  const loggedOut = await shot(call, sessionId, "06-after-logout.png");
  const after = await call("Network.getCookies", { urls: [`${base}/`] }, sessionId);
  const still = (after.cookies ?? []).find((cookie) => cookie.name === "labors_session" && cookie.value);
  if (still) throw new Error("labors_session still present after logout");

  const result = {
    opened: { href: opened.href, h1: opened.h1 },
    codeStep: { href: codeStep.href, textHasPhone: codeStep.text.includes(phone) },
    wrong: { textHasError: wrong.text.includes("That code is incorrect") },
    role: { h2: role.h2 },
    home: { href: home.href },
    loggedOut: { href: loggedOut.href, h1: loggedOut.h1 },
    cookie: {
      httpOnly: sessionCookie.httpOnly,
      secure: sessionCookie.secure,
      sameSite: sessionCookie.sameSite,
    },
    documentCookieEmpty: home.cookie === "",
  };
  await writeFile(path.join(outDir, "result.json"), JSON.stringify(result, null, 2));
  process.stdout.write(`${JSON.stringify(result)}\n`);
} finally {
  browser.close();
}
