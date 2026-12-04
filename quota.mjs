import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = dirname(fileURLToPath(import.meta.url));
export const source = "luo-remote";
export const privateDir = join(root, ".state");
const snapshotFile = join(root, "panel", "snapshot.js");
const callback = "globalThis.renderRemoteQuota?.(";
const identitiesCallback = "globalThis.renderRemoteIdentities?.(";
const literal = value => JSON.stringify(value).replace(/[<\u2028\u2029]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
const names = { "5 hours": "5 小时", "7 days": "7 天", "30 days": "30 天", "Image generation": "生图模型", "MCP · Month": "MCP · 本月", Limit: "限额" };
const text = value => String(value ?? "").trim().slice(0, 160);
const formatNumber = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });

export async function readJSON(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

export async function writeAtomic(file, data) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, data, { flag: "wx", mode: 0o600 });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function gatewayInfo(directory) {
  const { addr, pid } = await readJSON(join(directory, "gateway.json"));
  const port = Number(/:(\d+)$/.exec(addr || "")?.[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("没有找到 Magpie 的本机监听端口");
  return { url: `http://127.0.0.1:${port}`, pid: Number(pid) };
}

export const isRemote = q => q.provider === source || q.provider?.startsWith(source + "/");
export const hideId = q => (q.user ? `${q.provider}|${q.user}` : q.provider)
  + (q.balance && !q.windows?.length && !q.plan ? "|balance" : "|plan");

export async function remoteRows(gateway, full = true) {
  const res = await fetch(gateway + "/v1/magpie/quotas" + (full ? "" : "?kept=1"), {
    redirect: "error", signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw Error(`Magpie 额度接口返回 HTTP ${res.status}`);
  const { data } = await res.json();
  if (!Array.isArray(data)) throw Error("Magpie 没有返回额度条目");
  return data.filter(isRemote);
}

// The loopback report follows the models selected for routing. The peer's
// cards endpoint follows the gateway key's actual quota permissions instead.
export async function cardReport(directory, localRows) {
  const { providers } = await readJSON(join(directory, "providers.json"));
  const provider = providers.find(p => p.id === source && p.preset === "remote-magpie");
  if (!provider || provider.off || provider.hidden || !provider.key || !provider.anthropic) {
    return { rows: [], keepKeys: false };
  }
  const fallback = warning => ({ rows: localRows, keepKeys: true, warning });
  // Magpie owns custom transports. Do not silently go around a proxy,
  // pinned certificate or a custom authentication header.
  if (provider.proxy || provider.clientCert || provider.clientKey || provider.serverCA || provider.serverPin ||
      provider.insecureTLS || Object.keys(provider.headers || {}).length || Object.keys(provider.accountProxies || {}).length) {
    return fallback("此连接使用自定义网络设置，仅显示本机 Magpie 提供的额度。");
  }
  try {
    const url = new URL(provider.anthropic);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      return fallback("远端地址格式不受支持，仅显示本机 Magpie 提供的额度。");
    }
    url.pathname = url.pathname.replace(/\/+$/, "") + "/v1/magpie/quotas/cards";
    const response = await fetch(url, {
      headers: { Accept: "application/json", Authorization: "Bearer " + provider.key, "x-api-key": provider.key },
      redirect: "error", signal: AbortSignal.timeout(12_000),
    });
    const keys = localRows.filter(q => q.provider === source + "/~keys");
    if (response.status === 401 || response.status === 403) {
      return { rows: keys, keepKeys: false, warning: `远端拒绝了这把密钥的账号额度查询（HTTP ${response.status}）。` };
    }
    if (!response.ok) return fallback(`远端额度接口返回 HTTP ${response.status}，仅显示本机报告。`);
    const { data } = await response.json();
    if (!Array.isArray(data)) return fallback("远端额度报告格式不符，仅显示本机报告。");
    // Take this peer's own accounts from its response. Forwarded cards
    // must also be present locally so Magpie still decides which paths loop.
    const localIds = new Set(localRows.map(hideId));
    const rows = [];
    for (const card of data) {
      if (!card?.provider || card.provider === "~keys") continue;
      const row = { ...card, provider: source + "/" + card.provider };
      if ((card.from || card.provider.includes("/")) && !localIds.has(hideId(row))) continue;
      rows.push(row);
    }
    return { rows: [...rows, ...keys], keepKeys: true };
  } catch {
    return fallback("暂时读不到远端账号额度，仅显示本机报告。");
  }
}

function accountDetail(q, key) {
  const who = text(q.user);
  if (!who) return "";
  // Gateway and provider credentials only expose a suffix, even when the
  // user asks to identify an account. Some providers already mask the ID.
  if (key || /^(?:sk-|api[_-]?key|bearer\s)/i.test(who) || /^[\w./+=-]{24,}$/.test(who)) {
    const suffix = who.length > 4 && /([a-zA-Z0-9_-]{4})$/.exec(who);
    return suffix ? "…" + suffix[1] : "";
  }
  return who;
}

function reading(w) {
  const span = { name: Object.hasOwn(names, w.name) ? names[w.name] : text(w.name), reset: w.resetsAt || null };
  if (w.unlimited) return { ...span, value: "无限" };
  if (w.text) {
    const display = text(w.display);
    return { ...span, value: !display || display === "Unknown" ? "未知" : display === "Unlimited" ? "无限" : display };
  }
  const unit = w.unit ? " " + text(w.unit) : "";
  if (Number.isFinite(w.balance)) return { ...span, value: formatNumber.format(w.balance) + unit };
  const remaining = Number.isFinite(w.remaining) ? w.remaining : Number.isFinite(w.used) ? 100 - w.used : null;
  const percent = remaining === null ? null : Math.min(100, Math.max(0, remaining));
  let value = percent === null ? text(w.display) || "未知" : "剩余 " + formatNumber.format(percent) + "%";
  if (Number.isFinite(w.amount) && w.limit > 0) {
    value = `${formatNumber.format(Math.max(0, w.limit - w.amount))} / ${formatNumber.format(w.limit)}${unit}`;
  }
  return { ...span, value, percent };
}

// Display order supplies the public labels. Provider and user together
// identify the account across reordering and partial reports.
export function snapshotOf(rows, at = new Date().toISOString()) {
  const groups = new Map();
  for (const q of rows.filter(isRemote)) {
    const path = q.provider === source ? "" : q.provider.slice(source.length + 1);
    const key = path.split("/").at(-1) === "~keys";
    if (!groups.has(path)) {
      const label = key ? "网关密钥" : path === "codex" ? "Codex" : path === "zhipu" ? "Zhipu GLM pro" : path || source;
      groups.set(path, { id: path, name: label, key, accounts: new Map() });
    }
    const group = groups.get(path);
    const who = q.user || (q.kind || q.provider);
    let item = group.accounts.get(who);
    if (!item) {
      item = { id: createHash("sha256").update(q.provider + "\0" + who).digest("hex").slice(0, 20),
        name: `${key ? "密钥" : "账号"} ${group.accounts.size + 1}`, windows: [] };
      const detail = accountDetail(q, key);
      if (detail) item.detail = detail;
      group.accounts.set(who, item);
    }
    if (q.plan) item.plan = text(q.plan);
    if (q.balance) item.balance = text(q.balance);
    if (q.until) item.until = q.until;
    if (q.asOf || q.readAt) item.readAt = q.asOf || q.readAt;
    if (q.asOf) item.cached = true;
    if (q.error || q.readError) item.issue = /expired|sign.?in|unauthori|401|过期|登录/i.test(q.error || q.readError)
      ? "需要重新登录" : "暂时无法读取额度";
    for (const w of q.windows || []) item.windows.push(reading(w));
  }
  return { at, source, groups: [...groups.values()].sort((a, b) => Number(a.key) - Number(b.key))
    .map(g => ({ ...g, accounts: [...g.accounts.values()] })) };
}

export async function publish(snapshot) {
  const identities = {};
  const groups = snapshot.groups.map(group => ({ ...group, accounts: group.accounts.map((account, index) => {
    const { detail, ...publicAccount } = account;
    if (detail) identities[account.id] = detail;
    // Also neutralize display names from a previous version in cached rows.
    publicAccount.name = `${group.key ? "密钥" : "账号"} ${index + 1}`;
    return publicAccount;
  }) }));
  const namesFile = join(root, "panel", "identities.js");
  const existing = await readFile(namesFile, "utf8").catch(e => { if (e.code !== "ENOENT") throw e; return ""; });
  // Kept rows (gateway keys between full reports, or an offline snapshot)
  // have only opaque IDs. Retain known labels only for IDs still present.
  const previous = existing ? parseScript(existing, identitiesCallback) : {};
  for (const group of groups) {
    for (const account of group.accounts) {
      if (!identities[account.id] && previous[account.id]) identities[account.id] = previous[account.id];
    }
  }
  const identityScript = identitiesCallback + literal(identities) + ");\n";
  if (existing !== identityScript) await writeAtomic(namesFile, identityScript);
  await writeAtomic(snapshotFile, callback + literal({ ...snapshot, groups }) + ");\n");
}

function parseScript(script, prefix) {
  const s = script.trim();
  if (!s.startsWith(prefix) || !s.endsWith(");")) throw Error("插件额度快照格式不符");
  return JSON.parse(s.slice(prefix.length, -2));
}

export const parseSnapshot = script => parseScript(script, callback);
export const readSnapshot = async () => parseSnapshot(await readFile(snapshotFile, "utf8"));
