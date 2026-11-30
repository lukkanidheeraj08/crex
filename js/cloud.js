/* CREX cloud features: accounts (Supabase), favourites sync, and the AI assistant.
   Loaded on every page. If config.js is not filled in, the site still works without these features. */
(function () {
  const cfg = window.CREX_CONFIG || {};
  const LIB = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.js';
  const KINDS = [['favT', 'T'], ['favP', 'P'], ['bm', 'B']]; // local list name -> database kind

  // ---------- Supabase connection ----------
  let client = null;
  const ready = new Promise((resolve) => {
    if (!cfg.SUPABASE_URL || cfg.SUPABASE_URL.includes('YOUR-') || !cfg.SUPABASE_ANON_KEY) return resolve(null);
    const start = () => {
      client = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);
      resolve(client);
    };
    if (window.supabase) return start();
    const s = document.createElement('script');
    s.src = LIB;
    s.onload = start;
    s.onerror = () => resolve(null);
    document.head.appendChild(s);
  });

  const readLS = (k) => {
    try { return JSON.parse(localStorage.getItem('crex_' + k)) || []; } catch (e) { return []; }
  };
  const writeLS = (k, v) => {
    try { localStorage.setItem('crex_' + k, JSON.stringify(v)); } catch (e) { /* storage blocked */ }
  };
  const profileOf = (user) => ({
    name: user.user_metadata?.name || user.email.split('@')[0],
    email: user.email,
  });

  // ---------- Favourites ----------
  async function pullFavourites(user) {
    const { data, error } = await client.from('favorites').select('kind,item_id').eq('user_id', user.id);
    if (error) return;
    KINDS.forEach(([lsKey, kind]) => {
      const cloud = data.filter((r) => r.kind === kind).map((r) => r.item_id);
      writeLS(lsKey, [...new Set([...readLS(lsKey), ...cloud])]);
    });
  }

  async function pushFavourites(user) {
    const rows = [];
    KINDS.forEach(([lsKey, kind]) =>
      readLS(lsKey).forEach((id) => rows.push({ user_id: user.id, kind, item_id: String(id) }))
    );
    await client.from('favorites').delete().eq('user_id', user.id);
    if (rows.length) await client.from('favorites').insert(rows);
  }

  // After any heart or bookmark click, save the list to the database if someone is signed in.
  let queue = Promise.resolve();
  document.addEventListener('click', (e) => {
    if (!e.target.closest('[data-bm],[data-favT],[data-favP]')) return;
    setTimeout(async () => {
      const c = await ready;
      if (!c) return;
      const { data } = await c.auth.getSession();
      const user = data.session?.user;
      if (user) queue = queue.then(() => pushFavourites(user));
    }, 0);
  });

  // ---------- Accounts ----------
  async function signUp(name, email, password) {
    const c = await ready;
    if (!c) throw new Error('Accounts are not set up yet.');
    const { data, error } = await c.auth.signUp({ email: email.trim(), password, options: { data: { name: name.trim() } } });
    if (error) throw error;
    if (!data.session) throw new Error('Check your email to confirm your account, then log in.');
    window.CREX_USER = profileOf(data.user);
    await pullFavourites(data.user);
    await pushFavourites(data.user);
  }

  async function signIn(email, password) {
    const c = await ready;
    if (!c) throw new Error('Accounts are not set up yet.');
    const { data, error } = await c.auth.signInWithPassword({ email: email.trim(), password });
    if (error) throw error;
    window.CREX_USER = profileOf(data.user);
    await pullFavourites(data.user);
    await pushFavourites(data.user);
  }

  async function signOut() {
    const c = await ready;
    if (c) await c.auth.signOut();
    window.CREX_USER = null;
  }

  // On every page load, restore the signed-in user and their favourites.
  window.CREX_READY = ready.then(async (c) => {
    if (!c) return;
    const { data } = await c.auth.getSession();
    if (data.session) {
      window.CREX_USER = profileOf(data.session.user);
      await pullFavourites(data.session.user);
    }
  });

  window.CREX_CLOUD = { signUp, signIn, signOut };

  // ---------- AI assistant ----------
  const css = `
  #crexAiBtn{position:fixed;left:18px;bottom:18px;z-index:90;border:0;border-radius:999px;padding:12px 18px;font:600 14px Poppins,system-ui,sans-serif;color:#0b1226;background:#18e06f;box-shadow:0 10px 30px #18e06f55;cursor:pointer}
  #crexAiBtn:hover{transform:translateY(-2px)}
  #crexAiPanel{position:fixed;left:18px;bottom:72px;z-index:91;width:min(92vw,360px);height:420px;display:flex;flex-direction:column;border-radius:16px;overflow:hidden;background:#0b1226;color:#e8eefc;box-shadow:0 20px 50px #0008;font:14px Poppins,system-ui,sans-serif}
  #crexAiPanel[hidden]{display:none}
  .crex-ai-head{display:flex;justify-content:space-between;align-items:center;padding:12px 14px;background:#13203f}
  .crex-ai-head button{background:none;border:0;color:#e8eefc;font-size:20px;cursor:pointer}
  #crexAiLog{flex:1;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:8px}
  .crex-msg{max-width:85%;padding:8px 12px;border-radius:12px;white-space:pre-wrap;line-height:1.4}
  .crex-msg.user{align-self:flex-end;background:#18e06f;color:#0b1226}
  .crex-msg.bot{align-self:flex-start;background:#13203f}
  #crexAiForm{display:flex;gap:8px;padding:10px;border-top:1px solid #ffffff1a}
  #crexAiInput{flex:1;border:1px solid #ffffff33;border-radius:10px;padding:9px 11px;background:transparent;color:inherit;font:inherit}
  #crexAiForm button{border:0;border-radius:10px;padding:0 14px;background:#18e06f;color:#0b1226;font-weight:700;cursor:pointer}
  #crexAiForm button:disabled{opacity:.5}`;

  function buildAssistant() {
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);

    const btn = document.createElement('button');
    btn.id = 'crexAiBtn';
    btn.textContent = 'Ask CREX AI';

    const panel = document.createElement('div');
    panel.id = 'crexAiPanel';
    panel.hidden = true;
    panel.innerHTML =
      '<div class="crex-ai-head"><b>CREX assistant</b><button type="button" id="crexAiClose" aria-label="Close">×</button></div>' +
      '<div id="crexAiLog"></div>' +
      '<form id="crexAiForm"><input id="crexAiInput" placeholder="Ask about cricket..." maxlength="2000" required><button type="submit">Send</button></form>';

    document.body.append(btn, panel);
    const log = panel.querySelector('#crexAiLog');
    const form = panel.querySelector('#crexAiForm');
    const input = panel.querySelector('#crexAiInput');
    const sendBtn = form.querySelector('button');
    const history = [];

    function addMsg(role, text) {
      const div = document.createElement('div');
      div.className = 'crex-msg ' + role;
      div.textContent = text;
      log.appendChild(div);
      log.scrollTop = log.scrollHeight;
    }

    btn.onclick = () => {
      panel.hidden = !panel.hidden;
      if (!panel.hidden) {
        input.focus();
        if (!log.children.length) addMsg('bot', 'Hi! Ask me about cricket rules, formats, teams or players.');
      }
    };
    panel.querySelector('#crexAiClose').onclick = () => (panel.hidden = true);

    form.onsubmit = async (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      if (!cfg.API_BASE || cfg.API_BASE.includes('YOUR-')) {
        addMsg('bot', 'The assistant is not connected yet.');
        return;
      }
      addMsg('user', text);
      input.value = '';
      sendBtn.disabled = true;
      addMsg('bot', 'Thinking...');
      const thinking = log.lastChild;
      try {
        const res = await fetch(cfg.API_BASE.replace(/\/$/, '') + '/api/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ messages: history.concat({ role: 'user', content: text }) }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'The assistant is busy. Try again shortly.');
        history.push({ role: 'user', content: text }, { role: 'assistant', content: data.reply });
        thinking.textContent = data.reply;
      } catch (err) {
        thinking.textContent = err.message || 'Could not reach the assistant. It may be waking up. Try again in a moment.';
      } finally {
        sendBtn.disabled = false;
      }
    };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', buildAssistant);
  else buildAssistant();
})();
