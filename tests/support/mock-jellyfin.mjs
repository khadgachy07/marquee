// A small stand-in for Jellyfin 10.11 that also serves web/. Test data only; every instance starts fresh.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIXTURES_DIR } from './fixtures.mjs';

export const TICKS = 10_000_000;
export const RUNTIME_SECONDS = 600;
export const TEST_PASSWORD = 'test-pass';
const TOKEN = 'test-token';
const WEB_DIR = fileURLToPath(new URL('../../web', import.meta.url));

const id = (n) => n.toString(16).padStart(32, '0');
export const IDS = {
  movie: (n) => id(n), // 1–70; the low numbers below have special behaviour
  directMovie: id(1),
  hlsMovie: id(2),
  brokenFile: id(3), // the file can't be decoded, the transcode can
  htmlInTitle: id(4),
  noStream: id(5),
  forbidden: id(6),
  noArtwork: id(7),
  secondAudioDefault: id(8),
  unplayable: id(9), // both the file and the transcode fail
  series: id(100),
  emptySeries: id(101),
  season: (s) => id(100 + s * 10),
  episode: (s, e) => id(200 + s * 10 + e),
  collection: id(300),
  openUser: id(501),
  lockedUser: id(502),
  moviesLibrary: id(601),
  showsLibrary: id(602),
  actor: id(900),
  director: id(901),
  missing: id(999),
};

const CONTENT_TYPES = {
  '.css': 'text/css', '.html': 'text/html', '.js': 'text/javascript', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.m3u8': 'application/vnd.apple.mpegurl', '.m4s': 'video/iso.segment', '.mp4': 'video/mp4',
  '.webmanifest': 'application/manifest+json',
};

// ---------------------------------------------------------------- library
// Keys starting with "_" steer the mock and are never sent to the app.
function buildLibrary() {
  const items = new Map();
  const add = (itemId, Name, Type, extra = {}) => items.set(itemId, {
    Id: itemId, Name, Type,
    Overview: `Overview of ${Name}`, Genres: ['Action', 'Drama'], OfficialRating: 'PG-13', CommunityRating: 7.5,
    ProductionYear: 2010, RunTimeTicks: RUNTIME_SECONDS * TICKS, ImageTags: { Primary: 'p' }, BackdropImageTags: ['b'],
    ...extra,
  });
  const People = [
    { Id: IDS.actor, Name: 'Test Actor', Type: 'Actor' },
    { Id: IDS.director, Name: 'Test Director', Type: 'Director' },
  ];
  const special = {
    [IDS.directMovie]: {
      Name: 'Direct Movie', Taglines: ['A tagline'], Studios: [{ Name: 'Test Studio' }],
      Trickplay: { [IDS.directMovie]: { 320: { Width: 320, Height: 180, TileWidth: 10, TileHeight: 10, ThumbnailCount: 60, Interval: 10000 } } },
    },
    [IDS.hlsMovie]: { Name: 'Remux Movie', _mode: 'hls' },
    [IDS.brokenFile]: { Name: 'Broken File', _mode: 'broken-file' },
    [IDS.htmlInTitle]: { Name: '<img src=x onerror=window.__xss=1>', Overview: '<script>window.__xss=1</script>' },
    [IDS.noStream]: { Name: 'No Stream', _mode: 'no-stream' },
    [IDS.forbidden]: { Name: 'Forbidden', _mode: 'forbidden' },
    [IDS.noArtwork]: { Name: 'No Artwork', ImageTags: {}, BackdropImageTags: [] },
    [IDS.secondAudioDefault]: { Name: 'Second Audio Default', _defaultAudio: 2 },
    [IDS.unplayable]: { Name: 'Unplayable', _mode: 'unplayable' },
  };
  for (let n = 1; n <= 70; n++) add(id(n), `Movie ${String(n).padStart(2, '0')}`, 'Movie', { People, ...special[id(n)] });

  add(IDS.series, 'Test Series', 'Series', { ChildCount: 2, People, Status: 'Continuing' });
  add(IDS.emptySeries, 'Empty Series', 'Series', { ChildCount: 0 });
  for (const s of [1, 2]) {
    add(IDS.season(s), `Season ${s}`, 'Season', { SeriesId: IDS.series, IndexNumber: s, ChildCount: 3 });
    for (const e of [1, 2, 3]) {
      add(IDS.episode(s, e), `Episode ${s}-${e}`, 'Episode', {
        SeriesId: IDS.series, SeriesName: 'Test Series', SeasonId: IDS.season(s), ParentIndexNumber: s, IndexNumber: e,
      });
    }
  }
  add(IDS.collection, 'Test Collection', 'BoxSet', { ChildCount: 2, _children: [IDS.directMovie, IDS.series] });
  add(IDS.actor, 'Test Actor', 'Person');
  add(IDS.director, 'Test Director', 'Person');
  return items;
}

