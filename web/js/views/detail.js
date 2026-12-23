import { api } from '../api.js';
import { h, icon, img, runtime, progressPct, clear, toast } from '../util.js';
import { metaLine, favButton, play, openDetail, emptyState, removeFromResume, dropResume } from '../components.js';
import { back } from '../router.js';

let current = null;

// While a title is open, the page behind it can't be focused or clicked.
const setBehindInert = (on) => { for (const el of document.querySelectorAll('#header, #main')) el.inert = on; };

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && current && !e.repeat) { e.preventDefault(); back(); }
});

export function closeDetail({ restoreFocus = true } = {}) {
  if (!current) return;
  const { overlay, opener } = current;
  current = null;
  setBehindInert(false);
  if (restoreFocus) opener?.focus({ preventScroll: true });
  overlay.classList.remove('open');
  document.documentElement.classList.remove('modal-open');
  setTimeout(() => overlay.remove(), 300);
}

export async function showDetail(id) {
  if (current?.id === id) return;
  const prevOverlay = current?.overlay;
  const opener = current?.opener || document.activeElement;
  current = null;
  if (prevOverlay) prevOverlay.remove();

  const modal = h('div.modal', { role: 'dialog', 'aria-modal': 'true', tabIndex: -1 }, h('div.modal-loading', h('div.spinner')));
  const overlay = h('div.modal-overlay', modal);
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) back(); });
  document.body.append(overlay);
  document.documentElement.classList.add('modal-open');
  requestAnimationFrame(() => overlay.classList.add('open'));
  const state = { id, overlay, opener };
  current = state;
  setBehindInert(true);
  modal.focus({ preventScroll: true });

  let item;
  try { item = await api.item(id); } catch (e) {
    clear(modal).append(h('div.modal-error', 'Couldn’t load this title.'), closeBtn());
    return;
  }
  if (current !== state) return;
  build(modal, item);
  overlay.scrollTop = 0;
}

function closeBtn() {
  return h('button.modal-close', { type: 'button', 'aria-label': 'Close', onclick: () => back() }, icon('close'));
}

async function build(modal, item) {
  modal.setAttribute('aria-label', item.Name);
  const isSeries = item.Type === 'Series';
  const logo = api.logo(item, 700);
  const bd = api.backdrop(item, 1280);
  const pos = item.UserData?.PlaybackPositionTicks || 0;

  // For series, figure out which episode "Play" should start.
  const playBtn = h('button.btn.btn-play', { type: 'button' }, icon('play'), pos ? 'Resume' : 'Play');
  let playTarget = item;
  playBtn.onclick = () => play(playTarget);
  const playSub = h('div.play-sub');

  const playedBtn = h('button.circle-btn', { type: 'button', title: 'Mark as watched' }, icon('thumb'));
  const setPlayedUI = (p) => { playedBtn.classList.toggle('active', p); playedBtn.title = p ? 'Mark as unwatched' : 'Mark as watched'; };
  setPlayedUI(!!item.UserData?.Played);
  const showNoResume = () => {
    restartBtn?.remove(); clearResumeBtn?.remove(); progressEl?.replaceWith(playSub);
    playBtn.replaceChildren(icon('play'), 'Play');
  };
  playedBtn.onclick = async () => {
    const next = !item.UserData?.Played;
    setPlayedUI(next);
    try { await api.setPlayed(item.Id, next); item.UserData.Played = next; toast(next ? 'Marked as watched' : 'Marked as unwatched'); }
    catch { setPlayedUI(!next); return; }
    // Jellyfin drops the resume point either way.
    dropResume(item);
    if (!isSeries) showNoResume();
    else if (modal.isConnected) { build(modal, item); modal.focus({ preventScroll: true }); } // every episode changed
  };

  const restartBtn = pos && !isSeries ? h('button.circle-btn', { type: 'button', title: 'Play from beginning', onclick: () => play(item, { fromStart: true }) }, icon('rewind')) : null;
  const clearResumeBtn = pos && !isSeries ? h('button.circle-btn', { type: 'button', title: 'Remove from Continue Watching', 'aria-label': 'Remove from Continue Watching',
    onclick: async () => {
      if (await removeFromResume(item)) showNoResume();
    } }, icon('close')) : null;

  const pct = progressPct(item);
  const progressEl = !isSeries && pct > 0 && pct < 100 ? h('div.modal-progress', h('div.progress', h('div', { style: { width: pct + '%' } })),
    h('span', `${runtime(item.RunTimeTicks - pos)} left`)) : null;
  const head = h('div.modal-hero',
    bd ? img(bd, '', 'modal-bd') : h('div.modal-bd.empty'),
    h('div.modal-hero-fade'),
    h('div.modal-hero-content',
      logo ? h('div.modal-logo', img(logo, item.Name)) : h('h1.modal-title', item.Name),
      h('div.modal-actions', playBtn, favButton(item), playedBtn, restartBtn, clearResumeBtn),
      progressEl || playSub,
    ),
    closeBtn(),
  );

  const cast = (item.People || []).filter(p => p.Type === 'Actor').slice(0, 6);
  const directors = (item.People || []).filter(p => p.Type === 'Director');
  const people = (list) => list.flatMap((p, i) => [i ? ', ' : null, p.Id ? h('a', { href: `#/person/${p.Id}` }, p.Name) : p.Name]);
  const info = h('div.modal-info',
    h('div.modal-main',
      metaLine(item),
      item.Taglines?.[0] ? h('p.tagline', item.Taglines[0]) : null,
      h('p.overview', item.Overview || ''),
    ),
    h('div.modal-side',
      cast.length ? h('p', h('span.label', 'Cast: '), people(cast)) : null,
      item.Genres?.length ? h('p', h('span.label', 'Genres: '), item.Genres.join(', ')) : null,
      directors.length ? h('p', h('span.label', directors.length > 1 ? 'Directors: ' : 'Director: '), people(directors)) : null,
      item.Studios?.length ? h('p', h('span.label', 'Studio: '), item.Studios.map(s => s.Name).join(', ')) : null,
    ),
  );

  const sections = h('div.modal-sections');
  clear(modal).append(head, info, sections);

  if (isSeries) {
    const epSection = h('section.episodes');
    sections.append(epSection);
    buildEpisodes(epSection, item).then((next) => {
      if (next) {
        playTarget = next;
        const resume = next.UserData?.PlaybackPositionTicks;
        playBtn.lastChild.textContent = resume ? 'Resume' : 'Play';
        playSub.textContent = `${resume ? 'Continue' : 'Start'} S${next.ParentIndexNumber}:E${next.IndexNumber} “${next.Name}”`;
      }
    }).catch(() => epSection.append(emptyState('Couldn’t load episodes')));
  }

  if (item.Type === 'BoxSet') {
    // recursive: false, so a collection holding a series lists the series, not every episode
    api.items({ parentId: item.Id, recursive: false, sortBy: 'ProductionYear,SortName' }).then((r) => {
      if (!r.Items?.length) return;
      sections.prepend(h('section.more-like', h('h3', 'In This Collection'), h('div.similar-grid', r.Items.map(similarCard))));
    }).catch(() => sections.prepend(emptyState('Couldn’t load this collection')));
  }

  api.similar(item.Id, 12).then((items) => {
    if (!items.length) return;
    sections.append(h('section.more-like',
      h('h3', 'More Like This'),
      h('div.similar-grid', items.map(similarCard)),
    ));
  }).catch(() => {});
}

