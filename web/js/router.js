// Hash router. Routes are like "/browse", "/title/:id", "/watch/:id?t=0".
const listeners = new Set();

export function parse(hash = location.hash) {
  const raw = hash.replace(/^#/, '') || '/';
  const [path, qs] = raw.split('?');
  const parts = path.split('/').filter(Boolean);
  return { path, parts, query: new URLSearchParams(qs || ''), raw };
}

export function navigate(path, { replace = false } = {}) {
  const target = '#' + path;
  if (location.hash === target) return;
  if (replace) {
    history.replaceState(history.state, '', target);
    emit();
  } else location.hash = path;
}

// How many in-app history entries sit behind the current one. Stored in history.state,
// so it stays right on back/forward and reload, and back() never leaves the app.
let depth = 0;

export function back(fallback = '/browse') {
  if (depth > 0) history.back();
  else navigate(fallback, { replace: true });
}

export function onRoute(fn) { listeners.add(fn); }

function emit() {
  const r = parse();
  for (const fn of listeners) fn(r);
}

window.addEventListener('hashchange', () => {
  const d = history.state?.mqDepth;
  if (d == null) { // a new entry (link, navigate, typed URL)
    depth++;
    history.replaceState({ ...history.state, mqDepth: depth }, '');
  } else depth = d;
  emit();
});

export function start() {
  depth = history.state?.mqDepth ?? 0;
  history.replaceState({ ...history.state, mqDepth: depth }, '');
  emit();
}
