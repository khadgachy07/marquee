import { api } from './api.js';
import { h, icon, img, clear, debounce, $ } from './util.js';
import { onRoute, start, navigate, parse } from './router.js';
import { hidePreview, emptyState } from './components.js';
import { renderHome, grid } from './views/home.js';
import { showDetail, closeDetail } from './views/detail.js';
import { openPlayer, closePlayer } from './player.js';

const main = $('#main');
const header = $('#header');
let baseKey = null;
let baseDirty = false;
let renderSeq = 0;

// ------------------------------------------------------------------ header
function buildHeader() {
  const links = [
    ['Home', '/browse'], ['TV Shows', '/shows'], ['Movies', '/movies'], ['My List', '/mylist'],
  ];
  const nav = h('nav.nav-links', links.map(([label, path]) => h('a', { href: '#' + path, 'data-path': path }, label)));
  const navMobile = h('div.nav-mobile',
    h('button.nav-mobile-btn', { type: 'button', onclick: (e) => { e.stopPropagation(); navMobile.classList.toggle('open'); } }, 'Browse', icon('chevronDown')),
    h('div.nav-mobile-menu', links.map(([label, path]) => h('a', { href: '#' + path, 'data-path': path }, label))));
  document.addEventListener('click', () => navMobile.classList.remove('open'));

  const input = h('input.search-input', { type: 'search', placeholder: 'Titles, people, genres', 'aria-label': 'Search', autocomplete: 'off' });
  const searchBox = h('div.search-box', h('button.search-toggle', { type: 'button', 'aria-label': 'Search', onclick: () => { searchBox.classList.add('open'); input.focus(); } }, icon('search')), input,
    h('button.search-clear', { type: 'button', 'aria-label': 'Clear search', onclick: () => { input.value = ''; input.focus(); goSearch(''); } }, icon('close')));
  const goSearch = debounce((q) => {
    if (q.trim()) navigate(`/search?q=${encodeURIComponent(q.trim())}`, { replace: parse().parts[0] === 'search' });
    else if (parse().parts[0] === 'search') navigate('/browse', { replace: true });
  }, 250);
  input.addEventListener('input', () => goSearch(input.value));
  input.addEventListener('blur', () => { if (!input.value) searchBox.classList.remove('open'); });
  input.addEventListener('keydown', (e) => { if (e.key === 'Escape') { input.value = ''; input.blur(); goSearch(''); } });

  const avatar = h('div.avatar-sm');
  const menu = h('div.profile-menu',
    h('div.profile-menu-users'),
    h('button', { type: 'button', onclick: () => switchProfile() }, 'Switch Profile'),
    h('hr'),
    h('button', { type: 'button', onclick: async () => { await api.logout(); api.resetServer(); navigate('/profiles'); } }, icon('logout'), 'Sign out of Marquee'),
  );
  const profile = h('div.profile', { tabIndex: 0 }, avatar, icon('chevronDown', 'caret'), menu);

  header.replaceChildren(
    h('a.logo', { href: '#/browse', 'aria-label': 'Home' }, 'MARQUEE'),
    nav, navMobile,
    h('div.header-right', searchBox, profile),
  );
  header._input = input;
  header._searchBox = searchBox;
  header._avatar = avatar;
}

function updateHeader(route) {
  const seg = route.parts[0] || 'browse';
  const path = '/' + seg;
  header.querySelectorAll('[data-path]').forEach(a => a.classList.toggle('active', a.dataset.path === path));
  const label = header.querySelector('.nav-mobile-btn');
  const cur = header.querySelector(`.nav-links [data-path="${path}"]`);
  if (label && cur) label.firstChild.textContent = cur.textContent;
  if (seg === 'search') {
    header._searchBox.classList.add('open');
    const q = route.query.get('q') || '';
    if (document.activeElement !== header._input) header._input.value = q;
  }
  const u = api.user;
  if (u) {
    const src = api.userImage(u, 80);
    header._avatar.replaceChildren(src ? img(src, u.Name) : h('span', u.Name[0]?.toUpperCase()));
    header._avatar.style.setProperty('--hue', hue(u.Name));
  }
}

const onScroll = () => header.classList.toggle('solid', scrollY > 10);
addEventListener('scroll', onScroll, { passive: true });

function hue(s) { let x = 0; for (const c of s || '') x = (x * 31 + c.charCodeAt(0)) % 360; return x; }

