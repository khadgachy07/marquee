import { api } from './api.js';
import { h, icon, img, runtime, year, episodeLabel, progressPct, matchScore, toast } from './util.js';
import { navigate } from './router.js';

const finePointer = matchMedia('(hover: hover) and (pointer: fine)');

// ---------------------------------------------------------------- actions
export function openDetail(item) {
  const id = item.Type === 'Episode' && item.SeriesId ? item.SeriesId
    : item.Type === 'Season' && item.SeriesId ? item.SeriesId : item.Id;
  navigate(`/title/${id}`);
}

export function play(item, { fromStart = false } = {}) {
  navigate(`/watch/${item.Id}${fromStart ? '?t=0' : ''}`);
}

export async function toggleFavorite(item, btn) {
  const next = !item.UserData?.IsFavorite;
  item.UserData = { ...(item.UserData || {}), IsFavorite: next };
  setFavButton(btn, next);
  try {
    await api.setFavorite(item.Id, next);
    toast(next ? 'Added to My List' : 'Removed from My List');
    window.dispatchEvent(new CustomEvent('mq:favorite', { detail: { id: item.Id, fav: next } }));
  } catch {
    item.UserData.IsFavorite = !next;
    setFavButton(btn, !next);
    toast('Couldn’t update My List');
  }
}

/** Clears the resume point on the server and on screen. */
export async function removeFromResume(item) {
  try { await api.clearResume(item.Id); } catch { toast('Couldn’t update Continue Watching'); return false; }
  dropResume(item);
  toast('Removed from Continue Watching');
  return true;
}

/** Drops the title from Continue Watching rows and progress bars already on screen. */
export function dropResume(item) {
  for (const c of document.querySelectorAll('.card')) {
    if (c._item?.Id !== item.Id) continue;
    c._item.UserData = { ...(c._item.UserData || {}), PlaybackPositionTicks: 0, PlayedPercentage: 0 };
    const section = c.closest('.row');
    if (section?.querySelector('.row-title')?.textContent.startsWith('Continue Watching')) {
      c.remove();
      if (!section.querySelector('.card')) section.remove();
    } else c.querySelector('.progress')?.remove();
  }
  item.UserData = { ...(item.UserData || {}), PlaybackPositionTicks: 0, PlayedPercentage: 0 };
}

export function setFavButton(btn, fav) {
  if (!btn) return;
  btn.replaceChildren(icon(fav ? 'check' : 'plus'));
  btn.title = fav ? 'Remove from My List' : 'Add to My List';
  btn.classList.toggle('active', fav);
}

export function favButton(item, cls = 'circle-btn') {
  const b = h(`button.${cls}`, { type: 'button', onclick: (e) => { e.stopPropagation(); toggleFavorite(item, b); } });
  setFavButton(b, !!item.UserData?.IsFavorite);
  return b;
}

// ---------------------------------------------------------------- meta line
export function metaLine(item, { compact = false } = {}) {
  const parts = [];
  const m = matchScore(item);
  if (m) parts.push(h('span.match', `${m}% Match`));
  if (item.OfficialRating) parts.push(h('span.rating-badge', item.OfficialRating));
  const y = year(item);
  if (y && !compact) parts.push(h('span', String(y)));
  if (item.Type === 'Series') {
    if (item.ChildCount) parts.push(h('span', item.ChildCount === 1 ? '1 Season' : `${item.ChildCount} Seasons`));
  } else if (item.Type === 'BoxSet') {
    if (item.ChildCount) parts.push(h('span', item.ChildCount === 1 ? '1 Title' : `${item.ChildCount} Titles`));
  } else if (item.RunTimeTicks) parts.push(h('span', runtime(item.RunTimeTicks)));
  if (y && compact) parts.push(h('span', String(y)));
  return h('div.meta', parts);
}

