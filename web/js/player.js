import { api, TICKS } from './api.js';
import { h, icon, img, clock, episodeLabel, runtime, clear } from './util.js';
import { buildDeviceProfile, capabilities } from './profile.js';
import { back, navigate } from './router.js';

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5];
const QUALITIES = [
  { label: 'Auto', sub: 'Best for your connection', bitrate: 120_000_000 },
  { label: '1080p', sub: '20 Mbps', bitrate: 20_000_000 },
  { label: '720p', sub: '8 Mbps', bitrate: 8_000_000 },
  { label: '480p', sub: '3 Mbps', bitrate: 3_000_000 },
  { label: '360p', sub: '1.5 Mbps', bitrate: 1_500_000 },
];
const SKIP_LABELS = { Intro: 'Skip Intro', Recap: 'Skip Recap', Preview: 'Skip Preview' };
const IDLE_MS = 3000;
const NEXT_UP_SECONDS = 25;
const STALL_LIMIT_MS = 45000; // give up on a stream that has loaded nothing for this long

let active = null;

export function openPlayer(id, query) {
  const t = query?.has('t') ? Number(query.get('t')) : null;
  if (active) {
    if (active.itemId !== id) active.switchTo(id, t);
    return;
  }
  active = new Player(id, t);
}

export function closePlayer() {
  if (!active) return false;
  active.destroy();
  active = null;
  return true;
}

export function isPlaying() { return !!active; }

class Player {
  constructor(itemId, startSec) {
    this.itemId = itemId;
    this.maxBitrate = Number(localStorage.getItem('mq.quality')) || QUALITIES[0].bitrate;
    this.caps = capabilities();
    this.cleanups = [];
    this.buildUI();
    this.bindEvents();
    this.init(itemId, startSec);
  }

  // ======================================================================= lifecycle
  async init(itemId, startSec) {
    this.itemId = itemId;
    this.loadToken = Symbol();
    const token = this.loadToken;
    this.resetItemState();
    this.setSpinner(true);
    try {
      let item = await api.item(itemId);
      item = await this.resolvePlayable(item);
      if (token !== this.loadToken) return;
      this.item = item;
      if (item.Id !== itemId) { this.itemId = item.Id; navigate(`/watch/${item.Id}`, { replace: true }); }

      if (startSec == null) {
        const ticks = item.UserData?.PlaybackPositionTicks || 0;
        const pct = item.RunTimeTicks ? ticks / item.RunTimeTicks : 0;
        startSec = pct > 0.95 ? 0 : ticks / TICKS;
        // Prefer this browser's own record when it's newer than Jellyfin's (e.g. right after a reload). But when Jellyfin
        // has no resume point, the title was finished or cleared (maybe on another device): only trust a record that's
        // seconds old, and never for a finished title.
        let local = null;
        try { local = JSON.parse(localStorage.getItem('mq.pos.' + item.Id) || 'null'); } catch {}
        const serverAt = Date.parse(item.UserData?.LastPlayedDate || '') || 0;
        const usable = !item.UserData?.Played && (ticks > 0 || Date.now() - local?.at < 60_000);
        if (local?.sec > 0 && local.at > serverAt && usable) {
          const localPct = item.RunTimeTicks ? (local.sec * TICKS) / item.RunTimeTicks : 0;
          startSec = localPct > 0.95 ? 0 : local.sec;
        }
      }
      // This browser already failed to resume HEVC once: ask for H.264 straight away (no effect on non-HEVC files).
      if (startSec > 0 && localStorage.getItem('mq.hevcResumeBroken') === '1') this.noHevc = true;
      this.renderTitle();
      this.updateMediaSession();
      api.segments(item.Id).then(s => { if (token === this.loadToken) this.segments = s; });
      if (item.Type === 'Episode') this.prepareEpisodes(item, token);
      await this.load({ startSec });
    } catch (e) {
      console.error(e);
      if (token === this.loadToken) this.showError(e.message?.includes('403') ? 'You don’t have permission to play this.' : 'This title couldn’t be played.');
    }
  }

  async resolvePlayable(item) {
    if (item.Type === 'Series' || item.Type === 'Season') {
      const seriesId = item.Type === 'Series' ? item.Id : item.SeriesId;
      const resumable = await api.items({ parentId: item.Id, includeItemTypes: 'Episode', filters: 'IsResumable', sortBy: 'DatePlayed', sortOrder: 'Descending', limit: 1 }).catch(() => ({}));
      let ep = resumable.Items?.[0];
      if (!ep && item.Type === 'Series') ep = (await api.nextUp(1, seriesId).catch(() => []))[0];
      if (!ep) ep = (await api.items({ parentId: item.Id, includeItemTypes: 'Episode', sortBy: 'ParentIndexNumber,IndexNumber', isPlayed: false, limit: 1 })).Items?.[0];
      if (!ep) ep = (await api.items({ parentId: item.Id, includeItemTypes: 'Episode', sortBy: 'ParentIndexNumber,IndexNumber', limit: 1 })).Items?.[0];
      if (!ep) throw new Error('No episodes');
      return api.item(ep.Id);
    }
    if (item.Type === 'BoxSet') {
      const first = (await api.items({ parentId: item.Id, sortBy: 'ProductionYear,SortName', limit: 1 })).Items?.[0];
      if (first) return api.item(first.Id);
    }
    return item;
  }

  async switchTo(itemId, startSec) {
    await this.endSession();
    this.hideNextCard();
    this.closePanels();
    this.init(itemId, startSec);
  }

  resetItemState() {
    this.segments = [];
    this.nextEp = null;
    this.nextDismissed = false;
    this.triedTranscode = false;
    this.noHevc = false;
    this.started = false;
    this.audioIndex = undefined;
    this.subIndex = undefined;
    this.burnedSub = null;
    this.source = null; // else the next item's PlaybackInfo asks for this item's media source id
    this.streams = [];
    this.clearSubs();
    this.hideNextCard();
    this.skipBtn.classList.remove('show');
    this.el.classList.remove('has-error');
    this.errorBox.replaceChildren();
  }

