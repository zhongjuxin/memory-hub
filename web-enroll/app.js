const state = {
  authenticated: false,
  label: "",
  role: "",
  state: "",
  isAdmin: false,
  csrf: "",
  sharedUser: "",
  admin: null,
};

const $ = (id) => document.getElementById(id);
const ERROR_TEXT = {
  INVALID_CORE_KEY: "Core User Key 无效，请确认后重试。",
  INVALID_INVITE: "邀请码无效或已被使用。",
  INVITE_EXPIRED: "邀请码已过期，请让 43 重新生成。",
  ENROLLMENT_INVITE_REQUIRED: "新成员需要有效的邀请码。",
  ENROLLMENT_PENDING_TEAM: "登记已完成，等待 43 加入团队。",
  IDENTITY_REVOKED: "该身份已被撤销，请联系 43。",
  TEAM_ADMIN_REQUIRED: "只有 43 可以执行此操作。",
  PROTECTED_MEMBER: "43/51 受保护，不能移除。",
  ALREADY_TEAM_MEMBER: "该成员已经在团队中。",
  ALREADY_ENROLLED_PENDING: "该成员已完成登记，等待加入团队。",
  INVALID_INVITE_LABEL: "该身份不能生成邀请。",
  MISSING_USER_ID: "缺少成员标识。",
  PENDING_MEMBER_NOT_FOUND: "待加入成员不存在。",
  MEMBER_NOT_FOUND: "成员不存在。",
  TOO_MANY_ATTEMPTS: "尝试次数过多，请稍后再试。",
  IDENTITY_SERVICE_UNAVAILABLE: "个人身份服务暂不可用，请稍后重试。",
  CSRF_REQUIRED: "页面已过期，请刷新后重试。",
  ORIGIN_FORBIDDEN: "请求来源不允许。",
  AUTH_REQUIRED: "会话已失效，请重新登记。",
  INTERNAL_ERROR: "服务内部错误，请稍后重试。",
};

function humanError(code, fallback) {
  return ERROR_TEXT[code] || fallback || code || "请求失败";
}

function setText(id, text) {
  const el = $(id);
  if (el) el.textContent = text == null ? "" : String(text);
}

function show(id, visible) {
  const el = $(id);
  if (el) el.classList.toggle("hidden", !visible);
}

function clear(node) {
  while (node && node.firstChild) node.removeChild(node.firstChild);
}

async function api(path, options = {}) {
  const headers = Object.assign({}, options.headers || {});
  if (options.method === "POST") headers["content-type"] = headers["content-type"] || "application/json";
  if (state.csrf && options.method === "POST" && path.indexOf("login") === -1) {
    headers["X-S4-CSRF"] = state.csrf;
  }
  const res = await fetch(path, Object.assign({ credentials: "same-origin" }, options, { headers }));
  const text = await res.text();
  let body = {};
  try { body = text ? JSON.parse(text) : {}; } catch { body = {}; }
  if (!res.ok) {
    const err = new Error(body.message || "REQUEST_FAILED");
    err.status = res.status;
    err.code = body.message || "REQUEST_FAILED";
    throw err;
  }
  return body.data || {};
}

function resetState() {
  state.authenticated = false;
  state.label = "";
  state.role = "";
  state.state = "";
  state.isAdmin = false;
  state.csrf = "";
  state.sharedUser = "";
  state.admin = null;
}

function showLogin(message = "") {
  resetState();
  show("login-view", true);
  show("app-view", false);
  setText("login-error", message);
  const key = $("login-key");
  if (key) key.value = "";
  document.title = "S4 生产身份登记";
}

function hydrate(data) {
  state.authenticated = true;
  state.label = data.label || "";
  state.role = data.role || "";
  state.state = data.state || "active";
  state.isAdmin = Boolean(data.is_admin);
  state.csrf = data.csrf_token || "";
  state.sharedUser = data.shared_user_id || "";
}