// ---------------------------------------------------------------- cards
export function card(item, { variant = 'landscape', showProgress = true, label } = {}) {
  const isEp = item.Type === 'Episode';
  let art;
  if (variant === 'poster') art = { src: api.poster(item, 360), poster: true };
  else art = api.landscape(item, 560);

  const el = h('a.card', { href: `#/title/${isEp ? item.SeriesId : item.Id}`, draggable: false, tabIndex: 0 });
  el.classList.add(variant);
  el._item = item;
  const frame = h('div.card-art', img(art.src, item.Name));
  if (art.poster && variant === 'landscape') frame.classList.add('poster-fallback');

  // Title overlay: logo if available, else text — only when artwork lacks the title.
  if (variant === 'landscape' && !art.hasTitleArt) {
    if (isEp) {
      frame.append(h('div.card-title.ep', h('span.series', item.SeriesName || ''), h('span', `${episodeLabel(item)} ${item.Name}`)));
    } else {
      const logo = api.logo(item, 320);
      frame.append(logo ? h('div.card-logo', img(logo, item.Name)) : h('div.card-title', item.Name));
    }
  }
  if (variant === 'poster' && !art.src) frame.append(h('div.card-title', item.Name));

  const pct = showProgress ? progressPct(item) : 0;
  if (pct > 0 && pct < 100) frame.append(h('div.progress', h('div', { style: { width: pct + '%' } })));
  if (label) frame.append(h('div.card-label', label));
  el.append(frame);

  el.addEventListener('click', (e) => {
    e.preventDefault();
    hidePreview(true);
    openDetail(item);
  });
  if (finePointer.matches) {
    el.addEventListener('mouseenter', () => schedulePreview(el));
    el.addEventListener('mouseleave', cancelPreview);
  }
  return el;
}

export function skeletonCards(n = 8, variant = 'landscape') {
  return Array.from({ length: n }, () => h(`div.card.skeleton.${variant}`, h('div.card-art')));
}

// ---------------------------------------------------------------- rows
export function row(title, loader, { variant = 'landscape', ranked = false, eager = false } = {}) {
  const track = h('div.row-track', skeletonCards(8, variant));
  const left = h('button.row-arrow.left', { type: 'button', 'aria-label': 'Scroll left' }, icon('chevronLeft'));
  const right = h('button.row-arrow.right', { type: 'button', 'aria-label': 'Scroll right' }, icon('chevronRight'));
  const el = h('section.row', h('h2.row-title', title), h('div.row-slider', left, track, right));

  const page = (dir) => {
    const w = track.clientWidth * 0.9;
    track.scrollBy({ left: dir * w, behavior: 'smooth' });
  };
  left.onclick = () => page(-1);
  right.onclick = () => page(1);
  const updateArrows = () => {
    left.classList.toggle('hidden', track.scrollLeft < 8);
    right.classList.toggle('hidden', track.scrollLeft + track.clientWidth >= track.scrollWidth - 8);
  };
  track.addEventListener('scroll', updateArrows, { passive: true });

  let loaded = false;
  const load = async () => {
    if (loaded) return; loaded = true;
    try {
      const items = await loader();
      if (!items?.length) { el.remove(); return; }
      track.replaceChildren(...items.map((it, i) => {
        const c = card(it, { variant });
        if (ranked && i < 10) { c.classList.add('ranked'); c.prepend(h('span.rank', String(i + 1))); }
        return c;
      }));
      el.classList.add('ready');
      requestAnimationFrame(updateArrows);
    } catch (e) {
      console.warn('row failed', title, e);
      el.remove();
    }
  };

  if (eager) load();
  else {
    const io = new IntersectionObserver((entries) => {
      if (entries.some(e => e.isIntersecting)) { io.disconnect(); load(); }
    }, { rootMargin: '600px 0px' });
    io.observe(el);
  }
  return el;
}

// ---------------------------------------------------------------- hover preview (Netflix "bob" card)
let previewTimer = null, previewEl = null, previewCard = null, leaveTimer = null;

function schedulePreview(cardEl) {
  clearTimeout(previewTimer);
  clearTimeout(leaveTimer);
  if (previewEl && previewCard === cardEl) return;
  previewTimer = setTimeout(() => showPreview(cardEl), previewEl ? 120 : 520);
}

function cancelPreview() {
  clearTimeout(previewTimer);
  leaveTimer = setTimeout(() => hidePreview(), 80);
}

export function hidePreview(instant = false) {
  clearTimeout(previewTimer);
  const el = previewEl;
  previewEl = null; previewCard = null;
  if (!el) return;
  if (instant) { el.remove(); return; }
  el.classList.remove('open');
  el.addEventListener('transitionend', () => el.remove(), { once: true });
  setTimeout(() => el.remove(), 400);
}

