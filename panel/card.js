"use strict";
const sections = document.getElementById("sections");
const fold = document.getElementById("fold");
const showNames = document.getElementById("show-names");
const statusLine = document.getElementById("status");
const openAccounts = new Map(), shownGroups = new Map(), expandedLists = new Set();
const dateFormat = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
const formatDate = v => v && Number.isFinite(Date.parse(v)) ? dateFormat.format(new Date(v)) : "";
let current, lastData = "", loading = false;
let identities = null, loadingNames = false, nameError = "";

function el(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value != null) node.textContent = value;
  return node;
}

function icon(id) {
  const file = { codex: "codex-color", zhipu: "zhipu-color", "~keys": "magpie" }[id.split("/").at(-1)];
  if (!file) return null;
  const img = el("img", "mark" + (file === "magpie" ? " magpie" : ""));
  img.src = "icons/" + file + ".svg";
  img.alt = "";
  return img;
}

function showStatus() {
  const unavailable = current?.warning || (current?.at && Date.now() - Date.parse(current.at) > 3 * 60_000 ? "上次更新于 " + formatDate(current.at) : "");
  const message = nameError || unavailable || (!current?.groups?.length ? (current?.at ? "远端尚未返回额度" : "正在读取远端额度…") : "");
  statusLine.textContent = message;
  statusLine.hidden = !message || sections.hidden;
}

function paintNames() {
  for (const label of sections.querySelectorAll(".who")) {
    const id = label.closest("summary").dataset.focus;
    label.textContent = identities?.[id] || label.dataset.masked;
  }
}

function hideNames() {
  const wasShowing = identities !== null;
  showNames.setAttribute("aria-pressed", "false");
  showNames.textContent = "显示账号";
  identities = null;
  nameError = "";
  if (wasShowing) paintNames();
  showStatus();
}

// Account details are a separate panel asset. A late load after hiding the
// card cannot undo the user's choice.
globalThis.renderRemoteIdentities = names => {
  if (showNames.getAttribute("aria-pressed") !== "true") return;
  identities = names;
  paintNames();
};
function loadNames() {
  if (loadingNames || showNames.getAttribute("aria-pressed") !== "true") return;
  loadingNames = true;
  const script = document.createElement("script");
  script.src = "identities.js?t=" + Date.now();
  script.onload = script.onerror = event => {
    loadingNames = false;
    script.remove();
    if (event.type === "error" && showNames.getAttribute("aria-pressed") === "true") {
      hideNames();
      nameError = "暂时无法显示账号，可再试一次。";
      showStatus();
    }
  };
  document.head.appendChild(script);
}
showNames.onclick = () => {
  if (showNames.getAttribute("aria-pressed") === "true") { hideNames(); return; }
  nameError = "";
  showNames.setAttribute("aria-pressed", "true");
  showNames.textContent = "隐藏账号";
  showStatus();
  loadNames();
};

fold.onclick = () => {
  sections.hidden = !sections.hidden;
  fold.setAttribute("aria-expanded", String(!sections.hidden));
  fold.title = sections.hidden ? "展开远端卡片" : "收起远端卡片";
  showNames.hidden = sections.hidden;
  if (sections.hidden) hideNames();
  showStatus();
};

function meter(w) {
  const box = el("div", "quota");
  const labels = el("div", "quota-labels");
  labels.append(el("span", "", w.name), el("b", "", w.value));
  box.append(labels);
  if (Number.isFinite(w.percent)) {
    const track = el("div", "quota-track");
    track.setAttribute("aria-hidden", "true");
    track.append(el("i"));
    track.firstChild.style.width = w.percent + "%";
    box.append(track);
  }
  const reset = formatDate(w.reset);
  if (reset) box.append(el("div", "quota-reset", reset + (Date.parse(w.reset) <= Date.now() ? " 已到重置时间" : " 重置")));
  return box;
}

