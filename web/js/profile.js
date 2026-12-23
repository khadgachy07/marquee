// Builds a Jellyfin DeviceProfile from what this browser can actually decode,
// so the server direct-plays whenever possible and only transcodes when needed.

const v = document.createElement('video');
const can = (type) => {
  try {
    if (v.canPlayType(type).replace('no', '')) return true;
    const MS = window.ManagedMediaSource || window.MediaSource;
    return !!(MS && MS.isTypeSupported && MS.isTypeSupported(type));
  } catch { return false; }
};

export function capabilities() {
  const ua = navigator.userAgent;
  // Every iOS/iPadOS browser, and the Marquee iOS app's web view, is WebKit; their user agents can lack
  // "Safari/", but they should get Apple's native HLS (AirPlay, lower power) and Safari's audio limits.
  const isIOS = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  const isSafari = isIOS || (/Safari\//.test(ua) && !/Chrome|Chromium|Edg\//.test(ua));
  const caps = {
    h264: can('video/mp4; codecs="avc1.640029"'),
    hevc: can('video/mp4; codecs="hvc1.2.4.L153.B0"') || can('video/mp4; codecs="hev1.1.6.L120.90"'),
    av1: can('video/mp4; codecs="av01.0.08M.08"'),
    vp9: can('video/webm; codecs="vp9"') || can('video/mp4; codecs="vp09.00.10.08"'),
    vp8: can('video/webm; codecs="vp8"'),
    aac: true,
    mp3: can('audio/mpeg'),
    opus: can('audio/webm; codecs="opus"') || can('audio/mp4; codecs="opus"'),
    flac: can('audio/flac') || can('audio/mp4; codecs="flac"'),
    ac3: can('audio/mp4; codecs="ac-3"'),
    eac3: can('audio/mp4; codecs="ec-3"'),
    vorbis: can('audio/webm; codecs="vorbis"'),
    // Firefox says "maybe" to MKV but downloads the whole file before the first frame, so let
    // Jellyfin remux MKV to HLS there instead (stream copy, no re-encode).
    mkv: !/Firefox\//.test(ua) && (!!(v.canPlayType('video/x-matroska') || v.canPlayType('video/mkv')) || /Edg\/.*Windows/.test(ua)),
    nativeHls: !!v.canPlayType('application/vnd.apple.mpegurl'),
    hdr: matchMedia('(dynamic-range: high)').matches,
    isSafari,
  };
  return caps;
}

export function buildDeviceProfile(maxBitrate = 120_000_000, { hevc = true } = {}) {
  const c = capabilities();
  if (!hevc) c.hevc = false; // player fallback: ask Jellyfin for H.264 instead
  const videoCodecs = ['h264', c.hevc && 'hevc', c.av1 && 'av1', c.vp9 && 'vp9'].filter(Boolean);
  const audioCodecs = ['aac', c.mp3 && 'mp3', c.ac3 && 'ac3', c.eac3 && 'eac3', c.opus && 'opus', c.flac && 'flac'].filter(Boolean);
  const hlsVideo = [c.hevc && 'hevc', 'h264', c.av1 && 'av1'].filter(Boolean);
  const hlsAudio = ['aac', c.mp3 && 'mp3', c.ac3 && 'ac3', c.eac3 && 'eac3', c.opus && !c.isSafari && 'opus', c.flac && !c.isSafari && 'flac'].filter(Boolean);
  const rangeTypes = c.hdr ? 'SDR|HDR10|HDR10Plus|HLG' : 'SDR';

  const direct = [
    { Container: 'mp4,m4v,mov', Type: 'Video', VideoCodec: videoCodecs.join(','), AudioCodec: audioCodecs.join(',') },
  ];
  if (c.vp9 || c.vp8 || c.av1) direct.push({ Container: 'webm', Type: 'Video', VideoCodec: ['vp8', 'vp9', c.av1 && 'av1'].filter(Boolean).join(','), AudioCodec: 'vorbis,opus' });
  if (c.mkv) direct.push({ Container: 'mkv', Type: 'Video', VideoCodec: videoCodecs.join(','), AudioCodec: audioCodecs.join(',') });
  direct.push({ Container: 'mp3', Type: 'Audio' }, { Container: 'aac,m4a', Type: 'Audio', AudioCodec: 'aac' });

  return {
    Name: 'Marquee Web',
    MaxStreamingBitrate: maxBitrate,
    MaxStaticBitrate: 200_000_000,
    MusicStreamingTranscodingBitrate: 384000,
    DirectPlayProfiles: direct,
    TranscodingProfiles: [
      // fMP4 HLS lets the server copy HEVC/AV1 streams instead of re-encoding them.
      {
        Container: 'mp4', Type: 'Video', Protocol: 'hls', Context: 'Streaming',
        VideoCodec: hlsVideo.join(','), AudioCodec: hlsAudio.join(','),
        MaxAudioChannels: '6', MinSegments: 1, BreakOnNonKeyFrames: true,
      },
      {
        Container: 'ts', Type: 'Video', Protocol: 'hls', Context: 'Streaming',
        VideoCodec: 'h264', AudioCodec: 'aac,mp3',
        MaxAudioChannels: '6', MinSegments: 1, BreakOnNonKeyFrames: true,
      },
      { Container: 'mp3', Type: 'Audio', AudioCodec: 'mp3', Context: 'Streaming', Protocol: 'http', MaxAudioChannels: '2' },
    ],
    ContainerProfiles: [],
    CodecProfiles: [
      {
        Type: 'Video', Codec: 'h264',
        Conditions: [
          { Condition: 'NotEquals', Property: 'IsAnamorphic', Value: 'true', IsRequired: false },
          { Condition: 'EqualsAny', Property: 'VideoProfile', Value: 'high|main|baseline|constrained baseline', IsRequired: false },
          { Condition: 'EqualsAny', Property: 'VideoRangeType', Value: 'SDR', IsRequired: false },
          { Condition: 'LessThanEqual', Property: 'VideoLevel', Value: '52', IsRequired: false },
          { Condition: 'NotEquals', Property: 'IsInterlaced', Value: 'true', IsRequired: false },
        ],
      },
      {
        Type: 'Video', Codec: 'hevc',
        Conditions: [
          { Condition: 'NotEquals', Property: 'IsAnamorphic', Value: 'true', IsRequired: false },
          { Condition: 'EqualsAny', Property: 'VideoProfile', Value: 'main|main 10', IsRequired: false },
          { Condition: 'EqualsAny', Property: 'VideoRangeType', Value: rangeTypes, IsRequired: false },
          { Condition: 'NotEquals', Property: 'IsInterlaced', Value: 'true', IsRequired: false },
        ],
      },
      {
        Type: 'Video', Codec: 'av1',
        Conditions: [
          { Condition: 'EqualsAny', Property: 'VideoRangeType', Value: rangeTypes, IsRequired: false },
        ],
      },
      {
        Type: 'Video', Codec: 'vp9',
        Conditions: [
          { Condition: 'EqualsAny', Property: 'VideoRangeType', Value: rangeTypes, IsRequired: false },
        ],
      },
    ],
    SubtitleProfiles: [
      // Text subs are converted to WebVTT and rendered by the player; image subs get burned in.
      { Format: 'vtt', Method: 'External' },
      { Format: 'webvtt', Method: 'External' },
      { Format: 'pgssub', Method: 'Encode' },
      { Format: 'pgs', Method: 'Encode' },
      { Format: 'dvdsub', Method: 'Encode' },
      { Format: 'dvbsub', Method: 'Encode' },
      { Format: 'vobsub', Method: 'Encode' },
    ],
    ResponseProfiles: [{ Type: 'Video', Container: 'm4v', MimeType: 'video/mp4' }],
  };
}
