import { execFile } from "node:child_process";
import { mkdir, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { findPanel, magpieExe, reconcile, stateFile, withFileLock, withSettingsWindow } from "./layout.mjs";
import { cardReport, gatewayInfo, hideId, isRemote, parseSnapshot, privateDir, publish, readJSON, remoteRows, root, snapshotOf, writeAtomic } from "./quota.mjs";

const installed = join(process.env.LOCALAPPDATA, "MagpieAddons", "panels", "remotecard");
const files = ["package.json", "README.md", "manage.mjs", "host.mjs", "quota.mjs", "layout.mjs",
  "panel/index.html", "panel/card.js", "panel/card.css",
  "panel/icons/magpie.svg", "panel/icons/codex-color.svg", "panel/icons/zhipu-color.svg", "panel/icons/LICENSE"];
const run = promisify(execFile);
const opts = { windowsHide: true, timeout: 90_000, maxBuffer: 12 << 20, env: { ...process.env, MAGPIE_REMOTE_CARD_SETUP: "1" } };
const same = (a, b) => !!a && !!b && resolve(a).toLowerCase() === resolve(b).toLowerCase();
const mag = async args => (await run(magpieExe, args, opts)).stdout;
const plugins = async () => JSON.parse(await mag(["plugin", "list", "--json"]));

async function copyPackage() {
  const old = await readJSON(join(installed, "package.json")).catch(e => { if (e.code !== "ENOENT") throw e; });
  if (old && old.name !== "remotecard") throw Error("插件路径已经属于其他包");
  for (const name of files) {
    const dest = join(installed, name);
    const prev = await readFile(dest).catch(e => { if (e.code !== "ENOENT") throw e; });
    const next = await readFile(join(root, name));
    if (prev?.equals(next)) continue;
    await mkdir(dirname(dest), { recursive: true });
    await writeAtomic(dest, next);
  }
}

// The panel must actually be served, with its snapshot, before any original
// card is collapsed. Restoring the layout touches only this plugin's journal.
async function verifyView(directory, checkLayout) {
  const registry = await plugins();
  if ((registry.providers || []).some(p => p.id === "remotecard" || same(p.spec, root))) throw Error("remotecard 注册成了供应商");
  return withSettingsWindow(async (api, asset) => {
    const panel = findPanel(await api("plugin-panels"));
    if (!panel) throw Error("未找到启用的 remotecard 概览面板");
    const file = name => panel.url.replace(/[^/]+$/, name);
    const [html, script, style, snapText, rows, settings] = await Promise.all([
      asset(panel.url), asset(file("card.js")), asset(file("card.css")), asset(file("snapshot.js")), api("usage/quotas"), api("settings"),
    ]);
    if (!html.includes('id="sections"') || !script.includes("renderRemoteQuota") || !style.includes(".quota-track")) throw Error("插件页面或额度条样式未加载");
    const snapshot = parseSnapshot(snapText);
    const remote = rows.filter(isRemote);
    const report = await cardReport(directory, remote);
    const reference = snapshotOf(report.rows);
    if (!snapshot.at) throw Error("插件尚未读取到额度");
    if ((report.warning || "") !== (snapshot.warning || "")) throw Error("远端连接状态已改变，请等待面板刷新");
    const ids = groups => groups.flatMap(g => g.accounts.map(a => g.id + "|" + a.id)).sort();
    if (JSON.stringify(ids(reference.groups)) !== JSON.stringify(ids(snapshot.groups))) throw Error("插件账号列表与远端账号、本机密钥报告不符");
    const hidden = new Set(settings.usageCardsHidden || []);
    const visible = remote.map(hideId).filter(id => !hidden.has(id));
    if (checkLayout) {
      const layout = await readJSON(stateFile);
      if (!layout.active || visible.some(id => !layout.seen.includes(id))) throw Error("远端原卡布局尚未同步");
    }
    return { panel: panel.title, slot: panel.slot, groups: Object.fromEntries(snapshot.groups.map(g => [g.id, g.accounts.length])),
      localCodexVisible: rows.filter(q => q.provider === "codex" && !hidden.has(hideId(q))).length,
      originalRemoteRowsVisible: visible.length, newProviders: 0, ...(report.warning && { warning: report.warning }) };
  });
}

async function manage(command) {
  if (!["install", "check", "remove"].includes(command)) throw Error("用法：node manage.mjs install | check | remove");
  if (!same(root, installed)) {
    if (command === "install") await copyPackage();
    // A package added directly by folder is already its own installation.
    const reg = await plugins();
    if (!(reg.plugins || []).some(p => same(p.spec, root))) {
      const child = await run(process.execPath, [join(installed, "manage.mjs"), command], opts);
      process.stdout.write(child.stdout);
      return;
    }
  }
  const reg = await plugins();
  const entry = (reg.plugins || []).find(p => same(p.spec, root));
  await mkdir(privateDir, { recursive: true });
  if (command === "remove") {
    if (entry) await mag(["plugin", "rm", root]);
    const layout = await reconcile([], "remove");
    console.log(`已移除 remotecard，恢复 ${layout.changed} 个原先可见的额度条目。`);
    return;
  }
  const directory = /^files:\s*(.+?)\s*$/mi.exec(await mag(["data"]))?.[1];
  if (!directory) throw Error("找不到 Magpie 数据目录");
  if (command === "check") {
    console.log(JSON.stringify(await verifyView(directory, true)));
    return;
  }
  const gateway = await gatewayInfo(directory);
  const configTime = (await stat(join(directory, "providers.json"))).mtimeMs;
  const rows = await remoteRows(gateway.url);
  const report = await cardReport(directory, rows);
  const snapshot = snapshotOf(report.rows);
  await withFileLock(join(privateDir, "read.lock"), () => publish({ ...snapshot, configTime, keysCheckedAt: snapshot.at, warning: report.warning }));
  const previouslyActive = (await readJSON(stateFile).catch(e => { if (e.code !== "ENOENT") throw e; }))?.active;
  try {
    if (!entry) await mag(["plugin", "add", root]);
    else if (entry.off) await mag(["plugin", "on", root]);
    await verifyView(directory, false);
    const layout = await reconcile(rows, "enable");
    console.log(`已启用 remotecard。远端 ${report.rows.length} 条额度，本次收起 ${layout.changed} 条。`);
  } catch (error) {
    if (!previouslyActive && (!entry || entry.off)) {
      const after = await plugins();
      if (after.plugins?.some(p => same(p.spec, root))) await mag(["plugin", entry ? "off" : "rm", root]);
      await reconcile([], "remove");
    }
    throw error;
  }
}

manage(process.argv[2]).catch(e => { console.error(e.stderr?.trim() || e.message); process.exitCode = 1; });