function account(a, open, maskedName) {
  const node = el("details", "subscription-account");
  node.open = openAccounts.has(a.id) ? openAccounts.get(a.id) : open;
  node.ontoggle = () => { if (node.isConnected) openAccounts.set(a.id, node.open); };
  const head = el("summary");
  head.dataset.focus = a.id;
  const label = el("span", "who", identities?.[a.id] || maskedName);
  // Even an old snapshot has to open masked, including short aliases and keys.
  label.dataset.masked = maskedName;
  head.append(label, el("span", "plan", a.plan || ""));
  const primary = a.windows.find(w => Number.isFinite(w.percent)) || a.windows[0];
  const brief = a.issue || primary?.value || a.balance || "暂无读数";
  head.append(el("span", "brief", brief));
  head.append(el("i", "chevron"));
  node.append(head);
  if (a.issue) node.append(el("p", "issue", a.issue));
  if (a.windows.length) {
    const meters = el("div", "quota-windows");
    meters.append(...a.windows.map(meter));
    node.append(meters);
  }
  if (a.balance) node.append(el("div", "balance", "余额 " + a.balance));
  if (!a.issue && !a.windows.length && !a.balance) node.append(el("p", "issue", "暂无读数"));
  const when = formatDate(a.readAt), until = formatDate(a.until);
  const note = [when && (a.cached ? "上次成功读取 " : "读取于 ") + when, until && "套餐到期 " + until].filter(Boolean);
  if (note.length) node.append(el("div", "account-read", note.join(" · ")));
  return node;
}

function groupView(group) {
  const block = el("section", "quota-section");
  block.dataset.group = group.id;
  const head = el("button", "section-head");
  head.type = "button";
  head.dataset.focus = "group:" + group.id;
  const mark = icon(group.id);
  if (mark) head.append(mark);
  head.append(el("b", "", group.name), el("span", "count", `${group.accounts.length} 个${group.key ? "密钥" : "账号"}`), el("i", "chevron"));
  const content = el("div"), list = el("div", "accounts");
  const first = group.accounts.find(a => !a.issue && (a.windows.length || a.balance)) || group.accounts[0];
  const visible = expandedLists.has(group.id) ? group.accounts : group.accounts.slice(0, 3);
  list.append(...visible.map((a, i) => account(a, a === first, `${group.key ? "密钥" : "账号"} ${i + 1}`)));
  content.append(list);
  if (group.accounts.length > 3) {
    const more = el("button", "more", expandedLists.has(group.id) ? "收起其余账号" : `显示其余 ${group.accounts.length - 3} 个账号`);
    more.type = "button";
    more.dataset.focus = "list:" + group.id;
    more.setAttribute("aria-expanded", String(expandedLists.has(group.id)));
    more.onclick = () => {
      if (expandedLists.has(group.id)) expandedLists.delete(group.id); else expandedLists.add(group.id);
      draw();
    };
    content.append(more);
  }
  content.hidden = shownGroups.get(group.id) === false;
  head.setAttribute("aria-expanded", String(!content.hidden));
  head.onclick = () => {
    content.hidden = !content.hidden;
    shownGroups.set(group.id, !content.hidden);
    head.setAttribute("aria-expanded", String(!content.hidden));
  };
  block.append(head, content);
  return block;
}

function draw() {
  const focus = document.activeElement?.dataset.focus;
  const scroll = new Map([...sections.children].map(s => [s.dataset.group, s.querySelector(".accounts")?.scrollTop || 0]));
  sections.replaceChildren(...current.groups.map(groupView));
  if (focus) [...sections.querySelectorAll("[data-focus]")].find(n => n.dataset.focus === focus)?.focus({ preventScroll: true });
  for (const section of sections.children) section.querySelector(".accounts").scrollTop = scroll.get(section.dataset.group) || 0;
}

globalThis.renderRemoteQuota = snapshot => {
  if (!snapshot || !Array.isArray(snapshot.groups)) return;
  current = snapshot;
  document.getElementById("source").textContent = snapshot.source;
  const data = JSON.stringify(snapshot.groups);
  if (data !== lastData) { lastData = data; draw(); loadNames(); }
  showStatus();
};

function readLatest() {
  if (loading || document.hidden) return;
  loading = true;
  const script = document.createElement("script");
  script.src = "snapshot.js?t=" + Date.now();
  script.onload = script.onerror = () => { loading = false; script.remove(); showStatus(); };
  document.head.appendChild(script);
}
setInterval(readLatest, 30_000);
window.addEventListener("blur", hideNames);
window.addEventListener("pagehide", hideNames);
document.addEventListener("visibilitychange", () => { if (document.hidden) hideNames(); else readLatest(); });
window.magpie?.onVisibility(seen => { if (seen) readLatest(); else hideNames(); });
