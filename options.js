const KEY = 'spotifav-skipper-v1';
const base = () => ({ enabled: true, collapsed: false, useClickSeek: false, tracks: {} });
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (sec) => {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = String(sec % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
};

let state = base();
const toast = (t) => { $('msg').textContent = t; setTimeout(() => ($('msg').textContent = ''), 3500); };
const save = () => chrome.storage.local.set({ [KEY]: state });

function render() {
  const q = $('search').value.trim().toLowerCase();
  const ids = Object.keys(state.tracks).filter((id) => state.tracks[id].label.toLowerCase().includes(q));
  $('list').innerHTML = ids.length
    ? ids.map((id) => {
        const t = state.tracks[id];
        return `<div class="song">
          <h3><span>${id.startsWith('n:') ? esc(t.label) : `<a href="https://open.spotify.com/track/${id}" target="_blank" rel="noopener">${esc(t.label)}</a>`}</span>
          <button data-song="${id}">Delete song</button></h3>
          ${t.rules.map((r, i) => `<div class="rule"><span>${fmt(r.start)} → ${r.end == null ? 'next song' : fmt(r.end)}</span>
            <button data-song="${id}" data-rule="${i}">✕</button></div>`).join('')}
        </div>`;
      }).join('')
    : '<p class="muted">No saved songs yet.</p>';
}

$('list').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const id = b.dataset.song;
  if (b.dataset.rule !== undefined) {
    state.tracks[id].rules.splice(+b.dataset.rule, 1);
    if (!state.tracks[id].rules.length) delete state.tracks[id];
  } else {
    delete state.tracks[id];
  }
  save();
  render();
});

$('search').addEventListener('input', render);

$('export').onclick = () => {
  const blob = new Blob([JSON.stringify(state.tracks, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'spotify-skip-rules.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

$('import').onclick = () => {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'application/json,.json';
  input.onchange = async () => {
    try {
      const data = JSON.parse(await input.files[0].text());
      let n = 0;
      for (const [id, entry] of Object.entries(data)) {
        if (!entry || !Array.isArray(entry.rules)) continue;
        state.tracks[id] = {
          label: String(entry.label || id),
          rules: entry.rules
            .filter((r) => typeof r.start === 'number' && (r.end === null || typeof r.end === 'number'))
            .map((r) => ({ start: r.start, end: r.end })),
        };
        n++;
      }
      save();
      render();
      toast(`Imported ${n} song(s).`);
    } catch (e) {
      toast('Invalid file.');
    }
  };
  input.click();
};

$('wipe').onclick = () => {
  if (!confirm('Delete ALL saved skip ranges?')) return;
  state.tracks = {};
  save();
  render();
};

chrome.storage.local.get(KEY, (r) => {
  state = Object.assign(base(), r[KEY] || {});
  render();
});
chrome.storage.onChanged.addListener((c, area) => {
  if (area === 'local' && c[KEY]) {
    state = Object.assign(base(), c[KEY].newValue || {});
    render();
  }
});