  /**
   * (Re)load the stream. Called on start and whenever audio/subtitle/quality changes.
   */
  async load({ startSec = 0, audioIndex = this.audioIndex, subIndex = this.subIndex, forceTranscode = false } = {}) {
    const token = this.loadToken;
    this.setSpinner(true);
    if (this.playSessionId) await this.endSession({ keepItem: true });

    const firstAudio = this.firstAudioIndex();
    const needsTranscode = forceTranscode || (audioIndex != null && firstAudio != null && audioIndex !== firstAudio);

    const info = await api.playbackInfo(this.item.Id, {
      deviceProfile: buildDeviceProfile(this.maxBitrate, { hevc: !this.noHevc }),
      maxBitrate: this.maxBitrate,
      audioStreamIndex: audioIndex,
      subtitleStreamIndex: subIndex,
      startTicks: Math.round(startSec * TICKS),
      enableDirectPlay: !needsTranscode,
      mediaSourceId: this.source?.Id,
    });
    if (token !== this.loadToken) return;
    if (info.ErrorCode) throw new Error(info.ErrorCode);
    const src = info.MediaSources?.[0];
    if (!src) throw new Error('No media source');

    // Direct play always plays the file's first audio track. If Jellyfin picked another one
    // (user language preference), ask again without direct play so the server switches tracks.
    const wantAudio = audioIndex ?? src.DefaultAudioStreamIndex;
    const firstSrcAudio = this.firstAudioIndex(src.MediaStreams || []);
    if (!needsTranscode && src.SupportsDirectPlay && wantAudio != null && firstSrcAudio != null && wantAudio !== firstSrcAudio) {
      this.source = src;
      return this.load({ startSec, audioIndex: wantAudio, subIndex, forceTranscode: true });
    }

    this.source = src;
    this.playSessionId = info.PlaySessionId;
    this.streams = src.MediaStreams || [];
    this.audioIndex = audioIndex ?? src.DefaultAudioStreamIndex ?? this.firstAudioIndex();
    this.subIndex = subIndex !== undefined ? subIndex : (src.DefaultSubtitleStreamIndex ?? -1);

    let url, method;
    if (src.SupportsDirectPlay && !needsTranscode) {
      url = api.directStreamUrl(this.item.Id, src, this.playSessionId);
      method = 'DirectPlay';
    } else if (src.TranscodingUrl) {
      url = api.withKey(src.TranscodingUrl);
      method = /TranscodeReasons=/i.test(url) ? 'Transcode' : 'DirectStream';
    } else if (src.SupportsDirectStream) {
      url = api.directStreamUrl(this.item.Id, src, this.playSessionId);
      method = 'DirectStream';
    } else throw new Error('No compatible stream');
    this.playMethod = method;

    const selSub = this.streams.find(s => s.Type === 'Subtitle' && s.Index === this.subIndex);
    this.burnedSub = selSub && (selSub.DeliveryMethod === 'Encode' || /SubtitleMethod=Encode/i.test(url)) ? selSub.Index : null;

    this.attach(url, src.TranscodingSubProtocol === 'hls' || /\.m3u8/i.test(url), startSec);
    this.applyTextSubtitle();
    this.setupTrickplay();
    this.renderBadge();
  }

  /** load() for a title that is already open: a failure shows the error box, whose "Try again" repeats the same request. */
  async reload(opts) {
    const token = this.loadToken;
    try { await this.load(opts); } catch (e) {
      if (token !== this.loadToken) return;
      console.error(e);
      this.video.pause();
      this.showError('This title couldn’t be played.', opts);
    }
  }

  attach(url, isHls, startSec) {
    this.detachMedia();
    const v = this.video;
    this.pendingSeek = startSec > 0 ? startSec : null;
    this.attachStartSec = startSec || 0;
    this.noProgress = 0;
    const useNative = isHls && this.caps.nativeHls && (this.caps.isSafari || !window.Hls?.isSupported());

    if (isHls && !useNative && window.Hls?.isSupported()) {
      const Hls = window.Hls;
      const hls = new Hls({
        startPosition: startSec || -1,
        maxBufferLength: 30,
        maxMaxBufferLength: 120,
        backBufferLength: 60,
        enableWorker: true,
        manifestLoadingTimeOut: 30000,
        manifestLoadingMaxRetry: 4,
        // Jellyfin can leave a segment request hanging when it restarts a transcode; retry instead of waiting a minute.
        fragLoadingTimeOut: 20000,
        fragLoadingMaxRetry: 6,
        fragLoadingMaxRetryTimeout: 8000,
        // No startFragPrefetch: fetching the init segment and a far-off start segment at once makes Jellyfin
        // restart the transcode mid-request, and the init request then hangs (seen when resuming as H.264).
      });
      let netRetries = 0, mediaRecovers = 0, failingSince = 0;
      const fail = (reason) => { hls.stopLoad(); this.handleMediaFailure(reason); };
      hls.on(Hls.Events.FRAG_LOADED, () => { failingSince = 0; });
      hls.on(Hls.Events.ERROR, (_, d) => {
        // Firefox (seen on macOS) can't start HEVC decoding at an open-GOP (CRA) keyframe: after a
        // resume or seek every append is dropped and the video never plays. Switch to H.264.
        if (d.details === 'bufferAppendNoProgress' && ++this.noProgress >= 3 && this.retryWithoutHevc()) return;
        if (d.type === Hls.ErrorTypes.NETWORK_ERROR) {
          failingSince ||= Date.now();
          // While there is still buffered video to play, keep retrying.
          if (Date.now() - failingSince > STALL_LIMIT_MS && v.readyState < 3) { fail(d.details); return; }
        }
        if (!d.fatal) return;
        // startLoad() can't recover a master playlist that never loaded, and hls.js has already retried it.
        if (d.type === Hls.ErrorTypes.NETWORK_ERROR && hls.levels.length && netRetries++ < 4) { setTimeout(() => hls.startLoad(), 1000 * netRetries); }
        else if (d.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecovers++ < 2) { hls.recoverMediaError(); }
        else fail(d.details);
      });
      hls.loadSource(url);
      hls.attachMedia(v);
      this.hls = hls;
      this.pendingSeek = null;
    } else {
      v.src = url;
    }
    v.play().catch(() => this.updatePlayState());
  }