function showApp() {
  show("login-view", false);
  show("app-view", true);
  setText("who-label", state.label);
  const badge = $("who-role");
  badge.textContent = state.state === "pending_team" ? "pending" : state.role;
  badge.className = "badge" + (state.role === "member" || state.state === "pending_team" ? " member" : "");
  setText("app-subtitle", "团队 " + "team-s4-43-51-prod" + " · 状态 " + state.state);
  setText("shared-user", state.sharedUser);
  setText("success-text", state.state === "pending_team"
    ? "身份登记已完成，等待 43 将你加入团队。"
    : "身份登记已完成。");
  show("success-card", state.state !== "pending_team");
  show("pending-card", state.state === "pending_team");
  show("admin-section", state.isAdmin);
  if (state.isAdmin) loadAdmin();
  document.title = "S4 登记 - " + state.label;
}

async function loadIdentities() {
  try {
    const data = await api("api/identities");
    const select = $("login-label");
    const current = select.value;
    clear(select);
    for (const id of data.identities || []) {
      const opt = document.createElement("option");
      opt.value = id.label;
      opt.textContent = id.label + (id.role === "admin" ? "（admin）" : "");
      select.appendChild(opt);
    }
    if (!select.options.length) {
      for (const label of ["43", "51"]) {
        const opt = document.createElement("option");
        opt.value = label;
        opt.textContent = label;
        select.appendChild(opt);
      }
    }
    if ([...select.options].some((o) => o.value === current)) select.value = current;
  } catch {
    // Keep the static 43/51 fallback if the identity list is unavailable.
  }
}

async function loadSession() {
  try {
    const data = await api("api/session");
    if (!data.authenticated) {
      showLogin("");
      return;
    }
    hydrate(data);
    showApp();
  } catch {
    showLogin("无法连接登记入口，请稍后重试。");
  }
}

function renderMembers(admin) {
  const list = $("member-list");
  clear(list);
  for (const m of admin.members || []) {
    const row = document.createElement("div");
    row.className = "member-row";
    const main = document.createElement("div");
    main.className = "member-main";
    const name = document.createElement("span");
    name.className = "member-name";
    name.textContent = m.display_name || m.user_id;
    const uid = document.createElement("span");
    uid.className = "member-id";
    uid.textContent = m.user_id;
    main.appendChild(name);
    main.appendChild(uid);
    const right = document.createElement("div");
    right.className = "member-actions";
    const badge = document.createElement("span");
    badge.className = "badge" + (m.role === "member" ? " member" : "");
    badge.textContent = m.role;
    right.appendChild(badge);
    if (m.user_id !== "shared-user-43-prod" && m.user_id !== "shared-user-51-prod") {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "danger";
      btn.textContent = "移除";
      btn.addEventListener("click", () => removeMember(m.user_id));
      right.appendChild(btn);
    } else {
      const p = document.createElement("span");
      p.className = "muted";
      p.textContent = "受保护";
      right.appendChild(p);
    }
    row.appendChild(main);
    row.appendChild(right);
    list.appendChild(row);
  }
  if (!(admin.members || []).length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "暂无成员。";
    list.appendChild(empty);
  }
}

function renderPending(admin) {
  const list = $("pending-list");
  clear(list);
  for (const p of admin.pending || []) {
    const row = document.createElement("div");
    row.className = "member-row";
    const main = document.createElement("div");
    main.className = "member-main";
    const name = document.createElement("span");
    name.className = "member-name";
    name.textContent = "已登记待加入：" + (p.label || p.shared_user_id);
    const uid = document.createElement("span");
    uid.className = "member-id";
    uid.textContent = p.shared_user_id;
    main.appendChild(name);
    main.appendChild(uid);
    const right = document.createElement("div");
    right.className = "member-actions";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "加入团队";
    btn.addEventListener("click", () => addMember(p.shared_user_id));
    right.appendChild(btn);
    row.appendChild(main);
    row.appendChild(right);
    list.appendChild(row);
  }
  if (!(admin.pending || []).length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "暂无待加入成员。";
    list.appendChild(empty);
  }
}

function renderInvites(admin) {
  const list = $("invite-list");
  clear(list);
  for (const inv of admin.invites || []) {
    const row = document.createElement("div");
    row.className = "invite-row";
    const text = document.createElement("span");
    text.textContent = inv.label + " · " + inv.status + " · 到期 " + inv.expires_at;
    row.appendChild(text);
    list.appendChild(row);
  }
  if (!(admin.invites || []).length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "暂无有效邀请。";
    list.appendChild(empty);
  }
}

