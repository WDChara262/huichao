/* @hc-loader
 * 灰潮 · 远程补丁引导（卡内 18 号脚本）
 * ------------------------------------------------------------------
 * 唯一职责：拉 manifest → 按规则执行补丁。
 * 三条铁律：
 *   1. 绝不阻塞开局：延迟启动、全程 try/catch、任何失败都静默。
 *   2. 绝不碰变量：补丁只改展示/行为/文本，写变量是卡的事。
 *   3. 断网 = 原样启动：有缓存用缓存，没缓存直接放弃。
 * ------------------------------------------------------------------
 * 玩家侧开关（localStorage）：
 *   hc.remote.off = "1"     关闭远程补丁
 *   hc.remote.cfg = {...}   覆盖 sources / channel / diag / delayMs
 *   hc.remote.applied       已应用 [id@sha8]
 *   hc.remote.fail          最近失败
 *   hc.remote.last          上次成功拉到的 manifest（断网兜底）
 *   hc.remote.seed          本机随机种子（灰度用，不含身份信息）
 *   hc.diag = "off"         关闭诊断上报
 */

(function () {
  'use strict';

  if (window.__hcRemoteLoaded) return;
  window.__hcRemoteLoaded = true;

  const TAG = '[灰潮·远程]';
  const SCHEMA = 1;

  /* ── 默认配置
     把下面的地址换成你真正放 manifest.json 的地方（末尾带不带 / 都行）。
     多个源按顺序试，前一个连不上一律往下走，全挂就退回本地缓存（hc.remote.last）。
     实测：GitHub Pages 在国内最稳；Cloudflare 的 *.workers.dev 有 DNS 污染，
     没有代理的网络连不上，所以它只适合当第二个源。 */
  const DEFAULTS = {
    sources: [
      'https://wdchara262.github.io/huichao/'
    ],
    channel: 'stable',
    enabled: true,
    notify: 'auto',      // 'auto' = 有新的修复才弹一次 | 'off'
    changelogUrl: '',    // 「完整记录」按钮跳哪
    diag: 'auto',        // 'auto' = 只在补丁失败时上报 | 'always' | 'off'
    delayMs: 1500,       // 让卡先自己渲染
    fetchTimeoutMs: 8000,
    totalBudgetMs: 25000
  };

  // ─────────────────────────────────────────────── 小工具

  /* 卡内脚本不一定跑在顶层 window 里（实测酒馆助手会把它放进消息的 srcdoc iframe）。
     玩家看得见的浮层必须挂到 top，所以这里先拿一个「能画给人看」的窗口。 */
  const TOP = (() => {
    try { return (window.top && window.top.document && window.top.document.body) ? window.top : window; }
    catch { return window; }
  })();
  const TDOC = (() => { try { return TOP.document; } catch { return document; } })();

  /** 全局变量双写：本 frame 一份，top 一份（卡的其他部分/我们自己调试都能看到） */
  const 挂 = (k, v) => {
    try { window[k] = v; } catch { }
    try { if (TOP !== window) TOP[k] = v; } catch { }
  };

  const LS = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch {} },
    json(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
    setJson(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }
  };

  const log = (...a) => { try { console.log(TAG, ...a); } catch {} };
  const warn = (...a) => { try { console.warn(TAG, ...a); } catch {} };

  function cfg() {
    const user = LS.json('hc.remote.cfg', null) || {};
    const out = Object.assign({}, DEFAULTS, user);
    if (LS.get('hc.remote.off') === '1') out.enabled = false;
    if (LS.get('hc.diag') === 'off') out.diag = 'off';
    if (LS.get('hc.remote.notify') === 'off') out.notify = 'off';
    return out;
  }

  function ctx() { try { return window.SillyTavern.getContext(); } catch { return null; } }

  function cardVersion() {
    const c = ctx();
    if (!c || !c.characters) return '';
    const ch = c.characters[c.characterId];
    if (!ch) return '';
    return String((ch.data && ch.data.character_version) || ch.character_version || '');
  }

  function parseVer(s) {
    const m = String(s || '').trim().match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-(\w+))?/);
    if (!m) return null;
    return [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0), m[4] || ''];
  }

  function cmpVer(a, b) {
    const A = parseVer(a), B = parseVer(b);
    if (!A || !B) return 0;
    for (let i = 0; i < 3; i++) { if (A[i] !== B[i]) return A[i] < B[i] ? -1 : 1; }
    return 0;
  }

  /** 支持 ">=0.44.0 <0.48.0"、"=0.47.2"、空串/未填（视为不限制，但调用方会先判空） */
  function satisfies(ver, range) {
    if (!range || range === '*' || range === 'any') return true;
    if (!ver) return false;                       // 版本未知时，仅放行无约束补丁
    const parts = String(range).trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return true;
    return parts.every(p => {
      const m = p.match(/^(>=|<=|>|<|=)?\s*(.+)$/);
      if (!m) return false;
      const op = m[1] || '=';
      const c = cmpVer(ver, m[2]);
      switch (op) {
        case '>=': return c >= 0;
        case '<=': return c <= 0;
        case '>': return c > 0;
        case '<': return c < 0;
        default: return c === 0;
      }
    });
  }

  function fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = (h * 0x01000193) >>> 0; }
    return h >>> 0;
  }

  function seed() {
    let s = LS.get('hc.remote.seed', '');
    if (!s) {
      s = (Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
      LS.set('hc.remote.seed', s);
    }
    return s;
  }

  async function sha256hex(text) {
    if (!window.crypto || !window.crypto.subtle) return '';   // 非安全上下文：降级
    try {
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
      return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
    } catch { return ''; }
  }

  async function fetchText(url, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(url, {
        cache: 'no-store',
        credentials: 'omit',
        mode: 'cors',
        signal: ctrl.signal
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } finally { clearTimeout(timer); }
  }

  const abs = (base, rel) => { try { return new URL(rel, base).href; } catch { return rel; } };

  // ─────────────────────────────────────────────── 补丁执行器

  function walkScripts(node, fn) {
    if (!node) return;
    if (Array.isArray(node)) { node.forEach(n => walkScripts(n, fn)); return; }
    if (node.type === 'script') fn(node);
    else if (Array.isArray(node.scripts)) node.scripts.forEach(n => walkScripts(n, fn));
  }

  /** target 形如 "script:11" → 匹配 name 以 "11-" 开头或 id 以 "11" 开头 */
  function scriptMatches(script, target) {
    const key = String(target).replace(/^script:/, '');
    const name = String(script.name || '');
    const id = String(script.id || '');
    return name.startsWith(key + '-') || name.startsWith(key) || id.startsWith(key);
  }

  function checkTH(need) {
    const TH = window.TavernHelper;
    if (!TH) throw new Error('酒馆助手未加载');
    if (need && typeof TH[need] !== 'function') throw new Error('当前酒馆助手无 ' + need + '()');
    return TH;
  }

  async function runEval(p, code) {
    const fn = new Function('TH', 'ctx', 'log', 'patch', code + '\n//# sourceURL=hc-patch://' + p.id + '.js');
    await fn(window.TavernHelper, ctx(), (...a) => log(p.id, ...a), p);
  }

  async function runScriptReplace(p) {
    const TH = checkTH('updateScriptTreesWith');
    const find = p.patch && p.patch.find;
    const replace = (p.patch && p.patch.replace) || '';
    if (typeof find !== 'string' || !find) throw new Error('补丁缺 patch.find');

    let hit = 0;
    await TH.updateScriptTreesWith(trees => {
      walkScripts(trees, s => {
        if (!scriptMatches(s, p.target)) return;
        const c = String(s.content || '');
        if (!c.includes(find)) return;
        s.content = c.split(find).join(replace);
        hit++;
      });
      return trees;
    }, { type: 'character' });

    if (!hit) throw new Error('目标片段未找到（卡版本可能不匹配）');
  }

  async function runRegexBatch(list) {
    const TH = checkTH('updateTavernRegexesWith');
    const ALLOW = new Set(['enabled', 'find_regex', 'replace_string', 'trim_strings',
                           'run_on_edit', 'min_depth', 'max_depth']);
    let hit = 0;
    // 合并成一次调用：replaceTavernRegexes 会重载聊天，不能一条一调
    await TH.updateTavernRegexesWith(regexes => {
      for (const p of list) {
        const name = String(p.target).replace(/^regex:/, '');
        for (const r of regexes) {
          if (r.script_name !== name && r.id !== name) continue;
          for (const op of (p.ops || [])) {
            const set = op.set || {};
            for (const k of Object.keys(set)) {
              if (ALLOW.has(k)) { r[k] = set[k]; hit++; }
            }
          }
        }
      }
      return regexes;
    }, { type: 'character' });
    if (!hit) throw new Error('未匹配到任何正则条目');
  }

  async function runWorldbook(p) {
    const TH = checkTH(null);
    const fn = TH.updateWorldbookWith || TH.updateWorldbook || TH.updateLorebookEntries;
    if (typeof fn !== 'function') throw new Error('当前酒馆助手无世界书更新 API');

    const wbName = String(p.target).replace(/^worldbook:/, '');
    const ALLOW = new Set(['content', 'enabled', 'constant', 'order', 'probability', 'comment']);
    let hit = 0;
    const updater = (entries) => {
      const arr = Array.isArray(entries) ? entries
        : Array.isArray(entries && entries.entries) ? entries.entries : [];
      for (const p2 of [p]) {
        for (const op of (p2.ops || [])) {
          const key = op.entry || op.uid;
          for (const e of arr) {
            const nameOk = op.entry != null
              ? (e.comment === op.entry || e.name === op.entry || String(e.uid) === String(op.entry))
              : String(e.uid) === String(op.uid);
            if (!nameOk) continue;
            for (const k of Object.keys(op.set || {})) {
              if (ALLOW.has(k)) { e[k] = op.set[k]; hit++; }
            }
          }
        }
      }
      return entries;
    };

    // 不同版本签名略有差异，按能力探测调用
    try { await fn(wbName, updater, { type: 'character' }); }
    catch (e1) { try { await fn(wbName, updater); } catch (e2) { throw e2 || e1; } }
    if (!hit) throw new Error('未匹配到世界书条目');
  }

  async function runInject(p) {
    const TH = checkTH('injectPrompts');
    const prompts = (p.prompts || []).map(x => Object.assign({}, x, {
      id: 'hcx-' + p.id + '-' + (x.id || 'p')
    }));
    if (!prompts.length) throw new Error('补丁缺 prompts');
    const handle = TH.injectPrompts(prompts, { once: false });

    // 换聊天时 TH 会清注入，重打一遍
    try {
      TH.eventOn && TH.eventOn('chat_changed', () => {
        try { handle && handle.uninject && handle.uninject(); } catch {}
        try { TH.injectPrompts(prompts, { once: false }); } catch {}
      });
    } catch {}
  }

  async function applyOne(p, base, appliedMap) {
    // 只有 eval 需要下载正文；其余模式的"补丁"直接写在 manifest 里（结构化数据）
    let code = '';
    if (p.mode === 'eval') {
      code = await fetchText(abs(base, p.url), cfg().fetchTimeoutMs);
      if (p.sha256) {
        const got = await sha256hex(code);
        if (!got) warn('非安全上下文，跳过 sha256 校验', p.id);
        else if (got.toLowerCase() !== String(p.sha256).toLowerCase()) {
          throw new Error('sha256 不匹配（CDN 被改或推错文件）');
        }
      }
    }

    switch (p.mode) {
      case 'eval':            await runEval(p, code); break;
      case 'script-replace':  await runScriptReplace(p); break;
      case 'regex':           await runRegexBatch([p]); break;   // 主流程会合并
      case 'worldbook':       await runWorldbook(p); break;
      case 'inject':          await runInject(p); break;
      default: throw new Error('未知 mode: ' + p.mode);
    }
    appliedMap[p.id] = String(p.sha256 || '').slice(0, 8) || 'na';
  }

  // ─────────────────────────────────────────────── 玩家可见的「这次改了什么」

  const NOTICE_ID = 'hc-remote-notice';

  function markSeen(items) {
    const seen = LS.json('hc.remote.seen', []) || [];
    for (const it of items) if (it && it.id && !seen.includes(it.id)) seen.push(it.id);
    LS.setJson('hc.remote.seen', seen.slice(-200));
  }

  /** 把这次新打的补丁 + manifest 公告，整理成玩家看得懂的条目 */
  function noticeItems(manifest, newly) {
    const out = [];
    for (const p of newly) {
      const u = p.user;
      const title = (u && (u.title || (typeof u === 'string' ? u : ''))) || p.note || p.id;
      const detail = (u && u.detail) || '';
      out.push({ id: p.id, title, detail, kind: 'fix' });
    }
    for (const n of (manifest.notices || [])) {
      if (!n || !n.text) continue;
      out.push({ id: n.id || ('n-' + out.length), title: n.text, detail: n.detail || '', kind: n.level || 'info' });
    }
    return out;
  }

  function showPatchNotice(items, changelogUrl) {
    try {
      if (!items.length || !TDOC.body) return;
      if (TDOC.getElementById(NOTICE_ID)) return;

      const shown = items.slice(0, 4);
      const rest = items.length - shown.length;

      const wrap = TDOC.createElement('div');
      wrap.id = NOTICE_ID;
      wrap.setAttribute('style',
        'position:fixed;right:16px;top:0;z-index:2147483000;'
        + 'max-width:min(340px,calc(100vw - 32px));'
        + 'font:13px/1.55 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;'
        + 'color:#e8ecf3;background:rgba(22,26,33,.96);'
        + 'border:1px solid rgba(120,150,200,.22);border-radius:12px;'
        + 'box-shadow:0 8px 28px rgba(0,0,0,.42);padding:12px 14px;'
        + 'backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);');

      const head = TDOC.createElement('div');
      head.setAttribute('style', 'display:flex;align-items:center;gap:7px;margin-bottom:8px;font-weight:600;');
      const dot = TDOC.createElement('span');
      dot.setAttribute('style', 'width:6px;height:6px;border-radius:50%;background:#5ad19a;box-shadow:0 0 8px #5ad19a;flex:0 0 auto;');
      const htxt = TDOC.createElement('span');
      htxt.textContent = '灰潮 · 已自动修复 ' + items.length + ' 项';
      head.appendChild(dot); head.appendChild(htxt);
      wrap.appendChild(head);

      const list = TDOC.createElement('div');
      list.setAttribute('style', 'display:flex;flex-direction:column;gap:6px;');
      for (const it of shown) {
        const row = TDOC.createElement('div');
        row.setAttribute('style', 'display:flex;gap:7px;align-items:flex-start;');

        const mark = TDOC.createElement('span');
        mark.setAttribute('style', 'flex:0 0 auto;line-height:1.5;font-size:12px;color:'
          + (it.kind === 'warn' ? '#f0b866' : '#5ad19a') + ';');
        mark.textContent = it.kind === 'warn' ? '!' : '✓';

        const txt = TDOC.createElement('div');
        txt.setAttribute('style', 'flex:1 1 auto;min-width:0;word-break:break-word;');
        const t = TDOC.createElement('div');
        t.textContent = it.title;
        txt.appendChild(t);
        if (it.detail) {
          const d = TDOC.createElement('div');
          d.setAttribute('style', 'color:#98a3b4;font-size:12px;margin-top:1px;');
          d.textContent = it.detail;
          txt.appendChild(d);
        }

        row.appendChild(mark); row.appendChild(txt);
        list.appendChild(row);
      }
      if (rest > 0) {
        const more = TDOC.createElement('div');
        more.setAttribute('style', 'color:#7c879a;font-size:12px;padding-left:14px;');
        more.textContent = '还有 ' + rest + ' 项';
        list.appendChild(more);
      }
      wrap.appendChild(list);

      const foot = TDOC.createElement('div');
      foot.setAttribute('style', 'display:flex;align-items:center;gap:9px;margin-top:10px;'
        + 'padding-top:9px;border-top:1px solid rgba(120,150,200,.14);');

      if (changelogUrl) {
        const a = TDOC.createElement('a');
        a.href = changelogUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = '改了什么';
        a.setAttribute('style', 'color:#8fb3ff;text-decoration:none;font-size:12px;');
        foot.appendChild(a);
      }
      const spacer = TDOC.createElement('span');
      spacer.setAttribute('style', 'flex:1 1 auto;');
      foot.appendChild(spacer);

      const mkBtn = (label, fn, primary) => {
        const b = TDOC.createElement('button');
        b.type = 'button';
        b.textContent = label;
        b.setAttribute('style', 'cursor:pointer;font:inherit;font-size:12px;padding:3px 9px;border-radius:6px;'
          + (primary
            ? 'border:1px solid rgba(120,160,255,.4);background:rgba(90,130,220,.22);color:#cfe0ff;'
            : 'border:1px solid rgba(120,150,200,.18);background:transparent;color:#8c97a9;'));
        b.addEventListener('click', fn);
        return b;
      };

      const close = () => { markSeen(items); try { wrap.remove(); } catch (_) {} };
      foot.appendChild(mkBtn('知道了', close, true));
      foot.appendChild(mkBtn('不再提示', () => { LS.set('hc.remote.notify', 'off'); close(); }));

      wrap.appendChild(foot);
      TDOC.body.appendChild(wrap);

      /* 为什么不用 bottom:16px 而自己算 top：
         酒馆页面 <html> 上有 transform（matrix(1,0,0,1,0,0)），于是它成了
         position:fixed 的包含块，而它高度是 0 —— 写 bottom 会被算到屏幕外面去。
         left/right 不受影响（宽度正常），所以只补 top。 */
      const 摆位 = () => {
        try {
          const vh = (TOP.innerHeight || TDOC.documentElement.clientHeight || 0);
          const h = wrap.offsetHeight || wrap.getBoundingClientRect().height || 0;
          if (vh && h) wrap.style.top = Math.max(16, vh - 16 - h) + 'px';
        } catch (_) { }
      };
      摆位();
      try {
        const raf = TOP.requestAnimationFrame || window.requestAnimationFrame;
        if (raf) raf(() => 摆位());
        else setTimeout(摆位, 0);
      } catch (_) { setTimeout(摆位, 0); }

      // 15 秒后自动收起（也算看过，避免每次开局都弹）
      setTimeout(() => { try { if (wrap.isConnected) close(); } catch (_) {} }, 15000);

      // 留一份历史，方便以后接进状态栏/设置页
      const hist = LS.json('hc.remote.history', []) || [];
      LS.setJson('hc.remote.history', hist.concat(items.map(i => ({
        id: i.id, title: i.title, at: Date.now()
      }))).slice(-50));

      window.__hcxHistory = () => LS.json('hc.remote.history', []);
    } catch (e) { warn('通知渲染失败', e && e.message); }
  }

  // ─────────────────────────────────────────────── 诊断

  const errRing = [];
  (function hookConsole() {
    if (window.__hcErrHooked) return;
    window.__hcErrHooked = true;
    const orig = console.error;
    console.error = function (...a) {
      try {
        const s = a.map(x => (typeof x === 'string' ? x : (x && x.message) || String(x))).join(' ');
        errRing.push(s.slice(0, 200));
        if (errRing.length > 5) errRing.shift();
      } catch {}
      return orig.apply(console, a);
    };
  })();

  function collectDiag(manifest, applied, fail) {
    const TH = window.TavernHelper;
    const ver = {};
    try { ver.st = String(ctx() && ctx().getVersion ? ctx().getVersion() : (ctx() || {}).version || ''); } catch {}
    try { ver.th = TH && TH.getTavernHelperVersion ? TH.getTavernHelperVersion() : ''; } catch {}
    return {
      v: 1,
      t: Date.now(),
      seed: seed(),
      card: cardVersion(),
      st: ver.st || '',
      th: ver.th || '',
      manifest: (manifest && manifest.updated) || '',
      applied: Object.keys(applied || {}).map(k => k + '@' + applied[k]),
      fail: fail || [],
      errors: errRing.slice(),
      flags: {
        mvu: !!window.MVU,
        zod: !!window.z,
        status: !!window.__grayStatusReady,
        phone: !!window.__grayPhoneReady
      }
    };
  }

  async function sendDiag(base, payload) {
    const c = cfg();
    if (c.diag === 'off') return;
    if (c.diag === 'auto' && !(payload.fail && payload.fail.length)) return;
    try {
      await fetch(abs(base, 'diag'), {
        method: 'POST',
        mode: 'cors',
        // text/plain 是"简单请求"，绕开 CORS 预检
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify(payload),
        credentials: 'omit',
        keepalive: true
      });
    } catch { /* 上报失败无所谓 */ }
  }

  // ─────────────────────────────────────────────── 主流程

  async function fetchManifest(c) {
    let lastErr = null;
    for (const base of c.sources) {
      try {
        const txt = await fetchText(abs(base, 'manifest.json'), c.fetchTimeoutMs);
        const m = JSON.parse(txt);
        if (!m || m.schema !== SCHEMA) throw new Error('manifest schema 不支持: ' + (m && m.schema));
        LS.set('hc.remote.last', txt);
        return { manifest: m, base };
      } catch (e) { lastErr = e; }
    }
    const cached = LS.get('hc.remote.last', '');
    if (cached) {
      try {
        const m = JSON.parse(cached);
        warn('联网失败，使用本地缓存 manifest', lastErr && lastErr.message);
        return { manifest: m, base: c.sources[0], cached: true };
      } catch {}
    }
    throw lastErr || new Error('无可用 manifest');
  }

  async function main() {
    const c = cfg();
    if (!c.enabled) { log('已被玩家关闭'); return; }

    const started = Date.now();
    const budget = () => Date.now() - started < c.totalBudgetMs;

    let got;
    try { got = await fetchManifest(c); }
    catch (e) { log('拉取 manifest 失败，原样启动', e && e.message); return; }

    const manifest = got.manifest;
    const base = got.base;

    if (manifest.kill) { log('manifest kill=true，停用远程补丁'); return; }

    // 尽早建状态对象：补丁跑到一半就崩了，也能看到"跑到哪了"
    let state = {
      state: 'running',
      at: Date.now(),
      cached: !!got.cached,
      manifest: { updated: manifest.updated, channel: manifest.channel, patches: (manifest.patches || []).length },
      applied: [],
      failed: []
    };
    挂('__hcx', state);

    const myVer = cardVersion();
    if (manifest.minCardVersion && cmpVer(myVer, manifest.minCardVersion) < 0) {
      log('卡版本 ' + myVer + ' 低于 minCardVersion ' + manifest.minCardVersion + '，不打补丁');
    }

    // 新卡提示：交给卡自己决定怎么展示，loader 不抢 UI
    if (manifest.latestCardVersion && myVer && cmpVer(manifest.latestCardVersion, myVer) > 0) {
      const upd = { latest: manifest.latestCardVersion, mine: myVer };
      挂('__hcx_cardUpdate', upd);
      LS.setJson('hc.remote.update', upd);
      log('有新版卡 ' + manifest.latestCardVersion + '（当前 ' + myVer + '）');
    }

    const appliedMap = LS.json('hc.remote.applied', {}) || {};
    const fail = [];
    const todo = [];

    for (const p of (manifest.patches || [])) {
      if (!p || !p.id) continue;
      if (manifest.minCardVersion && cmpVer(myVer, manifest.minCardVersion) < 0) break;
      if (p.requiresCard && !satisfies(myVer, p.requiresCard)) continue;
      if (p.rolledOutPercent != null && p.rolledOutPercent < 100) {
        const bucket = fnv1a(String(p.id) + '|' + seed()) % 100;
        if (bucket >= p.rolledOutPercent) continue;
      }
      if (appliedMap[p.id] && String(appliedMap[p.id]) === String(p.sha256 || '').slice(0, 8)) continue;
      todo.push(p);
    }

    // regex 合并成一次调用
    const regexes = todo.filter(p => p.mode === 'regex');
    const singles = todo.filter(p => p.mode !== 'regex');
    const newly = [];   // 这次真的打上的（用来告诉玩家改了什么）

    for (const p of singles) {
      if (!budget()) { warn('超时预算，剩余补丁跳过'); break; }
      try { await applyOne(p, base, appliedMap); newly.push(p); log('已应用', p.id); }
      catch (e) {
        fail.push({ id: p.id, err: String((e && e.message) || e).slice(0, 300) });
        state.failed = fail.slice();
        warn('补丁失败', p.id, e && e.message);
      }
    }

    if (regexes.length && budget()) {
      try {
        await runRegexBatch(regexes);
        regexes.forEach(p => { appliedMap[p.id] = String(p.sha256 || '').slice(0, 8) || 'na'; newly.push(p); });
        log('已应用 regex 补丁', regexes.length);
      } catch (e) {
        regexes.forEach(p => fail.push({ id: p.id, err: String((e && e.message) || e).slice(0, 300) }));
        warn('regex 补丁失败', e && e.message);
      }
    }

    LS.setJson('hc.remote.applied', appliedMap);
    if (fail.length) LS.setJson('hc.remote.fail', fail.slice(-20));

    // 通知：manifest 里的公告原样交给卡（卡没接就只有下面的浮层）
    if (manifest.notices && manifest.notices.length) {
      挂('__hcx_notices', manifest.notices);
    }

    // 告诉玩家「这次改了什么」——只在新内容时弹，看过就不再烦
    if (cfg().notify !== 'off') {
      const seen = LS.json('hc.remote.seen', []) || [];
      const items = noticeItems(manifest, newly).filter(i => i && i.id && !seen.includes(i.id));
      if (items.length) {
        showPatchNotice(items, manifest.changelogUrl || cfg().changelogUrl || '');
      }
    }

    state = {
      state: fail.length ? 'partial' : 'ok',
      cached: !!got.cached,
      manifest: { updated: manifest.updated, channel: manifest.channel, patches: (manifest.patches || []).length },
      applied: Object.keys(appliedMap),
      failed: fail,
      cardVersion: myVer,
      at: Date.now()
    };
    挂('__hcx', state);

    if (fail.length) {
      try { await sendDiag(base, collectDiag(manifest, appliedMap, fail)); } catch {}
    }

    log('完成', state.state, '应用', Object.keys(appliedMap).length, '失败', fail.length);
  }

  // ─────────────────────────────────────────────── 启动

  function boot() {
    const d = cfg().delayMs;
    setTimeout(() => { main().catch(e => log('未捕获错误', e && e.message)); }, d);
  }

  if (document.readyState === 'complete' || document.readyState === 'interactive') boot();
  else document.addEventListener('DOMContentLoaded', boot, { once: true });

  // 给手动触发（玩家/我们自己调试用）
  挂('__hcRemoteRun', () => main());
  // 已修过哪些、玩家看过哪条，都放出来给卡/调试用
  挂('__hcxHistory', () => LS.json('hc.remote.history', []));
})();
