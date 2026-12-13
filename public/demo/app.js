// Dev demo client. Your real frontend sends `Authorization: Bearer <user JWT>` instead of X-Dev-User-Id.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const safeUrl = (u) => (/^https:\/\//.test(u ?? "") ? esc(u) : "");

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { "content-type": "application/json", "x-dev-user-id": $("uid").value.trim() },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.message || data.error || res.statusText), { code: data.error });
  return data;
}
const msg = (el, text, ok) => { el.className = "msg " + (ok ? "ok" : "err"); el.textContent = text; };
const clear = (el) => { el.className = "msg"; el.textContent = ""; };
function show(...ids) { for (const s of ["stepStart", "stepVerify", "stepLinked"]) $(s).classList.toggle("hidden", !ids.includes(s)); }

let pollTimer;
async function refreshState() {
  clearTimeout(pollTimer);
  const st = await api("GET", "/v1/me/psn");
  if (st.state === "linked") { show("stepLinked"); renderMe(st); loadProfile(); }
  else if (st.state === "pending") renderPending(st);
  else show("stepStart");
}

function renderPending(p) {
  show("stepStart", "stepVerify");
  $("code").textContent = p.code;
  $("onlineId").value = p.onlineId;
  $("expires").textContent = " Code expires " + new Date(p.expiresAt).toLocaleTimeString();
  if (p.instructions) $("instructions").innerHTML = p.instructions.map((i) => `<li>${esc(i)}</li>`).join("");
}

function renderMe(st) {
  $("btnVis").textContent = st.visibility === "public" ? "Make private" : "Make public";
  $("btnVis").dataset.next = st.visibility === "public" ? "private" : "public";
  const el = $("privacy");
  if (st.privacy.fixes.length) {
    el.classList.remove("hidden");
    el.innerHTML = "Some stats are hidden by your PSN privacy settings:" + `<ul>${st.privacy.fixes.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>`;
  } else el.classList.add("hidden");
}

$("btnStart").onclick = async () => {
  clear($("msgStart")); $("btnStart").disabled = true;
  try { renderPending(await api("POST", "/v1/me/psn/link/start", { onlineId: $("onlineId").value })); }
  catch (e) { msg($("msgStart"), e.message); }
  finally { $("btnStart").disabled = false; }
};

$("btnVerify").onclick = async () => {
  clear($("msgVerify")); $("btnVerify").disabled = true; $("btnVerify").textContent = "Checking…";
  try { await api("POST", "/v1/me/psn/link/verify"); await refreshState(); }
  catch (e) { msg($("msgVerify"), e.message); }
  finally { $("btnVerify").disabled = false; $("btnVerify").textContent = "Verify"; }
};

const gameCard = (g) =>
  `<div class="game">${g.imageUrl ? `<img loading="lazy" src="${safeUrl(g.imageUrl)}" alt="">` : ""}<div>${esc(g.name)}</div><small>${esc(g.platform)} · ${esc(g.hours)} h</small></div>`;

async function loadProfile() {
  clear($("msgLinked"));
  try {
    const p = await api("GET", "/v1/users/me/psn");
    $("head").innerHTML = `${p.avatarUrl ? `<img src="${safeUrl(p.avatarUrl)}" alt="">` : ""}<div><b>${esc(p.onlineId)}</b>${p.isPlus ? ' <span class="dim">PS Plus</span>' : ""}</div>`;
    $("syncState").textContent = p.sync.pending ? "First sync in progress… (PSN requests are paced, this can take ~30 s)" : `Last synced ${new Date(p.sync.lastSyncedAt).toLocaleString()}`;
    const t = p.trophies, g = p.games;
    $("stats").innerHTML = [
      g && ["Hours played (PS4/PS5)", g.totalHours.toLocaleString()],
      g && ["Games played", g.total],
      g && ["PS5 games", g.ps5],
      t && ["Trophy level", t.level],
      t && ["Platinums", t.earned.platinum],
      t && ["Trophies", t.earned.platinum + t.earned.gold + t.earned.silver + t.earned.bronze],
    ].filter(Boolean).map(([k, v]) => `<div class="stat"><b>${esc(v)}</b><span>${esc(k)}</span></div>`).join("");
    $("mostPlayed").innerHTML = g ? g.mostPlayed.map(gameCard).join("") : `<span class="dim">Hidden by PSN privacy settings</span>`;
    $("recent").innerHTML = g ? g.recentlyPlayed.map(gameCard).join("") : "";

    const pr = p.presence;
    $("dot").classList.toggle("on", !!pr.online);
    $("presence").textContent = pr.hidden ? "Status hidden" : pr.pending ? "…" : pr.online
      ? (pr.nowPlaying?.[0] ? `Playing ${pr.nowPlaying[0].name}` : `Online on ${pr.platform}`)
      : pr.lastOnline ? `Last online ${new Date(pr.lastOnline).toLocaleString()}` : "Offline";

    if (p.sync.pending || pr.pending) pollTimer = setTimeout(loadProfile, 5000);
  } catch (e) { msg($("msgLinked"), e.message); }
}

$("btnRefresh").onclick = async () => {
  try { await api("POST", "/v1/me/psn/refresh"); msg($("msgLinked"), "Refresh queued.", true); setTimeout(loadProfile, 8000); }
  catch (e) { msg($("msgLinked"), e.message); }
};
$("btnVis").onclick = async () => { await api("PATCH", "/v1/me/psn/settings", { visibility: $("btnVis").dataset.next }); refreshState(); };
$("btnUnlink").onclick = async () => { await api("DELETE", "/v1/me/psn/link"); refreshState(); };
$("uid").onchange = () => refreshState().catch((e) => msg($("msgStart"), e.message));
refreshState().catch((e) => msg($("msgStart"), e.message));
setInterval(() => { if (!$("stepLinked").classList.contains("hidden")) loadProfile(); }, 120_000);
