/* 土建工作台：Google 雲端硬碟資料同步
 * 每個項目的資料是雲端硬碟裡的一個 JSON 檔：{app:"ctw", v:1, items:[...]}
 * 每筆記錄有 id 與 ts（修改時間）；合併時同一 id 取 ts 較新者，刪除以 del:1 的墓碑記錄表示。
 * 寫入流程：讀取雲端檔 → 與本機待上傳的修改合併 → 寫回；寫回後再讀一次確認，被別人覆蓋的修改會自動重送。
 * 權限只用 drive.file：本 App 只能存取它建立的檔案，或使用者用檔案選擇器開啟的檔案。
 */
(function () {
  'use strict';
  const API = 'https://www.googleapis.com/drive/v3';
  const UP = 'https://www.googleapis.com/upload/drive/v3';
  const SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const KEY = 'ctw-drive-v1';
  const TOMB_DAYS = 30;

  const st = {
    cfg: null, token: null, tokenExp: 0, tokenClient: null, user: null,
    fileId: null, fileName: '', version: null, cache: {}, pending: {}, written: {}, files: {},
    busy: false, again: false, lastSync: 0, error: '', listeners: [], pollT: null, pickerReady: null
  };

  /* ---------- persistence: one state per data file (= one project) ---------- */
  function stash() {
    if (st.fileId) st.files[st.fileId] = { name: st.fileName, cache: st.cache, pending: st.pending, version: st.version, lastSync: st.lastSync, acct: st.acct || '' };
  }
  function unstash(id) {
    const f = st.files[id] || {};
    st.fileId = id; st.fileName = f.name || ''; st.cache = f.cache || {}; st.pending = f.pending || {};
    st.version = f.version || null; st.lastSync = f.lastSync || 0; st.written = {}; st.error = ''; st.acct = f.acct || '';
  }
  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(KEY) || '{}');
      st.user = s.user || null;
      if (s.files) st.files = s.files;
      else if (s.fileId) st.files = { [s.fileId]: { name: s.fileName, cache: s.cache, pending: s.pending, version: s.version, lastSync: s.lastSync } };
      if (s.fileId && st.files[s.fileId]) unstash(s.fileId);
      const t = JSON.parse(sessionStorage.getItem(KEY + '-t') || 'null');
      if (t && t.e > Date.now()) { st.token = t.t; st.tokenExp = t.e; }
    } catch (e) { /* ignore */ }
  }
  function persist() {
    stash();
    try { localStorage.setItem(KEY, JSON.stringify({ fileId: st.fileId, user: st.user, files: st.files })); } catch (e) { /* quota: ignore */ }
  }
  async function idle() { for (let i = 0; st.busy && i < 100; i++) await new Promise(r => setTimeout(r, 100)); }
  // before leaving a project, send its queued edits (if signed in); what cannot be sent stays queued for that project
  async function flush() {
    await idle();
    if (st.fileId && Object.keys(st.pending).length && st.token && Date.now() < st.tokenExp) { clearTimeout(syncT); await sync(); await idle(); }
  }

  /* ---------- events ---------- */
  function emit() {
    const merged = mergeMaps(st.cache, st.pending);
    const items = Object.values(merged).filter(x => !x.del);
    const info = status();
    st.listeners.forEach(fn => { try { fn(items, info); } catch (e) { console.error(e); } });
  }
  function status() {
    return {
      configured: !!(st.cfg && st.cfg.clientId), signedIn: !!st.token && Date.now() < st.tokenExp,
      user: st.user, fileId: st.fileId, fileName: st.fileName, lastSync: st.lastSync,
      pending: Object.keys(st.pending).length, busy: st.busy, error: st.error,
      link: st.fileId ? 'https://drive.google.com/file/d/' + encodeURIComponent(st.fileId) + '/view' : ''
    };
  }

  /* ---------- admin lock: project files may live only in an admin's Drive ---------- */
  const lc = v => String(v || '').trim().toLowerCase();
  function admins() { return ((st.cfg && st.cfg.admins) || []).map(lc).filter(Boolean); }
  function locked() { return admins().length > 0; }
  function isAdmin() { return !locked() || !!(st.user && admins().includes(lc(st.user.email))); }
  function ownerOk(m) { return !locked() || (m.owners || []).some(o => admins().includes(lc(o.emailAddress))); }
  const NOT_ADMIN_FILE = '這個工程檔不在管理者的雲端硬碟裡，依規定不能開啟。請改用管理者建立並共用給你的工程檔。';

  /* ---------- merge ---------- */
  function mergeMaps(a, b) {
    const out = Object.assign({}, a);
    for (const id in b) { const x = b[id]; if (!out[id] || (x.ts || 0) >= (out[id].ts || 0)) out[id] = x; }
    return out;
  }
  function prune(map) {
    const lim = Date.now() - TOMB_DAYS * 864e5;
    for (const id in map) if (map[id].del && (map[id].ts || 0) < lim) delete map[id];
    return map;
  }
  function toMap(items) { const m = {}; (items || []).forEach(x => { if (x && x.id) m[x.id] = x; }); return m; }

  /* ---------- auth ---------- */
  function loadScript(src) {
    return new Promise((res, rej) => {
      if (document.querySelector('script[src="' + src + '"]')) return res();
      const s = document.createElement('script'); s.src = src; s.async = true; s.onload = res; s.onerror = () => rej(new Error('無法載入 ' + src));
      document.head.appendChild(s);
    });
  }
  async function ensureGis() {
    if (window.google && google.accounts && google.accounts.oauth2) return;
    await loadScript('https://accounts.google.com/gsi/client');
  }
  function gisReady() { return !!(window.google && google.accounts && google.accounts.oauth2); }
  const POPUP_MSG = {
    popup_failed_to_open: '瀏覽器擋住了 Google 登入視窗：請在網址列允許彈出式視窗後再按一次登入',
    popup_closed: '登入視窗已關閉，尚未完成登入',
    unknown: '登入沒有完成，請再試一次'
  };
  // must run inside the click: open the popup synchronously when the Google script is already loaded
  function requestToken(prompt) {
    return new Promise((res, rej) => {
      const go = () => {
        if (!st.tokenClient) {
          st.tokenClient = google.accounts.oauth2.initTokenClient({ client_id: st.cfg.clientId, scope: SCOPE, callback: () => {} });
        }
        st.tokenClient.callback = r => {
          if (r.error) return rej(new Error(r.error === 'access_denied' ? '已拒絕授權，或這個帳號不在測試使用者名單中' : (r.error_description || r.error)));
          st.token = r.access_token; st.tokenExp = Date.now() + (Number(r.expires_in || 3600) - 60) * 1000;
          try { sessionStorage.setItem(KEY + '-t', JSON.stringify({ t: st.token, e: st.tokenExp })); } catch (e) { /* ignore */ }
          res(st.token);
        };
        st.tokenClient.error_callback = e => rej(new Error(POPUP_MSG[e && e.type] || POPUP_MSG.unknown));
        st.tokenClient.requestAccessToken({ prompt: prompt, hint: st.user && st.user.email || undefined });
      };
      if (gisReady()) go();
      else ensureGis().then(go, () => rej(new Error('無法載入 Google 登入元件，請檢查網路後再試')));
    });
  }
  // background calls never open a popup (browsers block it); signIn() does that on a click
  async function token() {
    if (st.token && Date.now() < st.tokenExp) return st.token;
    const e = new Error('Google 登入已過期，請點同步狀態重新登入'); e.needLogin = true; throw e;
  }

  /* ---------- REST ---------- */
  async function call(url, opt) {
    const t = await token();
    opt = opt || {};
    opt.headers = Object.assign({ Authorization: 'Bearer ' + t }, opt.headers || {});
    const r = await fetch(url, opt);
    if (r.status === 401) { st.token = null; st.tokenExp = 0; try { sessionStorage.removeItem(KEY + '-t'); } catch (x) { /* ignore */ } const e = new Error('Google 登入已過期，請點同步狀態重新登入'); e.needLogin = true; throw e; }
    if (!r.ok) {
      let msg = r.status + '';
      try { const j = await r.json(); msg = (j.error && j.error.message) || msg; } catch (e) { /* ignore */ }
      const err = new Error(msg); err.status = r.status; throw err;
    }
    return r;
  }
  async function aboutMe() {
    const r = await call(API + '/about?fields=user(displayName,emailAddress)');
    const j = await r.json();
    st.user = { email: j.user.emailAddress, name: j.user.displayName || j.user.emailAddress };
  }
  async function meta(id) {
    const r = await call(API + '/files/' + encodeURIComponent(id) + '?supportsAllDrives=true&fields=id,name,version,modifiedTime,trashed,owners(emailAddress),capabilities(canEdit)');
    return r.json();
  }
  async function download(id) {
    const r = await call(API + '/files/' + encodeURIComponent(id) + '?alt=media&supportsAllDrives=true');
    const txt = await r.text();
    if (!txt.trim()) return { items: [] };
    const j = JSON.parse(txt);
    if (!j || !Array.isArray(j.items)) throw new Error('這不是土建工作台的資料檔');
    return j;
  }
  function body(items) {
    return JSON.stringify({ app: 'ctw', v: 1, savedAt: new Date().toISOString(), savedBy: st.user && st.user.email || '', items: items });
  }
  async function upload(id, items) {
    const r = await call(UP + '/files/' + encodeURIComponent(id) + '?uploadType=media&supportsAllDrives=true&fields=id,version', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: body(items)
    });
    return r.json();
  }
  async function createFile(name, items) {
    const b = 'ctw' + Math.random().toString(36).slice(2);
    const metaJson = JSON.stringify({ name: name, mimeType: 'application/json', description: '土建工程師工作台項目資料檔。請用工作台開啟，不要直接編輯。', appProperties: { ctw: '1' } });
    const payload = '--' + b + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + metaJson + '\r\n--' + b + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + body(items) + '\r\n--' + b + '--';
    const r = await call(UP + '/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,version', {
      method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + b }, body: payload
    });
    return r.json();
  }

  /* ---------- sync ---------- */
  async function sync() {
    if (!st.fileId) return;
    const fid = st.fileId, P = st.pending;
    if (st.busy) { st.again = true; return; }
    st.busy = true; st.error = ''; emit();
    const T = () => st.fileId === fid ? st : (st.files[fid] || {}); // where this file's state lives now
    try {
      const remote = toMap((await download(fid)).items);
      if (st.fileId !== fid) return;
      // a write of ours that someone else's write replaced: send it again
      for (const id in st.written) {
        const w = st.written[id];
        if (!remote[id] || (remote[id].ts || 0) < (w.ts || 0)) st.pending[id] = mergeMaps({ [id]: st.pending[id] || w }, { [id]: w })[id];
      }
      st.written = {};
      const sending = Object.assign({}, st.pending);
      if (Object.keys(sending).length) {
        const merged = prune(mergeMaps(remote, sending));
        const res = await upload(fid, Object.values(merged));
        for (const id in sending) if (P[id] === sending[id]) delete P[id];
        const t = T(); t.version = res.version || null; t.cache = merged;
        if (st.fileId === fid) st.written = sending;
        setTimeout(() => { if (st.fileId === fid) sync(); }, 4000); // confirm nobody overwrote us
      } else {
        T().cache = remote;
        try { const v = (await meta(fid)).version; if (v) T().version = v; } catch (e) { /* ignore */ }
      }
      T().lastSync = Date.now();
      if (st.fileId === fid && st.user && st.user.email && !st.acct) st.acct = st.user.email;
    } catch (e) {
      if (st.fileId === fid) st.error = e.needLogin ? e.message : e.status === 404 ? '找不到資料檔，或你沒有存取權。請用「開啟團隊資料檔」重新選擇。'
        : e.status === 403 ? '沒有寫入權限。請檔案擁有者在雲端硬碟中把你設為「編輯者」。'
        : (e.message || '同步失敗');
    } finally {
      st.busy = false; persist(); emit();
      if (st.again) { st.again = false; setTimeout(sync, 300); }
    }
  }
  let syncT = null;
  function schedule(ms) { clearTimeout(syncT); syncT = setTimeout(sync, ms == null ? 1200 : ms); }
  async function poll() {
    if (st.fileId && st.token && Date.now() >= st.tokenExp) {
      st.token = null; st.tokenExp = 0; st.error = 'Google 登入已過期（每次約 1 小時），點同步狀態重新登入；期間的修改會先存在這台裝置'; emit(); return;
    }
    if (!st.fileId || !st.token || document.hidden) return;
    try {
      const m = await meta(st.fileId);
      if (m.version && m.version !== st.version) schedule(0);
    } catch (e) { /* next round */ }
  }

  /* ---------- picker ---------- */
  async function ensurePicker() {
    if (st.pickerReady) return st.pickerReady;
    st.pickerReady = (async () => {
      await loadScript('https://apis.google.com/js/api.js');
      await new Promise((res, rej) => gapi.load('picker', { callback: res, onerror: rej }));
    })();
    return st.pickerReady;
  }

  /* ---------- public API ---------- */
  const Drive = {
    init(cfg) {
      st.cfg = cfg || {};
      load();
      if (st.cfg.clientId) ensureGis().catch(() => {}); // preload so a click can open the sign-in popup at once
      window.addEventListener('online', () => schedule(0));
      document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
      st.pollT = setInterval(poll, Math.max(10, Number(st.cfg.pollSeconds || 20)) * 1000);
      setTimeout(emit, 0);
    },
    get configured() { return !!(st.cfg && st.cfg.clientId); },
    get locked() { return locked(); },
    get isAdmin() { return isAdmin(); },
    admins() { return admins(); },
    get active() { return !!st.fileId; },
    status,
    onChange(fn) { st.listeners.push(fn); },
    user() { return st.user; },
    async signIn() {
      await requestToken(st.user ? '' : 'consent');
      await aboutMe(); persist();
      if (st.fileId) await sync(); else emit();
    },
    async resume() {
      // after a reload: sync with the token kept for this tab; otherwise wait for a click on sign-in
      if (!st.fileId) return;
      if (st.token && Date.now() < st.tokenExp) {
        if (locked()) { try { if (!ownerOk(await meta(st.fileId))) { st.error = NOT_ADMIN_FILE; emit(); return; } } catch (e) { /* checked again on next open */ } }
        await sync();
      }
      else { st.error = '點同步狀態，以 Google 帳號登入後繼續同步'; emit(); }
    },
    signOut() {
      try { if (st.token && window.google) google.accounts.oauth2.revoke(st.token, () => {}); } catch (e) { /* ignore */ }
      st.token = null; st.tokenExp = 0; st.user = null;
      try { sessionStorage.removeItem(KEY + '-t'); } catch (e) { /* ignore */ }
      persist(); emit();
    },
    async createProject(name, items) {
      await token();
      if (!st.user) await aboutMe();
      if (!isAdmin()) throw new Error('只有管理者可以建立新工程。請管理者建立後，在雲端硬碟共用給你。');
      await flush();
      const f = await createFile('土建工作台-' + name + '.json', items || []);
      stash(); unstash(f.id);
      st.fileName = name; st.version = f.version || null; st.cache = toMap(items || []); st.lastSync = Date.now(); st.acct = st.user && st.user.email || '';
      persist(); emit(); return f;
    },
    async pickProject() {
      const t = await token();
      if (!st.cfg.apiKey) throw new Error('config.js 未設定 apiKey，無法開啟檔案選擇器');
      await ensurePicker();
      return new Promise((res, rej) => {
        const view = new google.picker.DocsView(google.picker.ViewId.DOCS).setMimeTypes('application/json').setMode(google.picker.DocsViewMode.LIST).setQuery('土建工作台');
        try { view.setEnableDrives(true); } catch (e) { /* older picker */ }
        const b = new google.picker.PickerBuilder().addView(view).setOAuthToken(t).setDeveloperKey(st.cfg.apiKey).setTitle('選擇項目資料檔')
          .setCallback(async d => {
            if (d.action === google.picker.Action.PICKED) {
              const doc = d.docs[0];
              try { await Drive.openFile(doc.id, doc.name); res(doc); } catch (e) { rej(e); }
            } else if (d.action === google.picker.Action.CANCEL) res(null);
          });
        if (st.cfg.appId) b.setAppId(st.cfg.appId);
        try { b.enableFeature(google.picker.Feature.SUPPORT_DRIVES); } catch (e) { /* ignore */ }
        b.build().setVisible(true);
      });
    },
    async openFile(id, name) {
      const m = await meta(id);
      if (m.trashed) throw new Error('這個檔案在垃圾桶中');
      if (!ownerOk(m)) throw new Error(NOT_ADMIN_FILE);
      await download(id); // validates format
      if (st.fileId !== id) await flush();
      if (st.fileId !== id) { stash(); unstash(id); st.acct = st.user && st.user.email || ''; }
      if (!st.fileName) st.fileName = (name || m.name || '').replace(/^土建工作台-|\.json$/g, '');
      persist(); await sync();
    },
    fileIdFromLink(s) {
      const m = String(s).match(/\/d\/([\w-]{20,})/) || String(s).match(/[?&]id=([\w-]{20,})/) || String(s).match(/^([\w-]{20,})$/);
      return m ? m[1] : null;
    },
    disconnect() { stash(); st.fileId = null; st.fileName = ''; st.cache = {}; st.pending = {}; st.written = {}; st.version = null; persist(); emit(); },
    projects() {
      stash();
      return Object.keys(st.files).map(id => { const f = st.files[id]; return { id: id, name: f.name || '未命名工程', lastSync: f.lastSync || 0, pending: Object.keys(f.pending || {}).length, acct: f.acct || '' }; });
    },
    async switchTo(id) {
      if (!st.files[id] || id === st.fileId) return;
      if (locked() && st.token && Date.now() < st.tokenExp && !ownerOk(await meta(id))) throw new Error(NOT_ADMIN_FILE);
      await flush(); stash(); unstash(id); persist(); emit();
      if (st.token && Date.now() < st.tokenExp) await sync();
      else { st.error = '點同步狀態，以 Google 帳號登入後繼續同步'; emit(); }
    },
    forget(id) { if (id === st.fileId) return false; delete st.files[id]; persist(); return true; },
    setName(name) { if (st.fileId && name && st.fileName !== name) { st.fileName = name; persist(); } },
    // the person renamed the project: rename its Drive file too (needs a valid sign-in; otherwise left as is)
    async renameFile(name) {
      if (!st.fileId || !name || !st.token || Date.now() >= st.tokenExp) return false;
      const r = await call(API + '/files/' + encodeURIComponent(st.fileId) + '?supportsAllDrives=true&fields=id,name', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: JSON.stringify({ name: '土建工作台-' + name + '.json' })
      });
      st.fileName = name; persist(); return !!r;
    },
    put(item) { if (!st.fileId) return; st.pending[item.id] = item; persist(); schedule(); },
    del(id) { if (!st.fileId) return; st.pending[id] = { id: id, del: 1, ts: Date.now(), by: st.user && st.user.email || '' }; persist(); schedule(); },
    syncNow() { return sync(); },
    // for tests
    _mergeMaps: mergeMaps
  };
  window.CTWDrive = Drive;
})();