  detachMedia() {
    if (this.hls) { this.hls.destroy(); this.hls = null; }
    const v = this.video;
    v.pause();
    v.removeAttribute('src');
    v.load();
  }

  /** Reload the current item as H.264 at the position we were trying to reach. Once per item. */
  retryWithoutHevc() {
    const vcodec = this.streams.find(s => s.Type === 'Video')?.Codec;
    if (this.noHevc || vcodec !== 'hevc') return false;
    this.noHevc = true;
    localStorage.setItem('mq.hevcResumeBroken', '1');
    const t = this.video.currentTime > 0.5 ? this.video.currentTime : this.attachStartSec;
    console.warn('HEVC stalled at', t, '- retrying as H.264');
    this.reload({ startSec: t, forceTranscode: true });
    return true;
  }

  handleMediaFailure(reason) {
    console.warn('playback failure', reason, this.playMethod);
    if (this.playMethod === 'DirectPlay' && !this.triedTranscode) {
      this.triedTranscode = true;
      const t = this.video.currentTime || this.pendingSeek || 0;
      this.reload({ startSec: t, forceTranscode: true });
      return;
    }
    this.showError('Playback failed. The server may be unable to transcode this file.');
  }

  async endSession({ keepItem = false } = {}) {
    clearInterval(this.progressTimer);
    if (!this.playSessionId || !this.item) return;
    const payload = this.progressPayload();
    this.savePosition(payload.PositionTicks / TICKS);
    const psid = this.playSessionId;
    const transcoding = this.playMethod !== 'DirectPlay';
    this.playSessionId = null;
    this.started = false;
    await api.reportStopped(payload);
    if (transcoding) api.stopEncoding(psid);
    if (!keepItem) this.source = null;
  }

  destroy() {
    this.loadToken = Symbol();
    this.endSession();
    this.detachMedia();
    for (const c of this.cleanups) c();
    clearTimeout(this.idleTimer);
    clearInterval(this.nextTimer);
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
    document.documentElement.classList.remove('player-open');
    this.el.classList.remove('open');
    setTimeout(() => this.el.remove(), 250);
    window.dispatchEvent(new CustomEvent('mq:player-closed'));
  }

  // ======================================================================= reporting
  /** Current position, or where we were heading if playback never got going (else a failed start reports 0:00 and wipes the resume point). */
  position() {
    const t = this.video.currentTime || 0;
    return this.started || t > 0.5 ? t : (this.attachStartSec || 0);
  }

  // Also kept in this browser: after a reload the new page reads the item before Jellyfin has saved the old session's stop.
  // shortcut: one small localStorage key per item watched, never pruned; add pruning if that ever matters.
  savePosition(sec) {
    if (this.item && sec > 0) localStorage.setItem('mq.pos.' + this.item.Id, JSON.stringify({ sec, at: Date.now() }));
  }

  progressPayload() {
    const v = this.video;
    return {
      ItemId: this.item.Id,
      MediaSourceId: this.source?.Id,
      PlaySessionId: this.playSessionId,
      PositionTicks: Math.round(this.position() * TICKS),
      IsPaused: v.paused,
      IsMuted: v.muted,
      VolumeLevel: Math.round(v.volume * 100),
      PlayMethod: this.playMethod,
      CanSeek: true,
      AudioStreamIndex: this.audioIndex,
      SubtitleStreamIndex: this.subIndex,
      RepeatMode: 'RepeatNone',
    };
  }

  // Sent every 10 s and on pause/seek/subtitle change, like Jellyfin's own web client.
  reportProgress() {
    if (!this.started || !this.playSessionId) return;
    const payload = this.progressPayload();
    this.savePosition(payload.PositionTicks / TICKS);
    api.reportProgress({ ...payload, EventName: 'timeupdate' });
  }

