import { api, FIELDS } from '../api.js';
import { h, shuffle } from '../util.js';
import { hero, row, card, emptyState } from '../components.js';

const MEDIA_TYPES = { movies: 'Movie', tvshows: 'Series' };

async function pickHero(types, parentId) {
  const base = { includeItemTypes: types, imageTypes: 'Backdrop', sortBy: 'Random', limit: 1, fields: FIELDS, parentId };
  let r = await api.items({ ...base, isPlayed: false });
  if (!r.Items?.length) r = await api.items(base);
  return r.Items?.[0] || null;
}

async function becauseYouWatched(types) {
  const r = await api.items({ includeItemTypes: 'Movie,Episode', isPlayed: true, sortBy: 'DatePlayed', sortOrder: 'Descending', limit: 1 });
  let seed = r.Items?.[0];
  if (!seed) return null;
  if (seed.Type === 'Episode' && seed.SeriesId) seed = { Id: seed.SeriesId, Name: seed.SeriesName, Type: 'Series' };
  if (types && !types.split(',').includes(seed.Type)) return null;
  return seed;
}

/** Home page ("browse") and the Movies / TV Shows pages share this builder. */
export async function renderHome(root, { kind = 'all', genre } = {}) {
  const types = kind === 'movies' ? 'Movie' : kind === 'shows' ? 'Series' : 'Movie,Series';
  let failure = null;
  const views = await api.views().catch(e => { failure = e; return []; });
  const libs = views.filter(v => MEDIA_TYPES[v.CollectionType] && (kind === 'all' || MEDIA_TYPES[v.CollectionType] === types));

  const page = h('div.page.home');
  root.append(page);

  if (kind !== 'all') page.append(subHeader(kind, genre));

  if (genre) {
    page.classList.add('with-grid');
    page.append(grid((start) => api.items({ includeItemTypes: types, genres: genre, sortBy: 'SortName', startIndex: start, limit: 60 })));
    return;
  }

  const heroItem = await pickHero(types).catch(e => { failure = e; return null; });
  if (heroItem) page.append(hero(heroItem));
  else page.classList.add('no-hero');

  const rows = h('div.rows');
  page.append(rows);

  if (!libs.length && !heroItem) {
    if (failure) throw failure; // not empty, unreachable: the caller shows the error message
    rows.append(emptyState('Nothing here yet', 'Your Jellyfin libraries look empty, or this user has no access to them.'));
    return;
  }

  const name = api.user?.Name;
  if (kind !== 'movies') rows.append(row(`Continue Watching for ${name}`, () => api.resume(20).then(items =>
    kind === 'shows' ? items.filter(i => i.Type === 'Episode') : items), { eager: true }));
  else rows.append(row(`Continue Watching for ${name}`, () => api.resume(20).then(items => items.filter(i => i.Type === 'Movie')), { eager: true }));

  if (kind !== 'movies') rows.append(row('Next Up', () => api.nextUp(20), { eager: true }));

  rows.append(row('My List', () => api.items({ isFavorite: true, includeItemTypes: kind === 'shows' ? types : `${types},BoxSet`, sortBy: 'DateCreated', sortOrder: 'Descending', limit: 30 }).then(r => r.Items)));

  for (const lib of libs) {
    const label = libs.length > 1 || kind === 'all' ? `New in ${lib.Name}` : 'Recently Added';
    rows.append(row(label, () => api.latest(lib.Id, 30)));
  }

  rows.append(row(kind === 'shows' ? 'Top 10 Shows' : kind === 'movies' ? 'Top 10 Movies' : 'Top 10 in Your Library',
    () => api.items({ includeItemTypes: types, sortBy: 'CommunityRating', sortOrder: 'Descending', limit: 10, hasOverview: true }).then(r => r.Items),
    { variant: 'poster', ranked: true }));

  if (kind !== 'shows') rows.append(row('Collections', () => api.items({ includeItemTypes: 'BoxSet', sortBy: 'Random', limit: 24 }).then(r => r.Items), { variant: 'poster' }));

  becauseYouWatched(types).then(seed => {
    if (!seed) return;
    const r = row(`Because You Watched ${seed.Name}`, () => api.similar(seed.Id, 20));
    rows.insertBefore(r, rows.children[4] || null);
  }).catch(() => {});

  const genres = await api.genres(undefined, types).catch(() => []);
  for (const g of shuffle(genres).slice(0, 14)) {
    rows.append(row(g.Name, () => api.items({ genres: g.Name, includeItemTypes: types, sortBy: 'Random', limit: 24 }).then(r => r.Items)));
  }

  rows.append(row('Hidden Gems', () => api.items({ includeItemTypes: types, isPlayed: false, sortBy: 'Random', limit: 24, minCommunityRating: 7 }).then(r => r.Items)));
}

function subHeader(kind, genre) {
  const label = kind === 'movies' ? 'Movies' : 'TV Shows';
  const select = h('select.genre-select', { 'aria-label': 'Genres' }, h('option', { value: '' }, 'Genres'));
  api.genres(undefined, kind === 'movies' ? 'Movie' : 'Series').then(gs => {
    for (const g of gs) select.append(h('option', { value: g.Name, selected: g.Name === genre }, g.Name));
  }).catch(() => {}); // the dropdown just stays empty
  select.onchange = () => {
    const base = kind === 'movies' ? '/movies' : '/shows';
    location.hash = select.value ? `${base}?genre=${encodeURIComponent(select.value)}` : base;
  };
  return h('div.sub-header', h('h1', genre ? h('span', h('a', { href: kind === 'movies' ? '#/movies' : '#/shows' }, label), h('span.crumb', ' › '), genre) : label), select);
}

/** Infinite-scroll grid of landscape cards. loadPage(startIndex) → {Items, TotalRecordCount} */
export function grid(loadPage, { variant = 'landscape', empty } = {}) {
  const wrap = h('div.grid-wrap');
  const g = h('div.grid');
  const sentinel = h('div.grid-sentinel');
  wrap.append(g, sentinel);
  let start = 0, total = Infinity, busy = false;

  const more = async () => {
    if (busy || start >= total) return;
    busy = true;
    try {
      const r = await loadPage(start);
      const items = r.Items || r;
      total = r.TotalRecordCount ?? items.length;
      if (!items.length && start === 0) wrap.replaceChildren(empty || emptyState('Nothing found'));
      items.forEach(it => g.append(card(it, { variant })));
      start += items.length;
      if (!items.length) total = start;
    } catch (e) {
      console.warn('grid page failed', e);
      if (start === 0) wrap.replaceChildren(emptyState('Couldn’t load this list', 'Check that Jellyfin is running, then reload.'));
      total = start; // stop asking for more pages
      return;
    } finally { busy = false; }
    if (start < total && sentinel.getBoundingClientRect().top < innerHeight + 800) more();
  };
  const io = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) more(); }, { rootMargin: '800px 0px' });
  io.observe(sentinel);
  more();
  return wrap;
}
