const KEY = 'spotifav-skipper-v1';
const cb = document.getElementById('enabled');
chrome.storage.local.get(KEY, (r) => {
  const s = r[KEY] || { enabled: true, tracks: {} };
  cb.checked = s.enabled !== false;
});
cb.addEventListener('change', () => {
  chrome.storage.local.get(KEY, (r) => {
    const s = Object.assign({ enabled: true, collapsed: false, useClickSeek: false, tracks: {} }, r[KEY] || {});
    s.enabled = cb.checked;
    chrome.storage.local.set({ [KEY]: s });
  });
});
document.getElementById('manage').addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
  window.close();
});