  // ======================================================================= UI construction
  buildUI() {
    const v = this.video = h('video.player-video', { playsInline: true, preload: 'auto' });
    v.crossOrigin = 'anonymous';
    v.volume = Number(localStorage.getItem('mq.volume') ?? 1);
    v.muted = localStorage.getItem('mq.muted') === '1';

    this.subsBox = h('div.player-subs');
    this.spinner = h('div.player-spinner', h('div.spinner'));
    this.flash = h('div.player-flash');
    this.titleEl = h('div.player-title');
    this.badge = h('span.player-badge');

    // timeline
    this.bufferedBar = h('div.tl-buffered');
    this.playedBar = h('div.tl-played');
    this.knob = h('div.tl-knob');
    this.hoverBar = h('div.tl-hover');
    this.thumbImg = h('div.tl-thumb-img');
    this.thumbTime = h('div.tl-thumb-time');
    this.thumb = h('div.tl-thumb', this.thumbImg, this.thumbTime);
    this.chapterMarks = h('div.tl-marks');
    this.bar = h('div.tl-bar', h('div.tl-track', this.bufferedBar, this.hoverBar, this.playedBar, this.chapterMarks), this.knob, this.thumb);
    this.timeLeft = h('div.tl-time');
    const timeline = h('div.timeline', this.bar, this.timeLeft);

    const btn = (name, title, fn, cls = '') => h(`button.p-btn${cls}`, { type: 'button', title, 'aria-label': title, onclick: (e) => { e.stopPropagation(); fn(e); } }, icon(name));
    this.playBtn = btn('play', 'Play (Space)', () => this.togglePlay());
    this.volBtn = btn('volume', 'Mute (M)', () => this.toggleMute());
    this.volSlider = h('input.vol-slider', { type: 'range', min: 0, max: 1, step: 0.02, value: v.muted ? 0 : v.volume, 'aria-label': 'Volume' });
    this.volSlider.oninput = () => { v.volume = Number(this.volSlider.value); v.muted = v.volume === 0; };
    this.volSlider.onclick = (e) => e.stopPropagation();
    this.nextBtn = btn('next', 'Next Episode (N)', () => this.playNext(), '.hide');
    this.epsBtn = btn('episodes', 'Episodes', () => this.togglePanel('episodes'), '.hide');
    this.subsBtn = btn('subtitles', 'Audio & Subtitles', () => this.togglePanel('tracks'));
    this.qualityBtn = btn('gear', 'Quality & speed', () => this.togglePanel('quality'));
    this.pipBtn = document.pictureInPictureEnabled ? btn('pip', 'Picture in picture', () => this.togglePip()) : null;
    this.fsBtn = btn('fullscreen', 'Full screen (F)', () => this.toggleFullscreen());

    this.panel = h('div.player-panel', { onclick: (e) => e.stopPropagation() });

    const controls = h('div.controls',
      h('div.controls-left', this.playBtn, btn('rewind', 'Back 10 seconds (←)', () => this.seekBy(-10)), btn('forward', 'Forward 10 seconds (→)', () => this.seekBy(10)),
        h('div.vol-wrap', this.volBtn, h('div.vol-pop', this.volSlider))),
      h('div.controls-center', this.titleEl),
      h('div.controls-right', this.badge, this.nextBtn, this.epsBtn, this.subsBtn, this.qualityBtn, this.pipBtn, this.fsBtn),
    );

    this.skipBtn = h('button.skip-btn', { type: 'button', onclick: (e) => { e.stopPropagation(); this.skipSegment(); } }, 'Skip Intro');
    this.nextCard = h('div.next-card', { onclick: (e) => e.stopPropagation() });
    this.errorBox = h('div.player-error');
    this.bigPlay = h('button.big-play', { type: 'button', 'aria-label': 'Play', onclick: (e) => { e.stopPropagation(); this.togglePlay(); } }, icon('play'));

    this.el = h('div.player',
      v, this.subsBox, this.spinner, this.flash, this.bigPlay,
      h('div.player-top', h('button.p-btn.back-btn', { type: 'button', 'aria-label': 'Back', onclick: (e) => { e.stopPropagation(); back(); } }, icon('back'))),
      h('div.player-bottom', timeline, controls),
      this.skipBtn, this.nextCard, this.panel, this.errorBox,
    );
    document.body.append(this.el);
    document.documentElement.classList.add('player-open');
    requestAnimationFrame(() => this.el.classList.add('open'));
    this.updateVolumeUI();
  }

  renderTitle() {
    const it = this.item;
    clear(this.titleEl);
    if (it.Type === 'Episode') this.titleEl.append(h('strong', it.SeriesName), h('span', ` ${episodeLabel(it)} `), h('span.ep-title', it.Name));
    else this.titleEl.append(h('strong', it.Name));
    document.title = `${it.Type === 'Episode' ? it.SeriesName + ' · ' : ''}${it.Name} — Marquee`;
  }

  renderBadge() {
    const label = this.playMethod === 'DirectPlay' ? 'Direct' : this.playMethod === 'DirectStream' ? 'Remux' : 'Transcode';
    this.badge.textContent = label;
    this.badge.title = `Playback: ${this.playMethod}`;
  }

  // ======================================================================= events
  bindEvents() {
    const v = this.video, el = this.el;
    const on = (target, ev, fn, opts) => { target.addEventListener(ev, fn, opts); this.cleanups.push(() => target.removeEventListener(ev, fn, opts)); };

    on(v, 'loadedmetadata', () => {
      if (this.pendingSeek != null) { v.currentTime = this.pendingSeek; this.pendingSeek = null; }
      this.updateTime();
    });
    on(v, 'playing', () => {
      this.noProgress = 0;
      this.setSpinner(false);
      this.updatePlayState();
      if (!this.started && this.playSessionId) {
        this.started = true;
        api.reportStart({ ...this.progressPayload(), EventName: 'unpause' });
        clearInterval(this.progressTimer);
        this.progressTimer = setInterval(() => this.reportProgress(), 10000);
      }
    });
    on(v, 'pause', () => { this.updatePlayState(); this.reportProgress(); this.wake(); });
    on(v, 'play', () => this.updatePlayState());
    on(v, 'waiting', () => this.setSpinner(true));
    on(v, 'seeking', () => this.setSpinner(true));
    on(v, 'canplay', () => this.setSpinner(false));
    on(v, 'seeked', () => { this.setSpinner(v.readyState < 3); this.reportProgress(); });
    on(v, 'timeupdate', () => this.updateTime());
    on(v, 'progress', () => this.updateBuffered());
    on(v, 'volumechange', () => {
      localStorage.setItem('mq.volume', String(v.volume));
      localStorage.setItem('mq.muted', v.muted ? '1' : '0');
      this.updateVolumeUI();
    });
    on(v, 'ended', () => this.onEnded());
    on(v, 'error', () => { if (!this.hls && v.error && v.getAttribute('src')) this.handleMediaFailure(v.error.message || v.error.code); });

    // Idle / controls visibility
    on(el, 'pointermove', (e) => { if (e.pointerType === 'mouse') this.wake(); });
    on(el, 'pointerdown', (e) => {
      if (e.pointerType !== 'mouse') {
        if (e.target === v || e.target === el || e.target === this.subsBox) {
          if (el.classList.contains('idle')) { this.wake(); e.preventDefault(); return; }
          this.handleTouchTap(e);
        } else this.wake();
      }
    });
    on(el, 'click', (e) => {
      if (this.panel.classList.contains('open')) { this.closePanels(); return; }
      if (e.pointerType && e.pointerType !== 'mouse') return;
      if (e.target === v || e.target === el || e.target === this.subsBox || e.target === this.flash) this.togglePlay(true);
    });
    on(el, 'dblclick', (e) => { if (e.target === v || e.target === el) this.toggleFullscreen(); });

    on(document, 'keydown', (e) => this.onKey(e));
    on(document, 'fullscreenchange', () => {
      const fs = !!document.fullscreenElement;
      this.fsBtn.replaceChildren(icon(fs ? 'exitFullscreen' : 'fullscreen'));
    });
    on(window, 'pagehide', () => this.endSession());

    // Timeline scrubbing
    let dragging = false;
    const pct = (e) => {
      const r = this.bar.getBoundingClientRect();
      return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    };
    on(this.bar, 'pointerdown', (e) => {
      e.stopPropagation();
      dragging = true;
      this.bar.setPointerCapture(e.pointerId);
      this.el.classList.add('scrubbing');
      this.previewAt(pct(e), true);
    });
    on(this.bar, 'pointermove', (e) => { this.previewAt(pct(e), dragging); });
    on(this.bar, 'pointerup', (e) => {
      if (!dragging) return;
      dragging = false;
      this.el.classList.remove('scrubbing');
      const d = this.duration();
      if (d) this.seekTo(pct(e) * d);
      this.thumb.classList.remove('show');
    });
    on(this.bar, 'pointerleave', () => { if (!dragging) { this.thumb.classList.remove('show'); this.hoverBar.style.width = '0'; } });
    on(this.bar, 'click', (e) => e.stopPropagation());

    this.wake();
  }