function showPreview(cardEl) {
  const item = cardEl._item;
  if (!item || !document.body.contains(cardEl)) return;
  hidePreview(true);
  const r = cardEl.getBoundingClientRect();
  const scale = 1.45;
  const w = r.width * scale;
  let left = r.left + r.width / 2 - w / 2;
  const vw = document.documentElement.clientWidth;
  let origin = 'center';
  if (left < 12) { left = r.left; origin = 'left'; }
  if (left + w > vw - 12) { left = r.right - w; origin = 'right'; }

  const art = api.landscape(item, 720);
  const isEp = item.Type === 'Episode';
  const playBtn = h('button.circle-btn.white', { type: 'button', title: 'Play', onclick: (e) => { e.stopPropagation(); hidePreview(true); play(item); } }, icon('play'));
  const infoBtn = h('button.circle-btn.push-right', { type: 'button', title: 'More info', onclick: (e) => { e.stopPropagation(); hidePreview(true); openDetail(item); } }, icon('chevronDown'));
  const pct = progressPct(item);
  const resumeBtn = pct > 0 && pct < 100 ? h('button.circle-btn', { type: 'button', title: 'Remove from Continue Watching', 'aria-label': 'Remove from Continue Watching',
    onclick: (e) => { e.stopPropagation(); hidePreview(true); removeFromResume(item); } }, icon('close')) : null;
  const genres = (item.Genres || []).slice(0, 3);

  const logo = !art.hasTitleArt && !isEp ? api.logo(item, 360) : null;
  const top = h('div.preview-art', img(art.src || api.backdrop(item, 720), item.Name),
    logo ? h('div.card-logo', img(logo, item.Name)) : null);

  const el = h('div.preview',
    top,
    h('div.preview-body',
      h('div.preview-actions', playBtn, isEp ? null : favButton(item), resumeBtn, infoBtn),
      isEp ? h('div.preview-ep', h('strong', item.SeriesName), h('span', ` ${episodeLabel(item)} “${item.Name}”`)) : h('div.preview-name', item.Name),
      metaLine(item, { compact: true }),
      pct > 0 && pct < 100 ? h('div.preview-progress', h('div.progress', h('div', { style: { width: pct + '%' } })), h('span', `${runtime(item.RunTimeTicks - (item.UserData?.PlaybackPositionTicks || 0))} left`)) : null,
      genres.length ? h('div.genres', genres.map((g, i) => [i ? h('span.dot', '•') : null, h('span', g)])) : null,
    ),
  );
  el.style.left = `${left + window.scrollX}px`;
  el.style.top = `${r.top + window.scrollY - (r.height * scale - r.height) / 2}px`;
  el.style.width = `${w}px`;
  el.style.transformOrigin = `${origin} center`;
  el.style.setProperty('--from-scale', String(1 / scale));
  el.addEventListener('mouseenter', () => clearTimeout(leaveTimer));
  el.addEventListener('mouseleave', cancelPreview);
  el.addEventListener('click', () => { hidePreview(true); openDetail(item); });

  document.body.append(el);
  previewEl = el; previewCard = cardEl;
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('open')));
}

window.addEventListener('scroll', () => { if (previewEl) hidePreview(); }, { passive: true });

// ---------------------------------------------------------------- hero billboard
export function hero(item) {
  const bd = api.backdrop(item, 1920);
  const logo = api.logo(item, 800);
  const resumeTicks = item.UserData?.PlaybackPositionTicks;
  const el = h('section.hero',
    h('div.hero-bg', bd ? img(bd, '', 'hero-img') : null),
    h('div.hero-vignette'),
    h('div.hero-content',
      logo ? h('div.hero-logo', img(logo, item.Name)) : h('h1.hero-title', item.Name),
      item.Taglines?.[0] ? h('p.hero-tagline', item.Taglines[0]) : null,
      h('p.hero-overview', item.Overview || ''),
      h('div.hero-actions',
        h('button.btn.btn-play', { type: 'button', onclick: () => play(item) }, icon('play'), resumeTicks ? 'Resume' : 'Play'),
        h('button.btn.btn-info', { type: 'button', onclick: () => openDetail(item) }, icon('info'), 'More Info'),
      ),
    ),
    item.OfficialRating ? h('div.hero-maturity', item.OfficialRating) : null,
  );
  const imgEl = el.querySelector('.hero-img');
  if (imgEl) imgEl.addEventListener('load', () => el.classList.add('ready'), { once: true });
  else el.classList.add('ready');
  return el;
}

export function emptyState(title, text) {
  return h('div.empty', h('h2', title), text ? h('p', text) : null);
}
