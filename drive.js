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
    fileId: null, fileName: '', version: null, cache: {}, pending: {}, written: {},
    busy: false, again: false, lastSync: 0, error: '', listeners: [], pollT: null, pickerReady: null
  };

  /* ---------- persistence ---------- */
  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(KEY) || '{}');
      st.fileId = s.fileId || null; st.fileName = s.fileName || ''; st.cache = s.cache || {};
      st.pending = s.pending || {}; st.user = s.user || null; st.version = s.version || null; st.lastSync = s.lastSync || 0;
      const t = JSON.parse(sessionStorage.getItem(KEY + '-t') || 'null');
      if (t && t.e > Date.now()) { st.token = t.t; st.tokenExp = t.e; }
    } catch (e) { /* ignore */ }
  }
  function persist() {
    try {
      localStorage.setItem(KEY, JSON.stringify({ fileId: st.fileId, fileName: st.fileName, cache: st.cache, pending: st.pending, user: st.user, version: st.version, lastSync: st.lastSync }));
    } catch (e) { /* quota: ignore */ }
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
  function requestToken(prompt) {
    return new Promise(async (res, rej) => {
      try { await ensureGis(); } catch (e) { return rej(e); }
      if (!st.tokenClient) {
        st.tokenClient = google.accounts.oauth2.initTokenClient({ client_id: st.cfg.clientId, scope: SCOPE, callback: () => {} });
      }
      st.tokenClient.callback = r => {
        if (r.error) return rej(new Error(r.error_description || r.error));
        st.token = r.access_token; st.tokenExp = Date.now() + (Number(r.expires_in || 3600) - 60) * 1000;
        try { sessionStorage.setItem(KEY + '-t', JSON.stringify({ t: st.token, e: st.tokenExp })); } catch (e) { /* ignore */ }
        res(st.token);
      };
      st.tokenClient.error_callback = e => rej(new Error((e && e.type) || '登入已取消'));
      st.tokenClient.requestAccessToken({ prompt: prompt, hint: st.user && st.user.email || undefined });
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
    if (r.status === 401) { st.token = null; st.tokenExp = 0; const e = new Error('Google 登入已過期，請點同步狀態重新登入'); e.needLogin = true; throw e; }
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
    const r = await call(API + '/files/' + encodeURIComponent(id) + '?supportsAllDrives=true&fields=id,name,version,modifiedTime,trashed,capabilities(canEdit)');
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
    if (st.busy) { st.again = true; return; }
    st.busy = true; st.error = ''; emit();
    try {
      const remote = toMap((await download(st.fileId)).items);
      // a write of ours that someone else's write replaced: send it again
      for (const id in st.written) {
        const w = st.written[id];
        if (!remote[id] || (remote[id].ts || 0) < (w.ts || 0)) st.pending[id] = mergeMaps({ [id]: st.pending[id] || w }, { [id]: w })[id];
      }
      st.written = {};
      const sending = Object.assign({}, st.pending);
      if (Object.keys(sending).length) {
        const merged = prune(mergeMaps(remote, sending));
        const res = await upload(st.fileId, Object.values(merged));
        st.version = res.version || null;
        for (const id in sending) if (st.pending[id] === sending[id]) delete st.pending[id];
        st.written = sending;
        st.cache = merged;
        setTimeout(sync, 4000); // confirm nobody overwrote us
      } else {
        st.cache = remote;
        try { st.version = (await meta(st.fileId)).version || st.version; } catch (e) { /* ignore */ }
      }
      st.lastSync = Date.now();
    } catch (e) {
      st.error = e.needLogin ? e.message : e.status === 404 ? '找不到資料檔，或你沒有存取權。請用「開啟團隊資料檔」重新選擇。'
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
    if (!st.fileId || !st.token || Date.now() >= st.tokenExp || document.hidden) return;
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
      window.addEventListener('online', () => schedule(0));
      document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
      st.pollT = setInterval(poll, Math.max(10, Number(st.cfg.pollSeconds || 20)) * 1000);
      setTimeout(emit, 0);
    },
    get configured() { return !!(st.cfg && st.cfg.clientId); },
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
      if (st.token && Date.now() < st.tokenExp) await sync();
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
      const f = await createFile('土建工作台-' + name + '.json', items || []);
      st.fileId = f.id; st.fileName = f.name; st.version = f.version || null;
      st.cache = toMap(items || []); st.pending = {}; st.written = {}; st.lastSync = Date.now();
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
      await download(id); // validates format
      // keep unsent local edits only if they belong to the same file
      if (st.fileId !== id) { st.pending = {}; st.cache = {}; }
      st.fileId = id; st.fileName = name || m.name; st.version = null;
      persist(); await sync();
    },
    fileIdFromLink(s) {
      const m = String(s).match(/\/d\/([\w-]{20,})/) || String(s).match(/[?&]id=([\w-]{20,})/) || String(s).match(/^([\w-]{20,})$/);
      return m ? m[1] : null;
    },
    disconnect() { st.fileId = null; st.fileName = ''; st.cache = {}; st.pending = {}; st.written = {}; st.version = null; persist(); emit(); },
    put(item) { if (!st.fileId) return; st.pending[item.id] = item; persist(); schedule(); },
    del(id) { if (!st.fileId) return; st.pending[id] = { id: id, del: 1, ts: Date.now(), by: st.user && st.user.email || '' }; persist(); schedule(); },
    syncNow() { return sync(); },
    // for tests
    _mergeMaps: mergeMaps
  };
  window.CTWDrive = Drive;
})();