// ---------------------------------------------------------------- server
export async function startMockJellyfin() {
  const items = buildLibrary();
  const userDataById = new Map();
  const log = [];
  let failures = [];
  let sessionValid = true;

  const all = () => [...items.values()];
  const userData = (itemId) => {
    if (!userDataById.has(itemId)) userDataById.set(itemId, { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false });
    return userDataById.get(itemId);
  };
  const childrenOf = (parentId) => {
    const listed = items.get(parentId)?._children;
    if (listed) return listed.map((child) => items.get(child));
    return all().filter((i) => i.Type === 'Episode' && (i.SeriesId === parentId || i.SeasonId === parentId));
  };
  const toDto = (item) => {
    const UserData = { ...userData(item.Id) };
    if (UserData.PlaybackPositionTicks) UserData.PlayedPercentage = (UserData.PlaybackPositionTicks / item.RunTimeTicks) * 100;
    if (item.Type === 'Series') {
      const episodes = childrenOf(item.Id);
      UserData.Played = episodes.length > 0 && episodes.every((e) => userData(e.Id).Played);
    }
    return Object.fromEntries(Object.entries({ ...item, UserData }).filter(([key]) => !key.startsWith('_')));
  };
  const list = (found) => ({ Items: found.map(toDto), TotalRecordCount: found.length });

  // Same rules as UserDataManager.UpdatePlayState in Jellyfin 10.11, with its default limits (5 % and 90 %).
  const savePosition = (item, ticks) => {
    const data = userData(item.Id);
    const percent = (ticks / item.RunTimeTicks) * 100;
    if (ticks > 0 && percent > 90) data.Played = true;
    data.PlaybackPositionTicks = percent < 5 || percent > 90 ? 0 : ticks;
  };

  const setPlayed = (itemId, played) => {
    for (const item of [items.get(itemId), ...childrenOf(itemId)]) {
      Object.assign(userData(item.Id), {
        Played: played, PlaybackPositionTicks: 0, PlayCount: played ? 1 : 0, LastPlayedDate: played ? new Date().toISOString() : null,
      });
    }
    return userData(itemId);
  };

  const queryItems = (q) => {
    let found = q.parentId ? childrenOf(q.parentId) : all();
    const keep = (test) => { found = found.filter(test); };
    if (q.includeItemTypes) keep((i) => q.includeItemTypes.split(',').includes(i.Type));
    if (q.isFavorite === 'true') keep((i) => userData(i.Id).IsFavorite);
    if (q.isPlayed) keep((i) => String(userData(i.Id).Played) === q.isPlayed);
    if (q.filters === 'IsResumable') keep((i) => userData(i.Id).PlaybackPositionTicks > 0);
    if (q.searchTerm) keep((i) => i.Name.toLowerCase().includes(q.searchTerm.toLowerCase()));
    if (q.person) keep((i) => i.People?.some((p) => p.Name === q.person)); // the real filter is case-sensitive too
    if (q.personIds) keep((i) => i.People?.some((p) => q.personIds.split(',').includes(p.Id)));
    if (q.genres) keep((i) => i.Genres.includes(q.genres));
    if (q.sortBy === 'DatePlayed') {
      keep((i) => userData(i.Id).LastPlayedDate);
      found.sort((a, b) => userData(b.Id).LastPlayedDate.localeCompare(userData(a.Id).LastPlayedDate));
    }
    const start = Number(q.startIndex || 0);
    return { Items: found.slice(start, start + Number(q.limit || 1000)).map(toDto), TotalRecordCount: found.length };
  };

  const nextUp = (seriesId) => {
    if (seriesId && seriesId !== IDS.series) return [];
    const episodes = childrenOf(IDS.series);
    const next = episodes.find((e, i) => i > 0 && userData(episodes[i - 1].Id).Played && !userData(e.Id).Played);
    return next ? [next] : [];
  };

  const playbackInfo = (item, body) => {
    if (item._mode === 'no-stream') return { MediaSources: [], ErrorCode: 'NoCompatibleStream' };
    const audio = body.AudioStreamIndex ?? item._defaultAudio ?? 1;
    const direct = body.EnableDirectPlay && item._mode !== 'hls' && body.MaxStreamingBitrate > 2_000_000;
    const textSubtitle = (Index, DisplayTitle) => ({
      Index, Type: 'Subtitle', DisplayTitle, IsTextSubtitleStream: true, DeliveryMethod: 'External',
      DeliveryUrl: `/Videos/${item.Id}/${item.Id}/Subtitles/${Index}/0/Stream.vtt`,
    });
    const source = {
      Id: item.Id, Container: item._mode === 'hls' ? 'mkv' : 'mp4', ETag: 'etag', Bitrate: 2_500_000,
      SupportsDirectPlay: direct, SupportsDirectStream: direct,
      DefaultAudioStreamIndex: audio, DefaultSubtitleStreamIndex: -1,
      MediaStreams: [
        { Index: 0, Type: 'Video', Codec: 'h264', Width: 320, Height: 180, VideoRangeType: 'SDR' },
        { Index: 1, Type: 'Audio', DisplayTitle: 'English AAC' },
        { Index: 2, Type: 'Audio', DisplayTitle: 'Hindi AAC' },
        textSubtitle(3, 'English'),
        textSubtitle(4, 'Hindi'),
        { Index: 5, Type: 'Subtitle', DisplayTitle: 'Picture subtitles', IsTextSubtitleStream: false, DeliveryMethod: 'Encode' },
      ],
    };
    if (!direct) {
      const burnIn = body.SubtitleStreamIndex === 5 ? '&SubtitleMethod=Encode' : '';
      source.TranscodingSubProtocol = 'hls';
      source.TranscodingUrl = `/videos/${item.Id}/master.m3u8?api_key=${TOKEN}${burnIn}&TranscodeReasons=ContainerNotSupported`;
    }
    return { MediaSources: [source], PlaySessionId: `play-session-${log.length}` };
  };

  const segments = (item) => (item?.Type !== 'Episode' ? [] : [
    { Type: 'Intro', StartTicks: 20 * TICKS, EndTicks: 60 * TICKS },
    { Type: 'Outro', StartTicks: 570 * TICKS, EndTicks: 600 * TICKS },
  ]);

  const reportPlayback = (event, body) => {
    const item = items.get(body.ItemId);
    if (event) savePosition(item, body.PositionTicks);
    else {
      const data = userData(item.Id);
      Object.assign(data, { PlayCount: data.PlayCount + 1, LastPlayedDate: new Date().toISOString(), Played: false });
    }
  };

  // Routes take { q, body, method, match } and return JSON, or a reply made by one of these helpers.
  const status = (code) => ({ code });
  const file = (...parts) => ({ file: path.join(...parts) });
  const text = (type, content) => ({ type, content });
  const withToken = (playlist) => playlist.replace(/(seg\d+\.m4s|init\.mp4)/g, `$1?api_key=${TOKEN}`);

  const publicRoutes = [
    [/^\/system\/info\/public$/, () => ({ ServerName: 'Test Server', Version: '10.11.6' })],
    [/^\/users\/public$/, () => [
      { Id: IDS.openUser, Name: 'open', HasPassword: false },
      { Id: IDS.lockedUser, Name: 'locked', HasPassword: true },
    ]],
    [/^\/users\/authenticatebyname$/, ({ body }) => {
      const passwords = { open: '', locked: TEST_PASSWORD };
      if (passwords[body.Username] !== body.Pw) return status(401);
      sessionValid = true;
      return { AccessToken: TOKEN, User: { Id: body.Username === 'open' ? IDS.openUser : IDS.lockedUser, Name: body.Username } };
    }],
    [/\/images\//, () => file(FIXTURES_DIR, 'art.jpg')],
    [/\/subtitles\/(\d)\//, ({ match }) => text('text/vtt', subtitles(match[1] === '3' ? 'English' : 'Hindi'))],
  ];
  const routes = [
    [/^\/sessions\/logout$/, () => status(204)],
    [/^\/userviews$/, () => ({ Items: [
      { Id: IDS.moviesLibrary, Name: 'Movies', CollectionType: 'movies' },
      { Id: IDS.showsLibrary, Name: 'Shows', CollectionType: 'tvshows' },
    ] })],
    [/^\/genres$/, () => ({ Items: ['Action', 'Drama', 'Sci-Fi & Fantasy'].map((Name, i) => ({ Id: id(700 + i), Name })) })],
    [/^\/persons$/, ({ q }) => list(all().filter((i) => i.Type === 'Person' && i.Name.toLowerCase().includes(q.searchTerm.toLowerCase())))],
    [/^\/items$/, ({ q }) => queryItems(q)],
    [/^\/items\/latest$/, ({ q }) => all().filter((i) => i.Type === (q.parentId === IDS.moviesLibrary ? 'Movie' : 'Series')).slice(-10).map(toDto)],
    [/^\/useritems\/resume$/, () => list(all().filter((i) => userData(i.Id).PlaybackPositionTicks > 0))],
    [/^\/shows\/nextup$/, ({ q }) => list(nextUp(q.seriesId))],
    [/^\/shows\/(\w+)\/seasons$/, ({ match }) => list(all().filter((i) => i.Type === 'Season' && i.SeriesId === match[1]))],
    [/^\/shows\/(\w+)\/episodes$/, ({ match, q }) => {
      let episodes = childrenOf(match[1]);
      if (q.seasonId) episodes = episodes.filter((e) => e.SeasonId === q.seasonId);
      if (q.startItemId) episodes = episodes.slice(episodes.findIndex((e) => e.Id === q.startItemId));
      return list(episodes.slice(0, Number(q.limit || 1000)));
    }],
    [/^\/items\/(\w+)\/similar$/, () => list([10, 11, 12].map((n) => items.get(id(n))))],
    [/^\/items\/(\w+)\/playbackinfo$/, ({ match, body }) => {
      const item = items.get(match[1]);
      return item._mode === 'forbidden' ? status(403) : playbackInfo(item, body);
    }],
    [/^\/items\/(\w+)$/, ({ match }) => (items.has(match[1]) ? toDto(items.get(match[1])) : status(404))],
    [/^\/userfavoriteitems\/(\w+)$/, ({ match, method }) => Object.assign(userData(match[1]), { IsFavorite: method === 'POST' })],
    [/^\/userplayeditems\/(\w+)$/, ({ match, method }) => setPlayed(match[1], method === 'POST')],
    [/^\/useritems\/(\w+)\/userdata$/, ({ match, body }) => Object.assign(userData(match[1]), body)],
    [/^\/mediasegments\/(\w+)$/, ({ match }) => ({ Items: segments(items.get(match[1])) })],
    [/^\/videos\/activeencodings$/, () => status(204)],
    [/^\/videos\/(\w+)\/stream\.\w+$/, ({ match }) => (
      ['broken-file', 'unplayable'].includes(items.get(match[1])._mode) ? text('video/mp4', 'not a video') : file(FIXTURES_DIR, 'movie.mp4'))],
    [/^\/videos\/(\w+)\/master\.m3u8$/, ({ match }) => (items.get(match[1])._mode === 'unplayable' ? status(500)
      : text(CONTENT_TYPES['.m3u8'], `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000,CODECS="avc1.42C01E,mp4a.40.2"\nmain.m3u8?api_key=${TOKEN}\n`))],
    [/^\/videos\/\w+\/main\.m3u8$/, () => text(CONTENT_TYPES['.m3u8'], withToken(fs.readFileSync(path.join(FIXTURES_DIR, 'hls/main.m3u8'), 'utf8')))],
    [/^\/videos\/\w+\/(seg\d+\.m4s|init\.mp4)$/, ({ match }) => file(FIXTURES_DIR, 'hls', match[1])],
    [/^\/videos\/\w+\/trickplay\//, () => file(FIXTURES_DIR, 'trickplay.jpg')],
    [/^\/sessions\/playing(\/progress|\/stopped)?$/, ({ match, body }) => { reportPlayback(match[1], body); return status(204); }],
  ];

  async function handle(req, res) {
    const url = new URL(req.url, 'http://mock');
    if (!url.pathname.startsWith('/jellyfin/')) {
      return sendFile(req, res, path.join(WEB_DIR, url.pathname === '/' ? 'index.html' : url.pathname));
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const request = {
      method: req.method, path: url.pathname.slice('/jellyfin'.length),
      q: Object.fromEntries(url.searchParams), body: raw ? JSON.parse(raw) : undefined,
    };
    log.push(request);

    const failure = failures.find((f) => f.match.test(`${request.method} ${request.path}`));
    if (failure?.delay) await new Promise((resolve) => setTimeout(resolve, failure.delay));
    if (failure?.offline) return req.socket.destroy();
    if (failure?.status) return send(res, failure.status);

    const find = (table) => {
      for (const [pattern, handler] of table) {
        const match = pattern.exec(request.path.toLowerCase());
        if (match) return () => handler({ ...request, match });
      }
      return null;
    };
    const open = find(publicRoutes);
    const token = request.q.api_key || /Token="([^"]*)"/.exec(req.headers.authorization || '')?.[1];
    if (!open && !(sessionValid && token === TOKEN)) return send(res, 401);
    const reply = (open || find(routes) || (() => status(404)))();
    if (reply.file) return sendFile(req, res, reply.file);
    if (reply.content) return send(res, 200, reply.type, reply.content);
    if (reply.code) return send(res, reply.code);
    return send(res, 200, 'application/json', JSON.stringify(reply));
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => { console.error('mock Jellyfin failed on', req.url, e); if (!res.headersSent) send(res, 500); });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    token: TOKEN,
    userData,
    /** Requests received so far whose "METHOD /path" matches. */
    requests: (pattern) => log.filter((r) => pattern.test(`${r.method} ${r.path}`)),
    clearRequests: () => { log.length = 0; },
    /** Rules like { match: /PlaybackInfo/, status: 500 }, { match, delay: 1500 } or { match, offline: true }. */
    fail: (...rules) => { failures = rules; },
    recover: () => { failures = []; },
    expireSession: () => { sessionValid = false; },
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}

function subtitles(language) {
  const time = (s) => `00:${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}.000`;
  let vtt = 'WEBVTT\n\n';
  for (let s = 0; s < RUNTIME_SECONDS; s += 2) {
    vtt += `${time(s)} --> ${time(s + 2)}\n<i>${language}</i> cue ${s} <img src=x onerror=window.__xss=1>\n\n`;
  }
  return vtt;
}

function send(res, code, type = 'text/plain', content = '') {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(content);
}

function sendFile(req, res, name) {
  const stat = fs.statSync(name, { throwIfNoEntry: false });
  if (!stat?.isFile()) return send(res, 404);
  const headers = {
    'content-type': CONTENT_TYPES[path.extname(name)] || 'application/octet-stream', 'accept-ranges': 'bytes', 'cache-control': 'no-cache',
  };
  const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const start = range ? Number(range[1]) : 0;
  const end = range?.[2] ? Number(range[2]) : stat.size - 1;
  if (start >= stat.size) return send(res, 416);
  if (range) headers['content-range'] = `bytes ${start}-${end}/${stat.size}`;
  res.writeHead(range ? 206 : 200, { ...headers, 'content-length': end - start + 1 });
  // The browser drops video requests all the time when seeking.
  fs.createReadStream(name, { start, end }).on('error', () => res.destroy()).pipe(res);
}
