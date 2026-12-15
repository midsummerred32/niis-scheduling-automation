/* Playwright-backed shim for the OpenCode tools.browser API used by the
 * ported automation source. Keeps the original script nearly unchanged. */

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function createTools(context, opts) {
  opts = opts || {};
  var pages = new Map();      // tabID -> Page
  var metas = new Map();      // tabID -> { dialogs: [] }
  var nextId = 1;

  function addPage(page, id) {
    var existing = null;
    pages.forEach(function (p, k) { if (p === page) existing = k; });
    if (existing) return existing;
    id = id || ("t" + (nextId++));
    pages.set(id, page);
    var meta = { dialogs: [] };
    metas.set(id, meta);
    page.on('dialog', function (d) {
      meta.dialogs.push(String(d.message() || ''));
      d.accept().catch(function () {});
    });
    page.on('close', function () {
      pages.delete(id);
      metas.delete(id);
    });
    return id;
  }

  function getPage(tabID) {
    var p = pages.get(tabID);
    if (!p) throw new Error("Unknown tab " + tabID);
    return p;
  }

  async function evalOn(target, script) {
    try {
      return await target.evaluate(script);
    } catch (e) {
      /* Fallback for snippets that are statements rather than expressions. */
      return await target.evaluate(function (s) { return (0, eval)(s); }, script);
    }
  }

  var tools = {
    browser: {
      tabs: {
        list: async function () {
          return { connected: true, tabs: Array.from(pages.keys()) };
        },
        open: async function (o) {
          o = o || {};
          var page = await context.newPage();
          var id = addPage(page);
          if (o.url) {
            try { await page.goto(o.url, { waitUntil: 'domcontentloaded', timeout: 20000 }); } catch (e) {}
          }
          if (o.focus) { try { await page.bringToFront(); } catch (e) {} }
          return { id: id };
        },
        close: async function (o) {
          var p = pages.get(o && o.tabID);
          if (p) { try { await p.close(); } catch (e) {} }
          pages.delete(o && o.tabID);
          metas.delete(o && o.tabID);
          return { ok: true };
        }
      },
      navigate: async function (o) {
        var p = getPage(o.tabID);
        try { await p.goto(o.url, { waitUntil: 'domcontentloaded', timeout: 20000 }); } catch (e) {}
        return { ok: true };
      },
      evaluate: async function (o) {
        var p = getPage(o.tabID);
        var target = p;
        if (o.frameID) {
          var metaF = metas.get(o.tabID);
          var fr = metaF && metaF.frames && metaF.frames[o.frameID];
          if (!fr) throw new Error("Unknown frame " + o.frameID);
          target = fr;
        }
        var value = await evalOn(target, o.script);
        return { value: value };
      },
      wait: async function (o) {
        var ms = Math.max(0, Math.min(Number(o.delayMs) || 0, 30000));
        if (ms) await sleep(ms);
        return { ok: true };
      },
      dialog: async function (o) {
        var meta = metas.get(o && o.tabID);
        if (!meta) return { dialog: null };
        if (o.action === 'get') {
          return { dialog: meta.dialogs.length ? { message: meta.dialogs[0] } : null };
        }
        if (o.action === 'accept') { meta.dialogs.shift(); return { ok: true }; }
        return { ok: true };
      },
      frames: async function (o) {
        var p = getPage(o.tabID);
        var meta = metas.get(o.tabID);
        if (!meta.frames) meta.frames = {};
        var list = [];
        var all = p.frames();
        for (var i = 0; i < all.length; i++) {
          var fid = "f" + i;
          meta.frames[fid] = all[i];
          var name = "";
          try { name = all[i].name() || ""; } catch (e) {}
          var url = "";
          try { url = all[i].url() || ""; } catch (e) {}
          list.push({ id: fid, name: name, url: url });
        }
        return { frames: list };
      },
      snapshot: async function (o) {
        var p = getPage(o.tabID);
        var content = await p.evaluate(function () {
          var old = document.querySelectorAll('[data-niis-ref]');
          for (var i = 0; i < old.length; i++) old[i].removeAttribute('data-niis-ref');
          var els = Array.prototype.slice.call(document.querySelectorAll('input,textarea,[contenteditable="true"]'));
          var out = [];
          var n = 0;
          els.forEach(function (el) {
            var st = window.getComputedStyle(el);
            if (st.display === 'none' || st.visibility === 'hidden') return;
            if (el.disabled) return;
            var r = el.getBoundingClientRect();
            if (r.width === 0 && r.height === 0) return;
            n++;
            var ref = 'e' + n;
            el.setAttribute('data-niis-ref', ref);
            var label = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || '').trim();
            if (/name or phone number/i.test(label)) label = 'Type a name or phone number';
            out.push('@' + ref + ' [textbox] "' + label.replace(/"/g, '\\"') + '"');
          });
          return out.join('\n');
        });
        return { content: String(content || '').slice(0, o.maxChars || 30000) };
      },
      fill: async function (o) {
        var p = getPage(o.tabID);
        var ref = String(o.ref || '').replace(/^@/, '');
        var sel = '[data-niis-ref="' + ref.replace(/"/g, '\\"') + '"]';
        try {
          await p.locator(sel).first().fill(String(o.text == null ? '' : o.text), { timeout: 5000 });
        } catch (e) {
          await p.evaluate(function (a) {
            var el = document.querySelector(a.sel);
            if (!el) throw new Error('no-ref');
            var proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
            var setter = Object.getOwnPropertyDescriptor(proto, 'value');
            if (setter && setter.set) setter.set.call(el, a.text); else el.value = a.text;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }, { sel: sel, text: String(o.text == null ? '' : o.text) });
        }
        return { ok: true };
      }
    },
    automation: {
      list: async function () {
        if (opts.automation && opts.automation.list) return await opts.automation.list();
        return { now: new Date().toISOString(), automations: [] };
      }
    }
  };

  /* Occasionally a new page opens via target=_blank/popup; register it so it
   * is visible to tabs.list/close and dialog handling. */
  if (context && context.on) {
    context.on('page', function (pg) {
      var known = false;
      pages.forEach(function (p) { if (p === pg) known = true; });
      if (!known) addPage(pg);
    });
  }

  return tools;
}

module.exports = { createTools: createTools, sleep: sleep };