// ------------------------------------------------------------------ profiles / login
async function renderProfiles() {
  document.body.classList.add('chromeless');
  const page = h('div.page.profiles-page', h('div.profiles-inner', h('div.spinner')));
  clear(main).append(page);

  let users = [];
  let serverName = '';
  try {
    const info = await api.publicInfo();
    serverName = info.ServerName;
    users = await api.publicUsers();
  } catch (e) {
    return renderServerSetup(page, 'Couldn’t reach your Jellyfin server.');
  }

  const tiles = users.map(u => {
    const src = api.userImage(u, 320);
    return h('button.profile-tile', { type: 'button', onclick: () => pickUser(u) },
      h('div.profile-avatar', { style: { '--hue': hue(u.Name) } }, src ? img(src, u.Name) : h('span', u.Name[0]?.toUpperCase())),
      h('span.profile-name', u.Name));
  });
  tiles.push(h('button.profile-tile.add', { type: 'button', onclick: () => renderLogin(page, '') },
    h('div.profile-avatar', icon('plus')), h('span.profile-name', 'Sign in')));

  page.firstChild.replaceChildren(
    h('h1', 'Who’s watching?'),
    h('div.profile-grid', tiles),
    h('p.server-line', serverName ? `Connected to ${serverName}` : '', ' · ', h('a', { href: '#', onclick: (e) => { e.preventDefault(); renderServerSetup(page); } }, 'Change server')),
  );

  function pickUser(u) {
    if (!u.HasPassword && !u.HasConfiguredPassword) {
      api.login(u.Name, '').then(enterApp).catch(() => renderLogin(page, u.Name));
    } else renderLogin(page, u.Name, u);
  }
}

function renderLogin(page, username, user) {
  const nameInput = h('input', { type: 'text', placeholder: 'Username', value: username || '', autocomplete: 'username', required: true });
  const pwInput = h('input', { type: 'password', placeholder: 'Password', autocomplete: 'current-password' });
  const err = h('p.form-error');
  const btn = h('button.btn.btn-red', { type: 'submit' }, 'Sign In');
  const form = h('form.login-form', {
    onsubmit: async (e) => {
      e.preventDefault();
      btn.disabled = true; err.textContent = '';
      try { await api.login(nameInput.value.trim(), pwInput.value); enterApp(); }
      catch (e2) { err.textContent = e2.status === 401 ? 'Incorrect username or password.' : 'Couldn’t sign in. Is the server reachable?'; btn.disabled = false; }
    },
  },
    user ? h('div.login-user', h('div.profile-avatar.small', { style: { '--hue': hue(user.Name) } },
      api.userImage(user, 160) ? img(api.userImage(user, 160), user.Name) : h('span', user.Name[0]?.toUpperCase())), h('span', user.Name)) : nameInput,
    pwInput, err, btn,
    h('button.link-btn', { type: 'button', onclick: () => renderProfiles() }, '← Back to profiles'),
  );
  if (user) nameInput.value = user.Name;
  page.firstChild.replaceChildren(h('h1', 'Sign In'), form);
  (user ? pwInput : nameInput).focus();
}

function renderServerSetup(page, message) {
  const input = h('input', { type: 'url', placeholder: 'http://192.168.1.10:8096', value: api.server.startsWith('/') ? '' : api.server });
  const err = h('p.form-error', message || '');
  const form = h('form.login-form', {
    onsubmit: async (e) => {
      e.preventDefault();
      const prev = api.server;
      api.setServer(input.value.trim() || window.MARQUEE_CONFIG?.serverUrl || '/jellyfin');
      try { await api.publicInfo(); renderProfiles(); }
      catch { api.setServer(prev); err.textContent = 'No Jellyfin server answered at that address.'; }
    },
  },
    h('p.hint', 'Leave empty to use the built-in proxy (recommended). Otherwise enter your Jellyfin URL.'),
    input, err, h('button.btn.btn-red', { type: 'submit' }, 'Connect'));
  page.firstChild.replaceChildren(h('h1', 'Connect to Jellyfin'), form);
}

async function switchProfile() {
  await api.logout();
  navigate('/profiles');
}

function enterApp() {
  baseKey = null;
  navigate('/browse');
}

// ------------------------------------------------------------------ base views
async function renderBase(route) {
  const seg = route.parts[0] || 'browse';
  const key = seg === 'search' ? 'search' : route.raw;
  if (key === baseKey && !baseDirty) {
    if (seg === 'search') renderSearchResults(route.query.get('q') || '');
    return;
  }
  baseKey = key; baseDirty = false;
  const seq = ++renderSeq;
  document.body.classList.remove('chromeless');
  hidePreview(true);
  const holder = h('div.view');
  clear(main).append(holder);
  scrollTo(0, 0);

  try {
    if (seg === 'browse') await renderHome(holder, { kind: 'all' });
    else if (seg === 'movies') await renderHome(holder, { kind: 'movies', genre: route.query.get('genre') });
    else if (seg === 'shows') await renderHome(holder, { kind: 'shows', genre: route.query.get('genre') });
    else if (seg === 'mylist') renderMyList(holder);
    else if (seg === 'person' && route.parts[1]) renderPerson(holder, route.parts[1]);
    else if (seg === 'search') { renderSearchShell(holder); renderSearchResults(route.query.get('q') || ''); }
    else navigate('/browse', { replace: true });
  } catch (e) {
    console.error(e);
    if (seq === renderSeq) holder.append(emptyState('Something went wrong', 'Couldn’t load your library. Check that Jellyfin is running.'));
  }
}