  onKey(e) {
    if (e.target.closest?.('input, select, textarea') && e.target !== this.volSlider) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const v = this.video;
    let handled = true;
    switch (e.key) {
      case ' ': case 'k': case 'K': this.togglePlay(true); break;
      case 'ArrowLeft': case 'j': case 'J': this.seekBy(-10); break;
      case 'ArrowRight': case 'l': case 'L': this.seekBy(10); break;
      case 'ArrowUp': v.muted = false; v.volume = Math.min(1, v.volume + 0.05); this.flashIcon('volume'); break;
      case 'ArrowDown': v.volume = Math.max(0, v.volume - 0.05); this.flashIcon(v.volume ? 'volume' : 'mute'); break;
      case 'm': case 'M': this.toggleMute(); break;
      case 'f': case 'F': this.toggleFullscreen(); break;
      case 'n': case 'N': if (this.nextEp) this.playNext(); break;
      case 's': case 'S': if (this.skipBtn.classList.contains('show')) this.skipSegment(); break;
      case 'c': case 'C': this.cycleSubtitles(); break;
      case 'Escape':
        if (this.panel.classList.contains('open')) this.closePanels();
        else if (!document.fullscreenElement) back();
        else handled = false;
        break;
      default:
        if (/^[0-9]$/.test(e.key) && this.duration()) this.seekTo(this.duration() * Number(e.key) / 10);
        else handled = false;
    }
    if (handled) { e.preventDefault(); this.wake(); }
  }

  handleTouchTap(e) {
    const now = Date.now();
    const r = this.el.getBoundingClientRect();
    const side = e.clientX < r.width * 0.35 ? -1 : e.clientX > r.width * 0.65 ? 1 : 0;
    if (this.lastTap && now - this.lastTap.t < 300 && side && side === this.lastTap.side) {
      this.seekBy(side * 10);
      this.lastTap = null;
      return;
    }
    this.lastTap = { t: now, side };
    clearTimeout(this.tapTimer);
    this.tapTimer = setTimeout(() => { this.el.classList.add('idle'); }, 300);
  }

