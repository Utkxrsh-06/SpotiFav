(function () {
  'use strict';

  /* ------------------------------------------------------------------ *
   * Config
   * ------------------------------------------------------------------ */
  const STORE_KEY = 'spotifav-skipper-v1';
  const POLL_MS = 200;        // how often we check playback position
  const SETTLE_MS = 350;      // ignore a new track briefly (position text can be stale)
  const COOLDOWN_MS = 1500;   // minimum gap between two automatic skips
  const RULE_GRACE_MS = 4000; // ignore a rule briefly after skipping it so slight undershoot can advance

  // Spotify changes these now and then. If something stops working, inspect
  // the player bar with DevTools and update the selectors here.
  const SEL = {
    position: '[data-testid="playback-position"]',
    duration: '[data-testid="playback-duration"]',
    progress: '[data-testid="playback-progressbar"]',
    link: '[data-testid="context-item-link"]',
    title: '[data-testid="context-item-info-title"]',
    artist: '[data-testid="context-item-info-artist"]',
    next: '[data-testid="control-button-skip-forward"]',
  };

  /* ------------------------------------------------------------------ *
   * Helpers
   * ------------------------------------------------------------------ */
  const $ = (s, root = document) => root.querySelector(s);

  const toSec = (t) => {
    if (t == null) return NaN;
    t = String(t).trim();
    if (!t) return NaN;
    if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(t)) return NaN;
    return t.split(':').reduce((acc, p) => acc * 60 + parseFloat(p), 0);
  };

  const fmt = (sec) => {
    sec = Math.max(0, Math.round(sec));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const ss = String(s).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
  };

  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /* ------------------------------------------------------------------ *
   * Storage  { enabled, collapsed, useClickSeek, tracks: { id: {label, rules:[{start,end}]} } }
   * end === null means "skip to the next song"
   * ------------------------------------------------------------------ */
  const defaults = () => ({ enabled: true, collapsed: false, useClickSeek: false, seekMethod: 'range', tracks: {} });

  function save() {
    try {
      chrome.storage.local.set({ [STORE_KEY]: state });
    } catch (e) {
      console.warn('[Skipper] could not save', e);
    }
  }

  let state = defaults();
  let loaded = false;

  /* ------------------------------------------------------------------ *
   * Reading the player
   * ------------------------------------------------------------------ */
  // A song is stored under its Spotify track ID when the page exposes it,
  // otherwise under a name key "n:title|artist" (lowercase).
  function keyFor(track) {
    if (track.id && state.tracks[track.id]) return track.id;
    if (state.tracks[track.nameKey]) return track.nameKey;
    return track.key;
  }

  let debugInfo = '';

  // Find the player bar by climbing from the time display until we hit an
  // ancestor that contains an artist link (works even if test-ids change).
  function findBar() {
    let el = $(SEL.position);
    while (el && el !== document.body) {
      if (el.querySelector('a[href*="/artist/"]')) return el;
      el = el.parentElement;
    }
    return $('[data-testid="now-playing-widget"]') || $('[data-testid="now-playing-bar"]') || $('footer');
  }

  function getTrack() {
    const bar = findBar();
    let title = '';
    let artist = '';
    let id = null;
    const src = [];

    if (bar) {
      // Track ID: the title link may be /track/ID or /album/..?highlight=spotify:track:ID
      for (const a of bar.querySelectorAll('a[href]')) {
        const m = a.getAttribute('href').match(/(?:\/track\/|track:|track%3A)([A-Za-z0-9]{22})/);
        if (m) { id = m[1]; break; }
      }

      const titleEl =
        $(SEL.link, bar) ||
        $(SEL.title, bar) ||
        bar.querySelector('a[href*="/track/"], a[href*="/album/"]');
      if (titleEl) { title = titleEl.textContent.trim(); src.push('bar-title'); }

      const artistEls = [...bar.querySelectorAll('a[href*="/artist/"]')];
      if (artistEls.length) {
        artist = artistEls.map((e) => e.textContent.trim()).filter(Boolean).join(', ');
        src.push('bar-artist');
      }
    }

    // Fallback: the browser tab title is "Song • Artist" while a song plays
    if (!title || !artist) {
      const parts = document.title.split(' • ');
      if (parts.length >= 2) {
        title = title || parts[0].trim();
        artist = artist || parts.slice(1).join(' • ').trim();
        src.push('tab-title');
      }
    }

    debugInfo = `bar=${bar ? 'yes' : 'no'} src=${src.join('+') || 'none'} title="${title}" artist="${artist}"`;

    // Ads and an empty player: nothing usable
    if (!title || !artist || /^(advertisement|spotify)$/i.test(title) || /^spotify$/i.test(artist)) return null;

    // Name key uses the first listed artist so both sources agree
    const first = artist.split(',')[0].trim().toLowerCase();
    const nameKey = 'n:' + title.toLowerCase() + '|' + first;
    return { id, nameKey, key: id || nameKey, label: `${title} — ${artist}` };
  }

  const getPos = () => toSec(($(SEL.position) || {}).textContent);
  const getDur = () => toSec(($(SEL.duration) || {}).textContent);

  /* ------------------------------------------------------------------ *
   * Seeking
   * ------------------------------------------------------------------ */
  function seekViaRange(sec, dur) {
    const input = $('input[type="range"]', $(SEL.progress) || document);
    if (!input) return false;
    const min = parseFloat(input.min || 0);
    const max = parseFloat(input.max || 0);
    if (!(max > min)) return false;
    const value = min + (sec / dur) * (max - min);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, String(value));
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  function seekViaClick(sec, dur) {
    const bar = $(SEL.progress);
    if (!bar) return false;
    const r = bar.getBoundingClientRect();
    const x = r.left + (sec / dur) * r.width;
    const y = r.top + r.height / 2;
    const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, pointerId: 1, isPrimary: true };
    ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach((type) => {
      const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
      bar.dispatchEvent(new Ctor(type, opts));
    });
    return true;
  }

  // Most reliable first: set currentTime on Spotify's own media element.
  function seekViaMedia(sec) {
    const dur = getDur();
    const pos = getPos();
    const els = [...document.querySelectorAll('audio, video')].filter(
      (e) => isFinite(e.duration) && e.duration > 0 && (isNaN(dur) || Math.abs(e.duration - dur) < 3)
    );
    if (!els.length) return false;
    els.sort((x, y) => Math.abs(x.currentTime - pos) - Math.abs(y.currentTime - pos));
    els[0].currentTime = sec;
    return true;
  }

  const METHODS = ['range', 'click', 'media'];
  let seeking = false;
  let lastResult = '';
  let recentSkip = null; // { ruleKey, until }

  // Tries each seek method, verifies that playback really moved, and
  // remembers the one that works.
  function seekTo(sec, ruleKey = null) {
    if (seeking) return;
    const dur = getDur();
    if (!(dur > 0)) return;
    sec = Math.min(sec, dur - 1);
    seeking = true;
    let i = Math.max(0, METHODS.indexOf(state.seekMethod));
    let tried = 0;

    const finishFail = () => {
      lastResult = `FAILED (all methods) → ${fmt(sec)}`;
      lastSkipAt = Date.now() + 8000; // back off before retrying
      seeking = false;
    };

    const attempt = () => {
      if (tried >= METHODS.length) return finishFail();
      const m = METHODS[i % METHODS.length];
      let ok = false;
      try {
        if (m === 'media') ok = seekViaMedia(sec);
        else if (m === 'range') ok = seekViaRange(sec, dur);
        else ok = seekViaClick(sec, dur);
      } catch (e) {
        console.warn('[Skipper] seek method failed', m, e);
      }
      if (!ok) {
        tried++;
        i++;
        attempt();
        return;
      }
      setTimeout(() => {
        const now = getPos();
        if (!isNaN(now) && now >= sec - 2) {
          if (state.seekMethod !== m) { state.seekMethod = m; save(); }
          lastResult = `OK via ${m} → ${fmt(sec)}`;
          lastSkipAt = Date.now();
          if (ruleKey) recentSkip = { ruleKey, until: Date.now() + RULE_GRACE_MS };
          seeking = false;
          return;
        }
        tried++;
        i++;
        if (tried >= METHODS.length) return finishFail();
        attempt();
      }, 1100);
    };
    attempt();
  }

  function skipToNextSong() {
    const btn = $(SEL.next);
    if (btn) btn.click();
  }

  /* ------------------------------------------------------------------ *
   * Main loop
   * ------------------------------------------------------------------ */
  let currentId = null;
  let changedAt = 0;
  let lastSkipAt = 0;

  function tick() {
    if (!loaded) return;
    const track = getTrack();
    if (!track) {
      currentId = null;
      return;
    }

    if (track.key !== currentId) {
      currentId = track.key;
      changedAt = Date.now();
      recentSkip = null;
      renderPanel();
    }

    if (!state.enabled) return;
    const entry = state.tracks[keyFor(track)];
    if (!entry || !entry.rules.length) return;

    const now = Date.now();
    if (seeking || now - changedAt < SETTLE_MS || now - lastSkipAt < COOLDOWN_MS) return;

    const pos = getPos();
    const dur = getDur();
    if (isNaN(pos) || isNaN(dur)) return;

    for (const rule of entry.rules) {
      const end = rule.end == null ? dur : rule.end;
      const ruleKey = `${track.key}:${rule.start}:${rule.end}`;
      if (recentSkip && recentSkip.ruleKey === ruleKey && now < recentSkip.until) continue;
      if (pos >= rule.start && pos < end) {
        lastSkipAt = now;
        if (rule.end == null || end >= dur - 1) skipToNextSong();
        else seekTo(end, ruleKey);
        break;
      }
    }
  }

  setInterval(() => {
    try {
      tick();
      updateNowLabel();
    } catch (e) {
      console.warn('[Skipper]', e);
    }
  }, POLL_MS);

  /* ------------------------------------------------------------------ *
   * UI
   * ------------------------------------------------------------------ */
  const css = `
    #sk-panel{position:fixed;right:16px;bottom:110px;width:290px;z-index:99999;background:#181818;color:#fff;
      font:13px/1.4 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;border:1px solid #333;border-radius:12px;
      box-shadow:0 8px 28px rgba(0,0,0,.55);overflow:hidden}
    #sk-panel *{box-sizing:border-box}
    #sk-head{display:flex;align-items:center;justify-content:space-between;padding:8px 12px;background:#242424;cursor:pointer;user-select:none}
    #sk-head b{font-size:13px}
    #sk-body{padding:10px 12px 12px}
    #sk-panel.sk-collapsed #sk-body{display:none}
    .sk-track{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .sk-sub{color:#aaa;font-size:12px;margin:2px 0 8px}
    .sk-row{display:flex;gap:6px;align-items:center;margin-bottom:6px}
    .sk-row label{width:38px;color:#bbb}
    #sk-panel input[type=text]{flex:1;min-width:0;background:#2a2a2a;border:1px solid #444;color:#fff;border-radius:6px;padding:5px 7px}
    #sk-panel button{background:#333;color:#fff;border:0;border-radius:6px;padding:5px 9px;cursor:pointer;font-size:12px}
    #sk-panel button:hover{background:#444}
    #sk-panel button.sk-go{background:#1db954;color:#000;font-weight:700;width:100%;margin:4px 0 8px}
    #sk-panel button.sk-go:hover{background:#1ed760}
    .sk-rule{display:flex;justify-content:space-between;align-items:center;background:#222;border-radius:6px;padding:4px 8px;margin-bottom:4px}
    .sk-foot{display:flex;gap:6px;margin-top:8px;flex-wrap:wrap}
    .sk-msg{color:#f5a623;font-size:12px;min-height:16px}
    .sk-hint{color:#888;font-size:11px;margin-top:6px}
  `;

  const panel = document.createElement('div');
  panel.id = 'sk-panel';
  const style = document.createElement('style');
  style.textContent = css;

  let nowLabelEl = null;
  let msgEl = null;

  function toast(text) {
    if (!msgEl) return;
    msgEl.textContent = text;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => msgEl && (msgEl.textContent = ''), 3500);
  }

  function renderPanel() {
    const track = getTrack();
    const entry = track && state.tracks[keyFor(track)];
    const rules = entry ? entry.rules : [];

    panel.classList.toggle('sk-collapsed', !!state.collapsed);
    panel.innerHTML = `
      <div id="sk-head">
        <b>⏭ Intro Skipper ${state.enabled ? '' : '(off)'}</b>
        <span>${state.collapsed ? '▲' : '▼'}</span>
      </div>
      <div id="sk-body">
        <div class="sk-track">${track ? esc(track.label) : 'No song detected'}</div>
        <div class="sk-sub">Now: <span id="sk-now">–</span> / <span id="sk-dur">–</span></div>
        ${track ? '' : '<div class="sk-hint" id="sk-debug"></div>'}

        <div class="sk-row">
          <label>Start</label><input type="text" id="sk-start" placeholder="0:00">
          <button id="sk-set-start" title="Use current time">now</button>
        </div>
        <div class="sk-row">
          <label>End</label><input type="text" id="sk-end" placeholder="1:00 (blank = next song)">
          <button id="sk-set-end" title="Use current time">now</button>
        </div>
        <button class="sk-go" id="sk-add" ${track ? '' : 'disabled'}>Add skip range</button>

        <div id="sk-rules">
          ${rules.length
            ? rules.map((r, i) => `
              <div class="sk-rule">
                <span>${fmt(r.start)} → ${r.end == null ? 'next song' : fmt(r.end)}</span>
                <button data-del="${i}">✕</button>
              </div>`).join('')
            : '<div class="sk-sub">No skip ranges for this song yet.</div>'}
        </div>

        <div class="sk-msg" id="sk-msg"></div>
        <div class="sk-hint" id="sk-last"></div>

        <div class="sk-foot">
          <button id="sk-toggle">${state.enabled ? 'Turn off' : 'Turn on'}</button>
          <button id="sk-export">Export</button>
          <button id="sk-import">Import</button>
          <button id="sk-clear" ${rules.length ? '' : 'disabled'}>Clear song</button>
          <button id="sk-test">Test seek +20s</button>
        </div>
        <div class="sk-hint">Hotkeys: Alt+1 = set start, Alt+2 = set end, Alt+A = add range</div>
      </div>`;

    nowLabelEl = null;
    msgEl = $('#sk-msg', panel);
    bindPanel();
  }

  function updateNowLabel() {
    const n = $('#sk-now', panel);
    const d = $('#sk-dur', panel);
    if (!n || !d) return;
    const p = getPos();
    const du = getDur();
    const last = $('#sk-last', panel);
    if (last) last.textContent = lastResult ? 'Last seek: ' + lastResult : '';
    const dbg = $('#sk-debug', panel);
    if (dbg) dbg.textContent = debugInfo;
    n.textContent = isNaN(p) ? '–' : fmt(p);
    d.textContent = isNaN(du) ? '–' : fmt(du);
  }

  function setField(id) {
    const el = $(id, panel);
    const p = getPos();
    if (el && !isNaN(p)) el.value = fmt(p);
  }

  function addRule() {
    const track = getTrack();
    if (!track) return toast('No song detected.');
    const startRaw = $('#sk-start', panel).value;
    const endRaw = $('#sk-end', panel).value;

    const start = startRaw.trim() === '' ? 0 : toSec(startRaw);
    const end = endRaw.trim() === '' ? null : toSec(endRaw);

    if (isNaN(start) || (end !== null && isNaN(end))) return toast('Use a time like 1:05');
    if (end !== null && end <= start) return toast('End must be after start.');

    const entry = state.tracks[keyFor(track)] || (state.tracks[keyFor(track)] = { label: track.label, rules: [] });
    entry.label = track.label;
    entry.rules.push({ start, end });
    entry.rules.sort((a, b) => a.start - b.start);
    save();
    renderPanel();
    toast('Saved.');
  }

  function bindPanel() {
    $('#sk-head', panel).onclick = () => {
      state.collapsed = !state.collapsed;
      save();
      renderPanel();
    };
    $('#sk-set-start', panel).onclick = () => setField('#sk-start');
    $('#sk-set-end', panel).onclick = () => setField('#sk-end');
    $('#sk-add', panel).onclick = addRule;

    panel.querySelectorAll('[data-del]').forEach((b) => {
      b.onclick = () => {
        const track = getTrack();
        if (!track) return;
        const entry = state.tracks[keyFor(track)];
        entry.rules.splice(+b.dataset.del, 1);
        if (!entry.rules.length) delete state.tracks[keyFor(track)];
        save();
        renderPanel();
      };
    });

    $('#sk-test', panel).onclick = () => {
      const p = getPos();
      if (!isNaN(p)) seekTo(p + 20);
    };

    $('#sk-toggle', panel).onclick = () => {
      state.enabled = !state.enabled;
      save();
      renderPanel();
    };

    $('#sk-clear', panel).onclick = () => {
      const track = getTrack();
      if (!track) return;
      delete state.tracks[keyFor(track)];
      save();
      renderPanel();
    };

    $('#sk-export', panel).onclick = () => {
      const json = JSON.stringify(state.tracks, null, 2);
      const blob = new Blob([json], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'spotify-skip-rules.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    };

    $('#sk-import', panel).onclick = () => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = 'application/json,.json';
      input.onchange = async () => {
        try {
          const data = JSON.parse(await input.files[0].text());
          let count = 0;
          for (const [id, entry] of Object.entries(data)) {
            if (!entry || !Array.isArray(entry.rules)) continue;
            state.tracks[id] = {
              label: String(entry.label || id),
              rules: entry.rules
                .filter((r) => typeof r.start === 'number' && (r.end === null || typeof r.end === 'number'))
                .map((r) => ({ start: r.start, end: r.end })),
            };
            count++;
          }
          save();
          renderPanel();
          toast(`Imported ${count} song(s).`);
        } catch (e) {
          toast('Invalid file.');
        }
      };
      input.click();
    };

    // Keep Spotify's own keyboard shortcuts from firing while typing in our inputs
    panel.querySelectorAll('input[type=text]').forEach((i) => {
      i.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') addRule();
      });
    });
  }

  // Hotkeys
  document.addEventListener('keydown', (e) => {
    if (!e.altKey) return;
    if (e.key === '1') { setField('#sk-start'); e.preventDefault(); }
    else if (e.key === '2') { setField('#sk-end'); e.preventDefault(); }
    else if (e.key.toLowerCase() === 'a') { addRule(); e.preventDefault(); }
  });

  document.head.appendChild(style);
  document.body.appendChild(panel);

  // Load saved rules (persist across browser restarts)
  chrome.storage.local.get(STORE_KEY, (res) => {
    state = Object.assign(defaults(), (res && res[STORE_KEY]) || {});
    loaded = true;
    renderPanel();
  });

  // Stay in sync with other tabs and the settings page
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[STORE_KEY]) return;
    const next = Object.assign(defaults(), changes[STORE_KEY].newValue || {});
    if (JSON.stringify(next) === JSON.stringify(state)) return;
    state = next;
    renderPanel();
  });
})();