function renderAdmin() {
  const admin = state.admin;
  if (!admin) return;
  renderMembers(admin);
  renderPending(admin);
  renderInvites(admin);
  const select = $("invite-label");
  clear(select);
  for (const label of admin.candidates || []) {
    const opt = document.createElement("option");
    opt.value = label;
    opt.textContent = label;
    select.appendChild(opt);
  }
}

async function loadAdmin() {
  try {
    state.admin = await api("api/admin");
    renderAdmin();
  } catch (err) {
    if (err.status === 401) return showLogin("会话已失效，请重新登记。");
    setText("admin-message", humanError(err.code, err.message));
  }
}

function adminMessage(text, bad = false) {
  const el = $("admin-message");
  el.textContent = text;
  el.className = "result " + (bad ? "bad" : "ok");
}

async function inviteMember(event) {
  event.preventDefault();
  const label = $("invite-label").value;
  if (!label) return;
  try {
    const data = await api("api/admin/invite", {
      method: "POST",
      body: JSON.stringify({ label }),
    });
    const box = $("invite-result");
    clear(box);
    const line1 = document.createElement("div");
    line1.textContent = "一次性邀请（只显示这一次）：";
    const code = document.createElement("code");
    code.textContent = data.invite_code;
    const line2 = document.createElement("div");
    line2.textContent = "邀请链接：";
    const url = document.createElement("code");
    url.textContent = location.origin + data.invite_url;
    box.appendChild(line1);
    box.appendChild(code);
    box.appendChild(line2);
    box.appendChild(url);
    adminMessage("邀请已生成，请私下发给对方。");
    await loadAdmin();
  } catch (err) {
    if (err.status === 401) return showLogin("会话已失效，请重新登记。");
    adminMessage(humanError(err.code, err.message), true);
  }
}

async function addMember(sharedUser) {
  try {
    state.admin = await api("api/admin/add", {
      method: "POST",
      body: JSON.stringify({ shared_user_id: sharedUser }),
    });
    renderAdmin();
    adminMessage("已加入团队。");
  } catch (err) {
    if (err.status === 401) return showLogin("会话已失效，请重新登记。");
    adminMessage(humanError(err.code, err.message), true);
  }
}

async function removeMember(sharedUser) {
  try {
    state.admin = await api("api/admin/remove", {
      method: "POST",
      body: JSON.stringify({ shared_user_id: sharedUser }),
    });
    renderAdmin();
    adminMessage("已移除成员，身份和会话已撤销。");
  } catch (err) {
    if (err.status === 401) return showLogin("会话已失效，请重新登记。");
    adminMessage(humanError(err.code, err.message), true);
  }
}

async function logout() {
  try {
    await api("api/logout", { method: "POST", body: "{}" });
  } catch {}
  showLogin("已退出。");
}

function init() {
  const params = new URLSearchParams(location.search);
  const invite = params.get("invite");
  if (invite) {
    $("login-invite").value = invite;
    setText("login-error", "已填入邀请码，请输入自己的 Core User Key。");
  }

  $("login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const label = $("login-label").value;
    const inviteValue = $("login-invite").value.trim();
    const keyInput = $("login-key");
    const userKey = keyInput.value;
    keyInput.value = "";
    setText("login-error", "");
    if (!userKey) {
      setText("login-error", "请输入 Core User Key。");
      return;
    }
    const button = event.target.querySelector("button[type=submit]");
    button.disabled = true;
    try {
      const payload = inviteValue
        ? { invite: inviteValue, user_key: userKey }
        : { label, user_key: userKey };
      const data = await api("api/login", { method: "POST", body: JSON.stringify(payload) });
      hydrate(data);
      showApp();
    } catch (err) {
      setText("login-error", humanError(err.code, err.message));
    } finally {
      button.disabled = false;
    }
  });

  $("logout").addEventListener("click", logout);
  $("invite-form").addEventListener("submit", inviteMember);
  loadIdentities();
  loadSession();
}

init();