  wake() {
    this.el.classList.remove('idle');
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (!this.video.paused && !this.panel.classList.contains('open') && !this.el.classList.contains('scrubbing')) this.el.classList.add('idle');
    }, IDLE_MS);
  }

  // ======================================================================= controls
  togglePlay(flash = false) {
    const v = this.video;
    if (v.paused || v.ended) { v.play().catch(() => {}); if (flash) this.flashIcon('play'); }
    else { v.pause(); if (flash) this.flashIcon('pause'); }
  }

  updatePlayState() {
    const paused = this.video.paused;
    this.playBtn.replaceChildren(icon(paused ? 'play' : 'pause'));
    this.playBtn.title = paused ? 'Play (Space)' : 'Pause (Space)';
    this.el.classList.toggle('paused', paused);
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = paused ? 'paused' : 'playing';
  }

  flashIcon(name) {
    this.flash.replaceChildren(icon(name));
    this.flash.classList.remove('pulse');
    void this.flash.offsetWidth;
    this.flash.classList.add('pulse');
  }

  duration() {
    const d = this.video.duration;
    if (isFinite(d) && d > 0) return d;
    return this.item?.RunTimeTicks ? this.item.RunTimeTicks / TICKS : 0;
  }

  seekTo(sec) {
    const d = this.duration();
    sec = Math.max(0, Math.min(d ? d - 0.5 : sec, sec));
    if (this.video.readyState === 0) { this.pendingSeek = sec; return; }
    this.video.currentTime = sec;
    this.updateTime(sec);
  }

  seekBy(delta) {
    this.seekTo((this.video.currentTime || 0) + delta);
    this.flashIcon(delta < 0 ? 'rewind' : 'forward');
  }

  toggleMute() {
    const v = this.video;
    if (v.muted || v.volume === 0) { v.muted = false; if (v.volume === 0) v.volume = 0.5; }
    else v.muted = true;
    this.flashIcon(v.muted ? 'mute' : 'volume');
  }

  updateVolumeUI() {
    const v = this.video;
    const muted = v.muted || v.volume === 0;
    this.volBtn.replaceChildren(icon(muted ? 'mute' : 'volume'));
    this.volSlider.value = muted ? 0 : v.volume;
    this.volSlider.style.setProperty('--val', `${(muted ? 0 : v.volume) * 100}%`);
  }

  toggleFullscreen() {
    if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); return; }
    if (this.el.requestFullscreen) this.el.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
    else if (this.video.webkitEnterFullscreen) this.video.webkitEnterFullscreen();
  }

  async togglePip() {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await this.video.requestPictureInPicture();
    } catch {}
  }

  setSpinner(on) { this.spinner.classList.toggle('show', !!on); }

  showError(msg, retry = { startSec: this.position(), forceTranscode: true }) {
    this.setSpinner(false);
    this.el.classList.add('has-error');
    this.errorBox.replaceChildren(h('div.player-error-box',
      h('h2', 'Playback error'), h('p', msg),
      h('div.player-error-actions',
        h('button.btn.btn-play', { type: 'button', onclick: () => { this.el.classList.remove('has-error'); this.load(retry).catch(() => this.showError(msg, retry)); } }, 'Try again'),
        h('button.btn.btn-info', { type: 'button', onclick: () => back() }, 'Go back'))));
  }

  // ======================================================================= time / timeline
  updateTime(forced) {
    const v = this.video;
    const t = forced ?? v.currentTime ?? 0;
    const d = this.duration();
    const p = d ? Math.min(100, (t / d) * 100) : 0;
    if (!this.el.classList.contains('scrubbing')) {
      this.playedBar.style.width = `${p}%`;
      this.knob.style.left = `${p}%`;
    }
    this.timeLeft.textContent = d ? clock(d - t) : '';
    this.updateBuffered();
    this.checkSegments(t);
    this.checkNextUp(t, d);
    if ('mediaSession' in navigator && d && navigator.mediaSession.setPositionState) {
      try { navigator.mediaSession.setPositionState({ duration: d, position: Math.min(t, d), playbackRate: v.playbackRate }); } catch {}
    }
  }

  updateBuffered() {
    const v = this.video, d = this.duration();
    if (!d || !v.buffered.length) return;
    const t = v.currentTime;
    let end = 0;
    for (let i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) <= t + 0.5 && v.buffered.end(i) >= t) end = v.buffered.end(i);
    }
    this.bufferedBar.style.width = `${Math.min(100, (end / d) * 100)}%`;
  }

  previewAt(p, scrubbing) {
    const d = this.duration();
    if (!d) return;
    const t = p * d;
    this.hoverBar.style.width = `${p * 100}%`;
    if (scrubbing) { this.playedBar.style.width = `${p * 100}%`; this.knob.style.left = `${p * 100}%`; }
    this.thumbTime.textContent = clock(t);
    const barW = this.bar.clientWidth;
    const tw = this.thumb.offsetWidth || 160;
    const x = Math.min(barW - tw / 2, Math.max(tw / 2, p * barW));
    this.thumb.style.left = `${x}px`;
    this.thumb.classList.add('show');
    this.renderTrickplay(t);
  }

  setupTrickplay() {
    this.trick = null;
    const tp = this.item?.Trickplay?.[this.source?.Id] || (this.item?.Trickplay && Object.values(this.item.Trickplay)[0]);
    if (!tp) { this.thumb.classList.remove('has-img'); return; }
    const widths = Object.keys(tp).map(Number).sort((a, b) => Math.abs(a - 320) - Math.abs(b - 320));
    const w = widths[0];
    const info = tp[w];
    this.trick = { ...info, width: w };
    this.thumb.classList.add('has-img');
    const scale = 200 / info.Width;
    this.thumbImg.style.width = `${info.Width * scale}px`;
    this.thumbImg.style.height = `${info.Height * scale}px`;
    this.trick.scale = scale;
  }

  renderTrickplay(t) {
    const tr = this.trick;
    if (!tr) return;
    const idx = Math.min(tr.ThumbnailCount - 1, Math.floor((t * 1000) / tr.Interval));
    const perSheet = tr.TileWidth * tr.TileHeight;
    const sheet = Math.floor(idx / perSheet);
    const k = idx % perSheet;
    const x = (k % tr.TileWidth) * tr.Width * tr.scale;
    const y = Math.floor(k / tr.TileWidth) * tr.Height * tr.scale;
    const url = api.trickplayUrl(this.item.Id, tr.width, sheet, this.source?.Id);
    const s = this.thumbImg.style;
    s.backgroundImage = `url("${url}")`;
    s.backgroundSize = `${tr.TileWidth * tr.Width * tr.scale}px auto`;
    s.backgroundPosition = `-${x}px -${y}px`;
  }

  // ======================================================================= segments (skip intro)
  checkSegments(t) {
    const ticks = t * TICKS;
    const seg = this.segments.find(s => SKIP_LABELS[s.Type] && ticks >= s.StartTicks && ticks < s.EndTicks - 2 * TICKS);
    if (seg) {
      if (this.activeSeg !== seg) {
        this.activeSeg = seg;
        this.skipBtn.textContent = SKIP_LABELS[seg.Type];
      }
      this.skipBtn.classList.add('show');
    } else if (this.activeSeg) {
      this.activeSeg = null;
      this.skipBtn.classList.remove('show');
    }
  }

  skipSegment() {
    if (!this.activeSeg) return;
    this.seekTo(this.activeSeg.EndTicks / TICKS);
    this.skipBtn.classList.remove('show');
    this.activeSeg = null;
  }

  // ======================================================================= episodes / next up
  async prepareEpisodes(ep, token) {
    this.nextBtn.classList.remove('hide');
    this.epsBtn.classList.remove('hide');
    const [next, eps] = await Promise.all([
      api.nextEpisode(ep).catch(() => null),
      api.episodes(ep.SeriesId, ep.SeasonId).catch(() => []),
    ]);
    if (token !== this.loadToken) return;
    this.nextEp = next;
    this.seasonEps = eps;
    this.nextBtn.classList.toggle('hide', !next);
  }

  checkNextUp(t, d) {
    if (!this.nextEp || this.nextDismissed || !d || this.nextCard.classList.contains('show')) return;
    const outro = this.segments.find(s => s.Type === 'Outro');
    const trigger = outro ? outro.StartTicks / TICKS : d - NEXT_UP_SECONDS;
    if (t >= trigger && t < d - 1 && !this.video.paused) this.showNextCard();
  }

  showNextCard() {
    const n = this.nextEp;
    let remaining = 10;
    const count = h('span', String(remaining));
    const fill = h('div.next-fill');
    clear(this.nextCard).append(
      h('div.next-art', img(api.landscape(n, 400).src, n.Name), h('div.next-play', icon('play'))),
      h('div.next-body',
        h('div.next-label', 'Next Episode'),
        h('div.next-name', `${episodeLabel(n)} · ${n.Name}`),
        h('div.next-actions',
          h('button.btn.btn-play.next-go', { type: 'button', onclick: () => this.playNext() }, fill, h('span.next-go-label', icon('play'), 'Next episode in ', count)),
          h('button.btn.btn-ghost', { type: 'button', onclick: () => { this.nextDismissed = true; this.hideNextCard(); } }, 'Watch credits'),
        ),
      ),
    );
    this.nextCard.querySelector('.next-art').onclick = () => this.playNext();
    this.nextCard.classList.add('show');
    clearInterval(this.nextTimer);
    requestAnimationFrame(() => fill.classList.add('run'));
    this.nextTimer = setInterval(() => {
      if (this.video.paused && !this.video.ended) return; // an ended video also counts as paused
      remaining--;
      count.textContent = String(Math.max(0, remaining));
      if (remaining <= 0) { clearInterval(this.nextTimer); this.playNext(); }
    }, 1000);
  }

  hideNextCard() {
    clearInterval(this.nextTimer);
    this.nextCard?.classList.remove('show');
  }

  playNext() {
    if (!this.nextEp) return;
    const id = this.nextEp.Id;
    this.hideNextCard();
    navigate(`/watch/${id}?t=0`, { replace: true });
  }

  onEnded() {
    this.reportProgress();
    if (this.nextEp && !this.nextDismissed) this.playNext();
    else if (this.nextEp) this.showNextCard();
    else back();
  }

  // ======================================================================= tracks
  firstAudioIndex(streams = this.streams || this.source?.MediaStreams || []) {
    const a = streams.filter(s => s.Type === 'Audio');
    return a.length ? Math.min(...a.map(s => s.Index)) : null;
  }

  clearSubs() {
    if (this.trackEl) { this.trackEl.remove(); this.trackEl = null; }
    this.subsBox?.replaceChildren();
  }

  applyTextSubtitle() {
    this.clearSubs();
    const s = this.streams.find(x => x.Type === 'Subtitle' && x.Index === this.subIndex);
    if (!s || this.burnedSub != null || !s.DeliveryUrl) return;
    const track = h('track', { kind: 'subtitles', srclang: s.Language || 'und', label: s.DisplayTitle || 'Subtitles' });
    track.src = api.withKey(s.DeliveryUrl);
    track.default = true;
    this.video.append(track);
    this.trackEl = track;
    const tt = track.track;
    tt.mode = 'hidden';
    const render = () => {
      const cues = Array.from(tt.activeCues || []);
      this.subsBox.replaceChildren(...cues.map(c => {
        const span = h('span.cue');
        span.innerHTML = sanitizeCue(c.text);
        return h('div.cue-line', span);
      }));
    };
    tt.addEventListener('cuechange', render);
  }

  async selectSubtitle(index) {
    const s = this.streams.find(x => x.Type === 'Subtitle' && x.Index === index);
    const needsBurn = s && !s.IsTextSubtitleStream;
    const wasBurned = this.burnedSub != null;
    this.subIndex = index;
    if (needsBurn || wasBurned) {
      await this.reload({ startSec: this.video.currentTime, subIndex: index, forceTranscode: needsBurn });
    } else {
      this.applyTextSubtitle();
      this.reportProgress();
    }
  }

  async selectAudio(index) {
    if (index === this.audioIndex) return;
    await this.reload({ startSec: this.video.currentTime, audioIndex: index });
  }

  async selectQuality(bitrate) {
    this.maxBitrate = bitrate;
    localStorage.setItem('mq.quality', String(bitrate));
    await this.reload({ startSec: this.video.currentTime });
  }

  cycleSubtitles() {
    const subs = this.streams.filter(s => s.Type === 'Subtitle' && s.IsTextSubtitleStream);
    const order = [-1, ...subs.map(s => s.Index)];
    const i = order.indexOf(this.subIndex ?? -1);
    this.selectSubtitle(order[(i + 1) % order.length]);
  }

  // ======================================================================= panels
  togglePanel(kind) {
    if (this.panel.classList.contains('open') && this.panel.dataset.kind === kind) { this.closePanels(); return; }
    this.panel.dataset.kind = kind;
    clear(this.panel);
    if (kind === 'tracks') this.renderTracksPanel();
    else if (kind === 'quality') this.renderQualityPanel();
    else if (kind === 'episodes') this.renderEpisodesPanel();
    this.panel.classList.add('open');
    this.wake();
  }

  closePanels() { this.panel.classList.remove('open'); }

  renderTracksPanel() {
    const audio = this.streams.filter(s => s.Type === 'Audio');
    const subs = this.streams.filter(s => s.Type === 'Subtitle');
    const opt = (label, selected, fn, sub) => h('button.panel-opt', { type: 'button', class: selected ? 'selected' : null, onclick: () => { this.closePanels(); fn(); } },
      h('span.panel-check', selected ? icon('check') : null), h('span', label, sub ? h('small', sub) : null));
    this.panel.append(h('div.panel-cols',
      h('div.panel-col', h('h4', 'Audio'),
        audio.length ? audio.map(a => opt(a.DisplayTitle || a.Language || `Track ${a.Index}`, a.Index === this.audioIndex, () => this.selectAudio(a.Index))) : h('p.muted', 'Default')),
      h('div.panel-col', h('h4', 'Subtitles'),
        opt('Off', this.subIndex == null || this.subIndex === -1, () => this.selectSubtitle(-1)),
        subs.map(s => opt(s.DisplayTitle || s.Language || `Track ${s.Index}`, s.Index === this.subIndex, () => this.selectSubtitle(s.Index), s.IsTextSubtitleStream ? null : 'burned in'))),
    ));
  }

  setSpeed(rate) {
    // defaultPlaybackRate survives the reloads done for audio/subtitle/quality changes.
    this.video.defaultPlaybackRate = this.video.playbackRate = rate;
  }

  renderQualityPanel() {
    const src = this.source;
    const vstream = this.streams.find(s => s.Type === 'Video');
    const v = this.video;
    const opt = (label, selected, fn) => h('button.panel-opt', { type: 'button', class: selected ? 'selected' : null, onclick: () => { this.closePanels(); fn(); } },
      h('span.panel-check', selected ? icon('check') : null), h('span', label));
    const fill = v.classList.contains('fill');
    this.panel.append(h('div.panel-cols', h('div.panel-col',
      h('h4', 'Quality'),
      QUALITIES.map(q => h('button.panel-opt', { type: 'button', class: q.bitrate === this.maxBitrate ? 'selected' : null, onclick: () => { this.closePanels(); this.selectQuality(q.bitrate); } },
        h('span.panel-check', q.bitrate === this.maxBitrate ? icon('check') : null), h('span', q.label, h('small', q.sub)))),
      h('div.panel-stats',
        h('div', h('span', 'Playback'), h('b', this.playMethod || '—')),
        vstream ? h('div', h('span', 'Source'), h('b', `${vstream.Codec?.toUpperCase() || ''} ${vstream.Width || ''}×${vstream.Height || ''}${vstream.VideoRangeType && vstream.VideoRangeType !== 'SDR' ? ' ' + vstream.VideoRangeType : ''}`)) : null,
        src?.Bitrate ? h('div', h('span', 'Bitrate'), h('b', `${(src.Bitrate / 1e6).toFixed(1)} Mbps`)) : null,
        src?.TranscodingUrl && this.playMethod !== 'DirectPlay' ? h('div', h('span', 'Reason'), h('b', decodeURIComponent((src.TranscodingUrl.match(/TranscodeReasons=([^&]+)/) || [, 'Remux'])[1]).replace(/,/g, ', '))) : null,
      ),
    ), h('div.panel-col',
      h('h4', 'Playback Speed'),
      SPEEDS.map(r => opt(r === 1 ? '1x (Normal)' : `${r}x`, r === v.playbackRate, () => this.setSpeed(r))),
      h('h4', 'Picture'),
      opt('Fit to screen', !fill, () => v.classList.remove('fill')),
      opt('Fill screen', fill, () => v.classList.add('fill')),
    )));
  }

  renderEpisodesPanel() {
    const eps = this.seasonEps || [];
    const list = h('div.panel-eps');
    this.panel.append(h('h4', `Season ${this.item.ParentIndexNumber ?? ''}`), list);
    for (const ep of eps) {
      const cur = ep.Id === this.item.Id;
      const row = h('button.panel-ep', { type: 'button', class: cur ? 'current' : null, onclick: () => { this.closePanels(); if (!cur) navigate(`/watch/${ep.Id}`, { replace: true }); } },
        h('div.panel-ep-thumb', img(api.landscape(ep, 320).src, ep.Name)),
        h('div.panel-ep-body', h('div', h('b', `${ep.IndexNumber}. ${ep.Name}`)), h('small', runtime(ep.RunTimeTicks)), cur ? null : h('p', ep.Overview || '')));
      list.append(row);
      if (cur) requestAnimationFrame(() => row.scrollIntoView({ block: 'center' }));
    }
  }

  // ======================================================================= media session
  updateMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const it = this.item;
    const art = api.poster(it, 512) || api.landscape(it, 512).src;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: it.Name,
        artist: it.Type === 'Episode' ? `${it.SeriesName} · ${episodeLabel(it)}` : (it.ProductionYear ? String(it.ProductionYear) : ''),
        artwork: art ? [{ src: new URL(art, location.href).href, sizes: '512x512', type: 'image/jpeg' }] : [],
      });
      const ms = navigator.mediaSession;
      ms.setActionHandler('play', () => this.video.play());
      ms.setActionHandler('pause', () => this.video.pause());
      ms.setActionHandler('seekbackward', () => this.seekBy(-10));
      ms.setActionHandler('seekforward', () => this.seekBy(10));
      ms.setActionHandler('seekto', (d) => this.seekTo(d.seekTime));
      ms.setActionHandler('nexttrack', this.item.Type === 'Episode' ? () => this.playNext() : null);
    } catch {}
  }
}

function sanitizeCue(text) {
  const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return esc
    .replace(/&lt;(\/?)(i|b|u)&gt;/gi, '<$1$2>')
    .replace(/&lt;[^&]*?&gt;/g, '')
    .replace(/\{\\[^}]*\}/g, '')
    .replace(/\n/g, '<br>');
}
