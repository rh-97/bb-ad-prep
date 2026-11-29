// Google Drive sync (optional). Keeps one file, bbad-sync.json, in the signed-in user's own Drive,
// in the hidden app-data folder that only this site can see. Each device pulls it, merges it into
// its own data with QS.restore (union, newest wins, deletions remembered) and pushes the result back.
// Nothing is sent anywhere until the user presses "Connect Google Drive".
(function () {
  var CLIENT_ID = "879854918841-odp538gagc9gfni314dpd14kng44r42n.apps.googleusercontent.com";
  var SCOPE = "https://www.googleapis.com/auth/drive.appdata";
  var FILE = "bbad-sync.json";
  var API = "https://www.googleapis.com/drive/v3/files", UP = "https://www.googleapis.com/upload/drive/v3/files";
  var K_ON = "bbad-sync-on", K_TOK = "bbad-sync-token", K_FILE = "bbad-sync-fileid", K_LAST = "bbad-sync-last";
  // Keys that stay on this device: sync's own state and an unfinished test.
  var LOCAL_ONLY = /^bbad-(sync-|inprogress$|trash$)/;
  var W = typeof window !== "undefined" ? window : this;
  var LS = W.localStorage;
  var configured = CLIENT_ID && CLIENT_ID.indexOf("__") !== 0;

  var state = { status: "off", msg: "", last: +get(K_LAST) || 0, newData: false };
  var listeners = [], busy = false, again = false, timer = null, tokenClient = null, gisLoading = null, applying = false;

  function get(k) { try { return LS.getItem(k); } catch (e) { return null; } }
  function put(k, v) { try { LS.setItem(k, v); } catch (e) {} }
  function drop(k) { try { LS.removeItem(k); } catch (e) {} }
  function isOn() { return get(K_ON) === "1"; }
  function token() { try { var t = JSON.parse(get(K_TOK) || "null"); return t && t.exp > Date.now() + 60000 ? t.v : null; } catch (e) { return null; } }
  function setState(s, msg) { state.status = s; state.msg = msg || ""; listeners.forEach(function (f) { try { f(state); } catch (e) {} }); }

  // ---------- Google sign-in (token model; the pop-up must open from a click) ----------
  function loadGis() {
    if (W.google && W.google.accounts && W.google.accounts.oauth2) return Promise.resolve();
    if (gisLoading) return gisLoading;
    gisLoading = new Promise(function (res, rej) {
      var s = document.createElement("script"); s.src = "https://accounts.google.com/gsi/client"; s.async = true;
      s.onload = function () { res(); }; s.onerror = function () { gisLoading = null; rej(new Error("Could not load Google sign-in. Check your connection.")); };
      document.head.appendChild(s);
    });
    return gisLoading;
  }
  function client(cb) {
    if (!tokenClient) tokenClient = W.google.accounts.oauth2.initTokenClient({ client_id: CLIENT_ID, scope: SCOPE, callback: function () {} });
    tokenClient.callback = cb;
    tokenClient.error_callback = function (e) { cb({ error: (e && e.type) || "popup_closed" }); };
    return tokenClient;
  }
  // Must be called directly from a click handler.
  function signIn(promptConsent) {
    return new Promise(function (res, rej) {
      if (!configured) return rej(new Error("Sync is not set up on this site yet."));
      if (!(W.google && W.google.accounts && W.google.accounts.oauth2)) { loadGis(); return rej(new Error("Google sign-in is still loading — tap again in a moment.")); }
      client(function (r) {
        if (r && r.access_token) { put(K_TOK, JSON.stringify({ v: r.access_token, exp: Date.now() + (r.expires_in || 3600) * 1000 })); res(r.access_token); }
        else rej(new Error(r && r.error === "popup_closed" ? "Sign-in window was closed." : "Google sign-in did not complete" + (r && r.error ? " (" + r.error + ")" : "") + "."));
      }).requestAccessToken({ prompt: promptConsent ? "consent" : "" });
    });
  }

  // ---------- Drive calls ----------
  function api(url, opt, tok) {
    opt = opt || {}; opt.headers = opt.headers || {}; opt.headers.Authorization = "Bearer " + tok;
    return W.fetch(url, opt).then(function (r) {
      if (r.status === 401 || r.status === 403) { drop(K_TOK); var e = new Error("auth"); e.auth = true; throw e; }
      if (r.status === 404) { var e2 = new Error("missing"); e2.missing = true; throw e2; }
      if (!r.ok) throw new Error("Drive error " + r.status);
      return r;
    });
  }
  function findFile(tok) {
    var id = get(K_FILE); if (id) return Promise.resolve(id);
    var q = encodeURIComponent("name = '" + FILE + "' and trashed = false");
    return api(API + "?spaces=appDataFolder&fields=files(id,modifiedTime)&orderBy=modifiedTime%20desc&q=" + q, {}, tok)
      .then(function (r) { return r.json(); })
      .then(function (j) { var f = j.files && j.files[0]; if (f) put(K_FILE, f.id); return f ? f.id : null; });
  }
  function payload() {
    var b = W.QS.backup(), data = {};
    Object.keys(b.data).forEach(function (k) { if (!LOCAL_ONLY.test(k)) data[k] = b.data[k]; });
    b.data = data; return JSON.stringify(b);
  }
  function upload(id, body, tok) {
    if (id) return api(UP + "/" + id + "?uploadType=media", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: body }, tok);
    var bd = "bbadsync" + Date.now();
    var multi = "--" + bd + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + JSON.stringify({ name: FILE, parents: ["appDataFolder"] }) +
      "\r\n--" + bd + "\r\nContent-Type: application/json\r\n\r\n" + body + "\r\n--" + bd + "--";
    return api(UP + "?uploadType=multipart&fields=id", { method: "POST", headers: { "Content-Type": "multipart/related; boundary=" + bd }, body: multi }, tok)
      .then(function (r) { return r.json(); }).then(function (j) { if (j.id) put(K_FILE, j.id); });
  }

  // ---------- One sync round: pull → merge → push ----------
  function syncNow(retried) {
    if (!configured || !isOn() || !W.QS) return Promise.resolve(state);
    if (busy) { again = true; return Promise.resolve(state); }
    var tok = token();
    if (!tok) { setState("reconnect", "Tap to reconnect Google Drive"); return Promise.resolve(state); }
    if (W.navigator && W.navigator.onLine === false) { setState("offline", "Offline — will sync when you are back online"); return Promise.resolve(state); }
    busy = true; setState("syncing", "Syncing…");
    return findFile(tok).then(function (id) {
      if (!id) return null;
      return api(API + "/" + id + "?alt=media", {}, tok).then(function (r) { return r.json(); }).then(function (remote) {
        if (remote && remote.data) { Object.keys(remote.data).forEach(function (k) { if (LOCAL_ONLY.test(k)) delete remote.data[k]; }); }
        applying = true; var n = 0;
        try { n = W.QS.restore(remote); } finally { applying = false; }
        if (n) state.newData = true;
        return id;
      });
    }).then(function (id) { return upload(id, payload(), tok); })
      .then(function () {
        state.last = Date.now(); put(K_LAST, String(state.last)); busy = false;
        setState("synced", state.newData ? "Updated from your other devices" : "Synced");
        if (state.newData && W.dispatchEvent && typeof CustomEvent === "function") W.dispatchEvent(new CustomEvent("bbad-sync-updated"));
        if (again) { again = false; schedule(1500); }
        return state;
      })
      .catch(function (e) {
        busy = false;
        if (e.missing && !retried) { drop(K_FILE); return syncNow(true); }
        if (e.auth) { setState("reconnect", "Tap to reconnect Google Drive"); return state; }
        setState("error", (e && e.message) || "Sync failed"); schedule(60000); return state;
      });
  }
  function schedule(ms) { clearTimeout(timer); timer = setTimeout(function () { syncNow(); }, ms); }

  // ---------- Turn on / off (call from a click) ----------
  function connect() {
    return signIn(false).then(function () { put(K_ON, "1"); return syncNow(); })
      .catch(function (e) { setState(isOn() ? "reconnect" : "off", e.message); throw e; });
  }
  function reconnect() { return connect(); }
  function disconnect(removeCloud) {
    var tok = token(), id = get(K_FILE), p = Promise.resolve();
    if (removeCloud && tok && id) p = api(API + "/" + id, { method: "DELETE" }, tok).catch(function () {});
    return p.then(function () {
      try { if (tok && W.google && W.google.accounts) W.google.accounts.oauth2.revoke(tok, function () {}); } catch (e) {}
      [K_ON, K_TOK, K_FILE, K_LAST].forEach(drop); state.last = 0; state.newData = false; setState("off", "Sync is off");
    });
  }

  // ---------- Push soon after local changes ----------
  if (W.Storage && W.Storage.prototype && !W.Storage.prototype.__bbadSync) {
    var sp = W.Storage.prototype, oSet = sp.setItem, oRem = sp.removeItem;
    sp.__bbadSync = true;
    sp.setItem = function (k, v) { oSet.apply(this, arguments); if (this === LS && !applying && isOn() && /^bbad-/.test(k) && !LOCAL_ONLY.test(k)) schedule(4000); };
    sp.removeItem = function (k) { oRem.apply(this, arguments); if (this === LS && !applying && isOn() && /^bbad-/.test(k) && !LOCAL_ONLY.test(k)) schedule(4000); };
  }

  // True when sync is turned on but the Google sign-in has run out, so changes are waiting on this device.
  function needsReconnect() { return configured && isOn() && !token(); }
  // One line a page can show (e.g. after a test) while sync is paused. Its button is handled below.
  function reminderHtml(what) {
    if (!needsReconnect()) return "";
    return '<p class="note sync-paused" style="border-left:3px solid #d98a1c;padding:8px 12px;background:rgba(217,138,28,.08);border-radius:6px">' +
      "Google Drive sync is paused, so " + (what || "this") + " is saved on this device only for now. " +
      '<button type="button" class="btn" data-sync-reconnect style="margin-left:6px;padding:4px 12px;font-size:13px">Reconnect</button></p>';
  }
  W.BBADSync = { configured: configured, isOn: isOn, state: state, syncNow: syncNow, connect: connect, reconnect: reconnect, disconnect: disconnect,
    needsReconnect: needsReconnect, reminderHtml: reminderHtml,
    onChange: function (f) { listeners.push(f); f(state); }, _LOCAL_ONLY: LOCAL_ONLY };

  if (typeof document === "undefined") return;   // (unit tests run without a page)

  // Any [data-sync-reconnect] button on any page reconnects (the click is the user gesture Google needs).
  document.addEventListener("click", function (ev) {
    var b = ev.target && ev.target.closest && ev.target.closest("[data-sync-reconnect]"); if (!b) return;
    var box = b.closest(".sync-paused"); b.disabled = true; b.textContent = "Connecting…";
    reconnect().then(function () { if (box) box.innerHTML = "Reconnected — your progress is synced to Google Drive."; })
      .catch(function (e) { b.disabled = false; b.textContent = "Reconnect"; if (box && e && e.message) box.title = e.message; });
  });
  // ---------- Small cloud button in the top bar ----------
  var ICON = '<svg viewBox="0 0 20 16" width="17" height="14" aria-hidden="true"><path d="M5.5 14h9a3.5 3.5 0 0 0 .4-7A5 5 0 0 0 5.2 6.1 4 4 0 0 0 5.5 14z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>';
  var DOT = { off: "", synced: "#2e9e5b", syncing: "#3b82c4", reconnect: "#d98a1c", offline: "#9aa0a6", error: "#d0453a" };
  function ago(t) { if (!t) return "never"; var s = Math.round((Date.now() - t) / 1000); return s < 60 ? "just now" : s < 3600 ? Math.round(s / 60) + " min ago" : Math.round(s / 3600) + " h ago"; }
  function home() { var p = location.pathname; return /\/chapters\//.test(p) ? "../index.html#sync" : "index.html#sync"; }
  function mount() {
    if (!configured) return;
    var host = document.querySelector(".bar-in, .top .wrap, .top .in");
    if (!host || document.getElementById("sync-btn")) return;
    var b = document.createElement("button"); b.id = "sync-btn"; b.type = "button";
    b.style.cssText = "flex:none;position:relative;display:inline-grid;place-items:center;width:30px;height:30px;padding:0;border-radius:50%;border:1px solid var(--rule);background:var(--sheet);color:var(--muted);cursor:pointer;margin-left:4px";
    var theme = document.getElementById("theme-btn"); if (theme) host.insertBefore(b, theme); else host.appendChild(b);
    var pulsed = false;
    if (!document.getElementById("sync-pulse-css")) { var st = document.createElement("style"); st.id = "sync-pulse-css"; st.textContent = "@keyframes bbadSyncPulse{0%,100%{transform:scale(1)}50%{transform:scale(1.18);box-shadow:0 0 0 6px rgba(217,138,28,.25)}}#sync-btn.pulse{animation:bbadSyncPulse 1s ease-in-out 3}"; document.head.appendChild(st); }
    function show(s) {
      var c = DOT[s.status] || "";
      if (s.status === "reconnect" && !pulsed) { pulsed = true; b.classList.add("pulse"); setTimeout(function () { b.classList.remove("pulse"); }, 3200); }
      b.innerHTML = ICON + (c ? '<span style="position:absolute;right:2px;top:2px;width:8px;height:8px;border-radius:50%;background:' + c + ';box-shadow:0 0 0 2px var(--sheet)"></span>' : "");
      var t = s.status === "reconnect" ? "Google Drive sync is paused — tap to reconnect (changes are kept on this device until then)" : s.status === "off" ? "Sync with Google Drive is off — click to set up" : s.status === "synced" ? "Synced with Google Drive " + ago(s.last) + (s.newData ? " · new data from another device: reload to see it" : "") : s.msg;
      b.title = t; b.setAttribute("aria-label", t);
    }
    b.onclick = function () {
      if (!isOn()) { location.href = home(); return; }
      if (state.status === "reconnect") { reconnect().catch(function () {}); return; }
      if (state.newData && state.status === "synced") { location.reload(); return; }
      syncNow();
    };
    W.BBADSync.onChange(show);
  }
  // Panel on the home page (#sync), shown inside the "Your data on this device" section.
  function panel() {
    var el = document.getElementById("sync-panel"); if (!el) return;
    if (!configured) { el.innerHTML = '<p class="sync-note">Google Drive sync is not set up on this copy of the site yet.</p>'; return; }
    function draw(s) {
      var on = isOn();
      el.innerHTML =
        '<p>' + (on ? 'Sync is <b>on</b>. Tests, mistakes, saved questions and reading positions are kept in step on every browser where you connect the same Google account.' :
          'Keep your progress in step across your phone and computer. Your data is stored in a hidden app folder in <b>your own</b> Google Drive — only this site can read it, and nobody else (including the site owner) can see it.') + '</p>' +
        '<div class="row-b">' + (on ? '<button class="btn primary" id="sync-now">Sync now</button><button class="btn" id="sync-off">Turn off sync</button>' : '<button class="btn primary" id="sync-on">Connect Google Drive</button>') +
        '<span class="bk-msg" id="sync-msg">' + (on ? (s.status === "synced" ? "Last synced " + ago(s.last) + (s.newData ? " — new data arrived; reload to see it." : ".") : s.msg) : (s.msg && s.status !== "off" ? s.msg : (s.msg === "Sync is off" ? "" : s.msg))) + '</span></div>' +
        (on ? '<details class="sync-more"><summary>More</summary><p><button class="btn" id="sync-wipe">Turn off and delete the copy in Drive</button></p><p class="sync-note">Turning sync off keeps everything on this device. Signing in again later merges the data back.</p></details>' : '<p class="sync-note">Sign-in opens a Google window. If Google shows a notice that the app is not verified, choose Advanced → Continue. The site only asks for its own app folder, not your files.</p>');
      var on1 = document.getElementById("sync-on"), now = document.getElementById("sync-now"), off = document.getElementById("sync-off"), wipe = document.getElementById("sync-wipe");
      if (on1) on1.onclick = function () { connect().then(function () { if (state.newData) setTimeout(function () { location.reload(); }, 800); }).catch(function () {}); };
      if (now) now.onclick = function () { (state.status === "reconnect" ? reconnect() : syncNow()).then(function () { if (state.newData) location.reload(); }).catch(function () {}); };
      if (off) off.onclick = function () { disconnect(false); };
      if (wipe) wipe.onclick = function () { if (confirm("Delete the synced copy from your Google Drive and turn sync off? Data on this device is kept.")) disconnect(true); };
    }
    W.BBADSync.onChange(draw);
  }
  function start() {
    mount(); panel();
    if (!configured) return;
    if (isOn() || document.getElementById("sync-panel")) loadGis().catch(function () {});
    if (isOn()) {
      setState(token() ? "synced" : "reconnect", token() ? "Synced" : "Tap to reconnect Google Drive");
      setTimeout(function () { syncNow(); }, 800);
      setInterval(function () { if (document.visibilityState === "visible") syncNow(); }, 5 * 60000);
      document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") syncNow(); });
      W.addEventListener("online", function () { syncNow(); });
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
