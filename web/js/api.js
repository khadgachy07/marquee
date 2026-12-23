// Minimal Jellyfin API client (targets Jellyfin 10.9+ routes).
const CLIENT = 'Marquee';
const VERSION = '1.0.0';
const TICKS = 10_000_000;

function deviceName() {
  const ua = navigator.userAgent;
  const browser = /MarqueeApp/.test(ua) ? 'Marquee app' : /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS'
    : /Mac/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return `${browser}${os ? ' on ' + os : ''}`;
}

function getDeviceId() {
  let id = localStorage.getItem('mq.deviceId');
  if (!id) {
    id = (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36));
    localStorage.setItem('mq.deviceId', id);
  }
  return id;
}

export const FIELDS = 'Overview,Genres,Taglines,People,Studios,ProviderIds,ChildCount,RecursiveItemCount,ParentId,MediaSourceCount,Trickplay,DateCreated,OfficialRating,CommunityRating,ProductionYear,PremiereDate,RunTimeTicks';
const CARD_FIELDS = 'Overview,Genres,OfficialRating,CommunityRating,ProductionYear,RunTimeTicks,ChildCount,PremiereDate,EndDate,Status';

class JellyfinApi {
  constructor() {
    this.deviceId = getDeviceId();
    this.device = deviceName();
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem('mq.session') || 'null'); }
    catch { localStorage.removeItem('mq.session'); } // corrupt value: start signed out instead of a blank page
    this.server = (saved && saved.server) || localStorage.getItem('mq.server') || window.MARQUEE_CONFIG?.serverUrl || '/jellyfin';
    this.token = saved?.token || null;
    this.user = saved?.user || null;
  }

  get userId() { return this.user?.Id; }
  get loggedIn() { return !!(this.token && this.user); }

  setServer(url) {
    this.server = url.replace(/\/+$/, '');
    localStorage.setItem('mq.server', this.server);
  }

  /** Forget a server chosen with "Change server" and go back to the configured one. */
  resetServer() {
    localStorage.removeItem('mq.server');
    this.server = window.MARQUEE_CONFIG?.serverUrl || '/jellyfin';
  }

  authHeader() {
    let h = `MediaBrowser Client="${CLIENT}", Device="${this.device}", DeviceId="${this.deviceId}", Version="${VERSION}"`;
    if (this.token) h += `, Token="${this.token}"`;
    return h;
  }

  url(path, params) {
    const base = this.server.replace(/\/+$/, '');
    let u = base + path;
    if (params) {
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(params)) {
        if (v === undefined || v === null || v === '') continue;
        q.set(k, Array.isArray(v) ? v.join(',') : String(v));
      }
      const s = q.toString();
      if (s) u += (u.includes('?') ? '&' : '?') + s;
    }
    return u;
  }

  async request(method, path, { params, body, signal, keepalive } = {}) {
    const res = await fetch(this.url(path, params), {
      method,
      signal,
      keepalive,
      headers: {
        'Authorization': this.authHeader(),
        'X-Emby-Authorization': this.authHeader(),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401 && this.token) {
      this.logout(false);
      window.dispatchEvent(new CustomEvent('mq:unauthorized'));
    }
    if (!res.ok) {
      const err = new Error(`${method} ${path} → ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const ct = res.headers.get('content-type') || '';
    return ct.includes('json') ? res.json() : null;
  }

  get(path, params, opts = {}) { return this.request('GET', path, { params, ...opts }); }
  post(path, body, params) { return this.request('POST', path, { body, params }); }
  del(path, params) { return this.request('DELETE', path, { params }); }

  // ---------- server / auth ----------
  publicInfo() { return this.get('/System/Info/Public'); }
  publicUsers() { return this.get('/Users/Public'); }

  async login(username, password) {
    const r = await this.post('/Users/AuthenticateByName', { Username: username, Pw: password || '' });
    this.token = r.AccessToken;
    this.user = r.User;
    localStorage.setItem('mq.session', JSON.stringify({ server: this.server, token: this.token, user: this.user }));
    return r.User;
  }

  async logout(callServer = true) {
    if (callServer && this.token) { try { await this.post('/Sessions/Logout'); } catch {} }
    this.token = null; this.user = null;
    localStorage.removeItem('mq.session');
  }

  // ---------- images ----------
  userImage(user, size = 200) {
    if (!user?.PrimaryImageTag) return null;
    return this.url(`/Users/${user.Id}/Images/Primary`, { fillWidth: size, fillHeight: size, quality: 90, tag: user.PrimaryImageTag });
  }

  image(itemId, type = 'Primary', { width, height, tag, index, quality = 90 } = {}) {
    if (!itemId) return null;
    const path = index != null ? `/Items/${itemId}/Images/${type}/${index}` : `/Items/${itemId}/Images/${type}`;
    return this.url(path, { fillWidth: width, fillHeight: height, quality, tag });
  }

  /** Best 16:9 artwork for a card. Returns {src, hasTitleArt}. */
  landscape(item, width = 480) {
    if (!item) return { src: null };
    if (item.Type === 'Episode') {
      if (item.ImageTags?.Primary) return { src: this.image(item.Id, 'Primary', { width, tag: item.ImageTags.Primary }) };
      if (item.ParentThumbItemId) return { src: this.image(item.ParentThumbItemId, 'Thumb', { width, tag: item.ParentThumbImageTag }), hasTitleArt: true };
      if (item.ParentBackdropItemId) return { src: this.image(item.ParentBackdropItemId, 'Backdrop', { width, tag: item.ParentBackdropImageTags?.[0], index: 0 }) };
    }
    if (item.ImageTags?.Thumb) return { src: this.image(item.Id, 'Thumb', { width, tag: item.ImageTags.Thumb }), hasTitleArt: true };
    if (item.BackdropImageTags?.length) return { src: this.image(item.Id, 'Backdrop', { width, tag: item.BackdropImageTags[0], index: 0 }) };
    if (item.ParentBackdropItemId) return { src: this.image(item.ParentBackdropItemId, 'Backdrop', { width, tag: item.ParentBackdropImageTags?.[0], index: 0 }) };
    if (item.ImageTags?.Primary) return { src: this.image(item.Id, 'Primary', { width, tag: item.ImageTags.Primary }), poster: true };
    return { src: null };
  }

  backdrop(item, width = 1920) {
    if (item?.BackdropImageTags?.length) return this.image(item.Id, 'Backdrop', { width, tag: item.BackdropImageTags[0], index: 0, quality: 85 });
    if (item?.ParentBackdropItemId) return this.image(item.ParentBackdropItemId, 'Backdrop', { width, tag: item.ParentBackdropImageTags?.[0], index: 0, quality: 85 });
    if (item?.ImageTags?.Primary && item.Type === 'Episode') return this.image(item.Id, 'Primary', { width, tag: item.ImageTags.Primary });
    return null;
  }

  logo(item, width = 600) {
    if (item?.ImageTags?.Logo) return this.image(item.Id, 'Logo', { width, tag: item.ImageTags.Logo, quality: 100 });
    if (item?.ParentLogoItemId) return this.image(item.ParentLogoItemId, 'Logo', { width, tag: item.ParentLogoImageTag, quality: 100 });
    return null;
  }

  poster(item, width = 300) {
    if (item?.ImageTags?.Primary) return this.image(item.Id, 'Primary', { width, tag: item.ImageTags.Primary });
    if (item?.SeriesPrimaryImageTag) return this.image(item.SeriesId, 'Primary', { width, tag: item.SeriesPrimaryImageTag });
    return null;
  }

  // ---------- library ----------
  views() { return this.get('/UserViews', { userId: this.userId }).then(r => r.Items || []); }

  items(params, opts) {
    return this.get('/Items', {
      userId: this.userId, recursive: true, fields: CARD_FIELDS,
      enableImageTypes: 'Primary,Backdrop,Thumb,Logo', imageTypeLimit: 1, ...params,
    }, opts);
  }

  item(id) { return this.get(`/Items/${id}`, { userId: this.userId, fields: FIELDS }); }

  latest(parentId, limit = 24) {
    return this.get('/Items/Latest', {
      userId: this.userId, parentId, limit, fields: CARD_FIELDS,
      enableImageTypes: 'Primary,Backdrop,Thumb,Logo', imageTypeLimit: 1, groupItems: true,
    });
  }

  resume(limit = 20) {
    return this.get('/UserItems/Resume', {
      userId: this.userId, limit, mediaTypes: 'Video', fields: CARD_FIELDS,
      enableImageTypes: 'Primary,Backdrop,Thumb,Logo', imageTypeLimit: 1,
    }).then(r => r.Items || []);
  }

  nextUp(limit = 20, seriesId) {
    return this.get('/Shows/NextUp', {
      userId: this.userId, limit, seriesId, fields: CARD_FIELDS,
      enableImageTypes: 'Primary,Backdrop,Thumb,Logo', imageTypeLimit: 1, enableResumable: false,
    }).then(r => r.Items || []);
  }

  seasons(seriesId) {
    return this.get(`/Shows/${seriesId}/Seasons`, { userId: this.userId, fields: 'ChildCount' }).then(r => r.Items || []);
  }

  episodes(seriesId, seasonId) {
    return this.get(`/Shows/${seriesId}/Episodes`, {
      userId: this.userId, seasonId, fields: 'Overview,RunTimeTicks,Trickplay',
      enableImageTypes: 'Primary,Backdrop,Thumb', imageTypeLimit: 1,
    }).then(r => r.Items || []);
  }

  async nextEpisode(episode) {
    if (!episode?.SeriesId) return null;
    const r = await this.get(`/Shows/${episode.SeriesId}/Episodes`, {
      userId: this.userId, startItemId: episode.Id, limit: 2, fields: 'Overview,RunTimeTicks',
      enableImageTypes: 'Primary,Backdrop,Thumb', imageTypeLimit: 1,
    });
    return (r.Items || []).find(e => e.Id !== episode.Id) || null;
  }

  similar(id, limit = 12) {
    return this.get(`/Items/${id}/Similar`, { userId: this.userId, limit, fields: CARD_FIELDS }).then(r => r.Items || []);
  }

  genres(parentId, includeItemTypes) {
    return this.get('/Genres', { userId: this.userId, parentId, includeItemTypes, sortBy: 'SortName' }).then(r => r.Items || []);
  }

  search(term, opts) {
    return this.items({
      searchTerm: term, includeItemTypes: 'Movie,Series,BoxSet,Episode', limit: 60,
      sortBy: 'SortName',
    }, opts).then(r => r.Items || []);
  }

  /** Ids of people whose name contains the term, in any case. (/Items?person= needs the exact name and capitals.) */
  peopleIds(term, opts) {
    return this.get('/Persons', { userId: this.userId, searchTerm: term, limit: 20 }, opts).then(r => (r.Items || []).map(p => p.Id));
  }

  setFavorite(id, fav) {
    return fav ? this.post(`/UserFavoriteItems/${id}`, undefined, { userId: this.userId })
      : this.del(`/UserFavoriteItems/${id}`, { userId: this.userId });
  }

  setPlayed(id, played) {
    localStorage.removeItem('mq.pos.' + id); // the player's own resume record
    return played ? this.post(`/UserPlayedItems/${id}`, undefined, { userId: this.userId })
      : this.del(`/UserPlayedItems/${id}`, { userId: this.userId });
  }

  /** Drops the resume point: takes the title off Continue Watching without marking it watched. */
  clearResume(id) {
    localStorage.removeItem('mq.pos.' + id);
    return this.post(`/UserItems/${id}/UserData`, { PlaybackPositionTicks: 0 }, { userId: this.userId });
  }

  // ---------- playback ----------
  playbackInfo(itemId, { deviceProfile, maxBitrate, audioStreamIndex, subtitleStreamIndex, startTicks, enableDirectPlay = true, mediaSourceId } = {}) {
    return this.post(`/Items/${itemId}/PlaybackInfo`, {
      UserId: this.userId,
      DeviceProfile: deviceProfile,
      MaxStreamingBitrate: maxBitrate,
      StartTimeTicks: startTicks || 0,
      AudioStreamIndex: audioStreamIndex,
      SubtitleStreamIndex: subtitleStreamIndex,
      MediaSourceId: mediaSourceId,
      EnableDirectPlay: enableDirectPlay,
      EnableDirectStream: enableDirectPlay,
      EnableTranscoding: true,
      AllowVideoStreamCopy: true,
      AllowAudioStreamCopy: true,
      AutoOpenLiveStream: true,
    }, { userId: this.userId });
  }

  withKey(path) {
    if (!path) return null;
    const full = /^https?:/.test(path) ? path : this.server.replace(/\/+$/, '') + path;
    if (/[?&](api_key|ApiKey)=/i.test(full)) return full;
    return full + (full.includes('?') ? '&' : '?') + 'api_key=' + encodeURIComponent(this.token);
  }

  directStreamUrl(itemId, source, playSessionId) {
    return this.url(`/Videos/${itemId}/stream.${source.Container?.split(',')[0] || 'mp4'}`, {
      Static: true, mediaSourceId: source.Id, deviceId: this.deviceId,
      api_key: this.token, Tag: source.ETag, PlaySessionId: playSessionId,
    });
  }

  trickplayUrl(itemId, width, index, mediaSourceId) {
    return this.url(`/Videos/${itemId}/Trickplay/${width}/${index}.jpg`, { mediaSourceId, api_key: this.token });
  }

  async segments(itemId) {
    try {
      // No type filter: Jellyfin rejects a comma list here (400); the player ignores types it doesn't use.
      const r = await this.get(`/MediaSegments/${itemId}`);
      return r.Items || [];
    } catch { return []; }
  }

  reportStart(info) { return this.post('/Sessions/Playing', info).catch(() => {}); }
  reportProgress(info) { return this.post('/Sessions/Playing/Progress', info).catch(() => {}); }
  reportStopped(info) { return this.request('POST', '/Sessions/Playing/Stopped', { body: info, keepalive: true }).catch(() => {}); }
  stopEncoding(playSessionId) {
    return this.del('/Videos/ActiveEncodings', { deviceId: this.deviceId, playSessionId }).catch(() => {});
  }
}

export const api = new JellyfinApi();
export { TICKS };
