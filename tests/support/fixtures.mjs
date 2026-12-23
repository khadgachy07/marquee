// Generates the test video, HLS stream and artwork with ffmpeg. Run once by `npm test`; delete tests/.output to redo it.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const OUTPUT_DIR = fileURLToPath(new URL('../.output/', import.meta.url));
export const FIXTURES_DIR = path.join(OUTPUT_DIR, 'fixtures');

function ffmpeg(cwd, ...args) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { cwd, stdio: 'inherit' });
}

function generate() {
  if (fs.existsSync(FIXTURES_DIR)) return;
  // Built in a side folder and renamed, so an interrupted run never leaves half a set behind.
  const partial = `${FIXTURES_DIR}.partial`;
  fs.rmSync(partial, { recursive: true, force: true });
  fs.mkdirSync(path.join(partial, 'hls'), { recursive: true });

  // 10 minutes, long enough for Jellyfin's resume rules, with two audio tracks.
  ffmpeg(partial,
    '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=10:d=600',
    '-f', 'lavfi', '-i', 'sine=f=440:d=600',
    '-f', 'lavfi', '-i', 'sine=f=880:d=600',
    '-map', '0', '-map', '1', '-map', '2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '20', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '32k', '-movflags', '+faststart', 'movie.mp4');
  ffmpeg(partial,
    '-i', 'movie.mp4', '-map', '0:v', '-map', '0:a:0', '-c', 'copy',
    '-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4',
    '-hls_segment_filename', 'hls/seg%d.m4s', 'hls/main.m3u8');
  ffmpeg(partial, '-f', 'lavfi', '-i', 'testsrc2=s=1280x720', '-frames:v', '1', 'art.jpg');
  ffmpeg(partial, '-f', 'lavfi', '-i', 'testsrc2=s=3200x1800', '-frames:v', '1', 'trickplay.jpg');

  fs.renameSync(partial, FIXTURES_DIR);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    generate();
  } catch (e) {
    console.error(e.code === 'ENOENT' ? 'The tests need ffmpeg to generate their test video. Install it and try again.' : e.message);
    process.exit(1);
  }
}
