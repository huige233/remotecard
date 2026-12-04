import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { open, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { hideId, privateDir, readJSON, root, writeAtomic } from "./quota.mjs";

export const stateFile = join(privateDir, "layout.json");
const defaultState = { active: false, owned: [], seen: [] };
const unique = list => [...new Set(list)];
export const magpieExe = join(process.env.LOCALAPPDATA || "", "Programs", "magpie", "magpie.exe");

async function state() {
  try { return await readJSON(stateFile); } catch (error) {
    if (error.code === "ENOENT") return { ...defaultState };
    throw error;
  }
}

export async function withFileLock(lockFile, action) {
  let lock;
  for (let tryAt = 0; tryAt < 360; tryAt++) {
    try {
      lock = await open(lockFile, "wx", 0o600);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const age = Date.now() - (await stat(lockFile).catch(() => ({ mtimeMs: Date.now() }))).mtimeMs;
      if (age > 5000) {
        const pid = Number(await readFile(lockFile, "utf8").catch(() => ""));
        let gone = !(pid > 0);
        if (!gone) try { process.kill(pid, 0); } catch (e) { gone = e.code === "ESRCH"; }
        if (gone) await rm(lockFile, { force: true });
      }
      await wait(150);
    }
  }
  if (!lock) throw new Error("另一次卡片布局更新尚未结束");
  try {
    await lock.writeFile(String(process.pid));
    return await action();
  } finally {
    await lock.close();
    await rm(lockFile, { force: true });
  }
}

async function privatePort() {
  const listener = createServer();
  await new Promise((ok, fail) => listener.once("error", fail).listen(0, "127.0.0.1", ok));
  const { port } = listener.address();
  await new Promise((ok, fail) => listener.close(err => err ? fail(err) : ok()));
  return port;
}

// A short-lived, normally authenticated `magpie web` uses the app's own
// arrangement API. It coexists with the serving app and exits after the edit.
// The one-use sign-in and cookie are held in memory.
export async function withSettingsWindow(action) {
  const addr = `127.0.0.1:${await privatePort()}`;
  const base = `http://${addr}`;
  const key = randomBytes(32).toString("hex");
  const child = spawn(magpieExe, ["web", "--addr", addr, "--no-open"], {
    env: { ...process.env, MAGPIE_WEB_KEY: key, MAGPIE_REMOTE_CARD_SETUP: "1" },
    windowsHide: true, stdio: "ignore",
  });
  let launchError;
  child.once("error", err => { launchError = err; });
  const stopped = new Promise(ok => child.once("close", ok));
  try {
    let cookie;
    const deadline = Date.now() + 20_000;
    while (!cookie && Date.now() < deadline) {
      if (launchError) throw launchError;
      if (child.exitCode !== null) throw new Error("Magpie 临时设置窗口提前退出");
      let response;
      try {
        response = await fetch(`${base}/_magpie/sign-in`, {
          method: "POST", redirect: "manual", body: new URLSearchParams({ key, back: "/" }),
          headers: { Origin: base }, signal: AbortSignal.timeout(1800),
        });
      } catch { await wait(180); continue; }
      if (response.status !== 303) throw new Error(`Magpie 临时窗口登录失败（HTTP ${response.status}）`);
      cookie = response.headers.get("set-cookie")?.split(";")[0];
    }
    if (!cookie) throw new Error("Magpie 临时设置窗口启动超时");
    const api = async (path, body) => {
      const response = await fetch(`${base}/api/${path}`, {
        method: body === undefined ? "GET" : "POST", redirect: "error",
        headers: { Cookie: cookie, Origin: base, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(48_000),
      });
      if (!response.ok) throw new Error(`Magpie ${path} 返回 HTTP ${response.status}`);
      return response.json();
    };
    const panelAsset = async path => {
      const url = new URL(path, base);
      if (url.origin !== base || !url.pathname.startsWith("/_magpie/plugin/")) throw new Error("未知的插件资源地址");
      const response = await fetch(url, { headers: { Cookie: cookie }, redirect: "error", signal: AbortSignal.timeout(12_000) });
      if (!response.ok) throw new Error(`Magpie 面板资源返回 HTTP ${response.status}`);
      return response.text();
    };
    return await action(api, panelAsset);
  } finally {
    if (child.pid && child.exitCode === null) child.kill();
    await Promise.race([stopped, wait(1500)]);
  }
}

export function findPanel(panels) {
  return panels.find(p => p.slot === "usage" && p.title === "remotecard" &&
    resolve(p.spec).toLowerCase() === root.toLowerCase());
}

// Only hide new entries. If the user subsequently unhides one, respect that.
// `owned` records only the entries this installation actually hid.
export async function reconcile(rows, mode = "follow") {
  const wanted = unique(rows.map(hideId));
  const current = await state();
  if (mode === "follow" && (!current.active || wanted.every(id => current.seen.includes(id)))) return;
  return withFileLock(join(privateDir, "layout.lock"), async () => {
    const before = await state();
    const removing = mode === "remove";
    if (mode === "follow" && !before.active) return;
    const unseen = wanted.filter(id => !before.seen.includes(id));
    if (mode === "follow" && !unseen.length) return;
    const save = data => writeAtomic(stateFile, JSON.stringify(data) + "\n");
    return withSettingsWindow(async api => {
      if (!removing) {
        const panel = findPanel(await api("plugin-panels"));
        if (!panel) throw new Error("Magpie 尚未注册 remotecard 面板");
      }
      const settings = await api("settings");
      const hidden = settings.usageCardsHidden || [];
      const additions = unseen.filter(id => !hidden.includes(id));
      const owned = unique([...before.owned, ...additions]);
      const next = removing ? hidden.filter(id => !owned.includes(id)) : unique([...hidden, ...additions]);
      // Journal ownership before asking Magpie to commit. A retry can recover a
      // successful write even if this process exited before receiving its reply.
      await save({ ...before, active: !removing, owned });
      if (next.length !== hidden.length) {
        const saved = await api("usage/arrange", { cardsHidden: next });
        const actual = new Set(saved.usageCardsHidden || []);
        if (next.some(id => !actual.has(id)) || (removing && owned.some(id => actual.has(id)))) {
          throw new Error("Magpie 未确认保存卡片布局");
        }
      }
      await save(removing ? defaultState : { active: true, owned, seen: unique([...before.seen, ...wanted]) });
      return { changed: Math.abs(next.length - hidden.length), total: wanted.length };
    });
  });
}