function similarCard(it) {
  const art = api.landscape(it, 400);
  const el = h('div.similar-card', { tabIndex: 0 },
    h('div.similar-art', img(art.src, it.Name),
      h('button.similar-play', { type: 'button', title: 'Play', onclick: (e) => { e.stopPropagation(); play(it); } }, icon('play')),
      it.RunTimeTicks ? h('span.similar-dur', runtime(it.RunTimeTicks)) : null),
    h('div.similar-body',
      h('div.similar-top', h('div', h('div.similar-name', it.Name), h('div.meta-small', it.OfficialRating ? h('span.rating-badge', it.OfficialRating) : null, it.ProductionYear ? h('span', String(it.ProductionYear)) : null)), favButton(it)),
      h('p', it.Overview || ''),
    ),
  );
  el.onclick = () => openDetail(it);
  el.onkeydown = (e) => { if (e.key === 'Enter' && e.target === el) openDetail(it); };
  return el;
}

async function buildEpisodes(section, series) {
  const [seasons, nextUp] = await Promise.all([
    api.seasons(series.Id),
    api.nextUp(1, series.Id).catch(() => []),
  ]);
  if (!seasons.length) return null;

  // Prefer a resumable episode from this series over plain next-up.
  let target = nextUp[0] || null;
  try {
    const res = await api.items({ parentId: series.Id, includeItemTypes: 'Episode', filters: 'IsResumable', sortBy: 'DatePlayed', sortOrder: 'Descending', limit: 1 });
    if (res.Items?.[0]) target = res.Items[0];
  } catch {}

  let seasonId = target?.SeasonId || seasons.find(s => (s.IndexNumber ?? 0) > 0)?.Id || seasons[0].Id;
  const select = h('select.season-select', { 'aria-label': 'Season' },
    seasons.map(s => h('option', { value: s.Id, selected: s.Id === seasonId }, s.Name + (s.ChildCount ? ` (${s.ChildCount} Episodes)` : ''))));
  const list = h('div.episode-list');
  section.append(h('div.episodes-head', h('h3', 'Episodes'), seasons.length > 1 ? select : h('span.season-name', seasons[0].Name)), list);

  let loadSeq = 0; // only the latest season pick may fill the list
  const load = async (sid) => {
    const seq = ++loadSeq;
    list.classList.add('loading');
    try {
      const eps = await api.episodes(series.Id, sid);
      if (seq === loadSeq) list.replaceChildren(...eps.map(ep => episodeRow(ep, target?.Id === ep.Id)));
    } catch {
      if (seq === loadSeq) list.replaceChildren(emptyState('Couldn’t load episodes'));
    } finally {
      if (seq === loadSeq) list.classList.remove('loading');
    }
  };
  select.onchange = () => load(select.value);
  await load(seasonId);

  if (!target) {
    const first = await api.episodes(series.Id, seasonId).catch(() => []);
    target = first[0] || null;
  }
  return target;
}

function episodeRow(ep, highlight) {
  const pct = progressPct(ep);
  const el = h('div.episode', { tabIndex: 0, class: highlight ? 'current' : null },
    h('div.ep-index', ep.IndexNumber != null ? String(ep.IndexNumber) : ''),
    h('div.ep-thumb', img(api.landscape(ep, 400).src, ep.Name),
      h('span.ep-play', icon('play')),
      pct > 0 && pct < 100 ? h('div.progress', h('div', { style: { width: pct + '%' } })) : null),
    h('div.ep-body',
      h('div.ep-top', h('span.ep-name', ep.Name), h('span.ep-dur', runtime(ep.RunTimeTicks))),
      h('p.ep-overview', ep.Overview || ''),
    ),
  );
  if (ep.UserData?.Played) el.classList.add('watched');
  el.onclick = () => play(ep);
  el.onkeydown = (e) => { if (e.key === 'Enter') play(ep); };
  return el;
}