function renderMyList(root) {
  root.append(h('div.page.list-page', h('div.sub-header', h('h1', 'My List')),
    grid((s) => api.items({ isFavorite: true, includeItemTypes: 'Movie,Series,BoxSet', sortBy: 'DateCreated', sortOrder: 'Descending', startIndex: s, limit: 60 }),
      { empty: emptyState('Your list is empty', 'Add shows and movies with the + button to find them here.') })));
}

/** Everything in the library with one actor / director, newest first. */
function renderPerson(root, id) {
  const title = h('h1');
  const head = h('div.sub-header', title);
  root.append(h('div.page.list-page', head,
    grid((s) => api.items({ personIds: id, includeItemTypes: 'Movie,Series', sortBy: 'PremiereDate,SortName', sortOrder: 'Descending', startIndex: s, limit: 60 }),
      { empty: emptyState('Nothing found', 'No titles in your library feature this person.') })));
  api.item(id).then((p) => {
    title.textContent = p.Name;
    const src = p.ImageTags?.Primary && api.image(p.Id, 'Primary', { width: 160, tag: p.ImageTags.Primary });
    if (src) head.prepend(h('div.profile-avatar.small.person-photo', img(src, p.Name)));
  }).catch(() => { title.textContent = 'Titles'; });
}

let searchResults = null, searchAbort = null, searchGenres = null;
function renderSearchShell(root) {
  searchResults = h('div.search-results');
  searchGenres = api.genres(undefined, 'Movie,Series').catch(() => []);
  root.append(h('div.page.search-page', searchResults));
}

async function renderSearchResults(q) {
  if (!searchResults) return;
  searchAbort?.abort();
  const ctrl = searchAbort = new AbortController();
  if (!q) {
    clear(searchResults).append(h('h2.search-label', 'Explore something new'),
      grid(() => api.items({ includeItemTypes: 'Movie,Series', sortBy: 'Random', limit: 36 }).then(r => ({ Items: r.Items, TotalRecordCount: r.Items.length }))));
    return;
  }
  try {
    const items = await api.search(q, { signal: ctrl.signal });
    if (ctrl.signal.aborted) return;
    const more = (params) => api.items({ ...params, includeItemTypes: 'Movie,Series', limit: 60 }, { signal: ctrl.signal }).then(r => r.Items);
    const personIds = items.length ? [] : await api.peopleIds(q, { signal: ctrl.signal });
    const people = personIds.length ? await more({ personIds }) : [];
    const term = q.toLowerCase(), genres = await searchGenres;
    // A full genre name adds that genre after any title matches; part of one only counts when nothing else matched.
    const genre = genres.find(g => g.Name.toLowerCase() === term)
      || (!items.length && !people.length && genres.find(g => g.Name.toLowerCase().includes(term)));
    const inGenre = genre ? await more({ genres: genre.Name, sortBy: 'SortName' }) : [];
    if (ctrl.signal.aborted) return;
    const list = [...new Map([...items, ...people, ...inGenre].map(i => [i.Id, i])).values()];
    clear(searchResults);
    if (!list.length) searchResults.append(emptyState(`No results for “${q}”`, 'Try a different title, actor, or genre.'));
    else searchResults.append(h('h2.search-label', `Results for “${q}”`), grid(() => Promise.resolve({ Items: list, TotalRecordCount: list.length })));
  } catch (e) {
    if (ctrl.signal.aborted) return;
    console.warn(e);
    clear(searchResults).append(emptyState('Couldn’t search', 'Check that Jellyfin is running, then try again.'));
  }
}

// ------------------------------------------------------------------ routing
onRoute(async (route) => {
  const seg = route.parts[0] || '';
  if (!api.loggedIn && seg !== 'profiles') { navigate('/profiles', { replace: true }); return; }
  if (seg === 'profiles') {
    closePlayer(); closeDetail();
    baseKey = null;
    header.hidden = true;
    renderProfiles();
    return;
  }
  if (api.loggedIn && !header.firstChild) buildHeader();
  header.hidden = false;
  updateHeader(route);

  if (seg === 'watch') {
    closeDetail({ restoreFocus: false }); // a focused card behind the player would react to Enter
    hidePreview(true);
    openPlayer(route.parts[1], route.query);
    return;
  }
  if (closePlayer()) { document.title = 'Marquee'; baseDirty = true; }

  if (seg === 'title') {
    if (!baseKey) await renderBase(parse('#/browse'));
    showDetail(route.parts[1]);
    return;
  }
  closeDetail();
  if (!seg) { navigate('/browse', { replace: true }); return; }
  renderBase(route);
});

window.addEventListener('mq:unauthorized', () => navigate('/profiles'));
window.addEventListener('mq:favorite', () => { if (baseKey === '/mylist') baseDirty = true; });

if (api.loggedIn) buildHeader();
start();
