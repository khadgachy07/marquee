import assert from 'node:assert/strict';
import { appTest, eventually } from './support/app-test.mjs';
import { IDS, TICKS } from './support/mock-jellyfin.mjs';

appTest('player', async ({ page, mock, step }) => {
  const lastPlaybackInfo = () => mock.requests(/PlaybackInfo/).at(-1).body;

  await step('plays a file directly and tells Jellyfin', async () => {
    await page.watch(IDS.directMovie);
    assert.equal(await page.text('.player-badge'), 'Direct');
    assert.match(await page.eval(() => document.title), /^Direct Movie/);
    const [start] = await eventually(() => { const r = mock.requests(/POST \/Sessions\/Playing$/); return r.length && r; }, 'the start report');
    assert.equal(start.body.ItemId, IDS.directMovie);
    assert.equal(start.body.PlayMethod, 'DirectPlay');
  });

  await step('follows the keyboard', async () => {
    await page.press(' ');
    await page.waitFor(() => document.querySelector('video').paused);
    await page.press('5');
    await page.waitForTime(300);
    await page.press('ArrowRight');
    await page.waitForTime(310);
    await page.press('ArrowLeft');
    await page.waitForTime(300);
    await page.press('m');
    assert.equal((await page.video()).muted, true);
    await page.press('ArrowUp');
    assert.equal((await page.video()).muted, false);
    await page.press('ArrowDown');
    await page.press('ArrowDown');
    assert.equal(Math.round((await page.video()).volume * 100), 90);
    await page.press(' ');
    await page.waitForPlaying();
  });

  await step('seeks on the timeline, with a preview picture', async () => {
    await page.moveMouse(600, 300);
    const bar = await page.eval(() => document.querySelector('.tl-bar').getBoundingClientRect().toJSON());
    const [x, y] = [bar.left + bar.width / 4, bar.top + bar.height / 2];
    await page.moveMouse(x, y);
    await page.waitForText('.tl-thumb.show .tl-thumb-time', '2:');
    assert.match(await page.eval(() => document.querySelector('.tl-thumb-img').style.backgroundImage), /Trickplay/);
    await page.clickAt(x, y);
    await page.waitForTime(150, 5);
    await page.drag([x, y], [bar.left + bar.width / 2, y]);
    await page.waitForTime(300, 5);
  });

  await step('shows text subtitles, keeping only safe formatting', async () => {
    await page.press('c');
    await page.waitForText('.player-subs .cue i', 'English');
    assert.equal(await page.count('.player-subs img'), 0);
    assert.equal(await page.eval(() => window.__xss), undefined);
    await page.press('c');
    await page.waitForText('.player-subs .cue i', 'Hindi');
  });

  await step('turns subtitles off', async () => {
    await page.pickOption('Audio & Subtitles', 'Off');
    await page.waitForGone('.player-subs .cue');
  });

  await step('changes the speed and the picture size', async () => {
    await page.pickOption('Quality & speed', '1.5x');
    await page.pickOption('Quality & speed', 'Fill screen');
    const { speed, fit } = await page.video();
    assert.equal(speed, 1.5);
    assert.equal(fit, 'cover');
  });

  await step('switches the audio track, keeping the position and speed', async () => {
    await page.seek(200);
    await page.waitForTime(200, 5);
    await page.pickOption('Audio & Subtitles', 'Hindi AAC');
    await page.waitForText('.player-badge', 'Transcode');
    await page.waitForPlaying();
    await page.waitForTime(202, 10);
    assert.equal(lastPlaybackInfo().AudioStreamIndex, 2);
    assert.equal((await page.video()).speed, 1.5);
  });

  await step('asks Jellyfin to draw picture subtitles into the video', async () => {
    await page.pickOption('Audio & Subtitles', 'Picture subtitles');
    await eventually(() => lastPlaybackInfo().SubtitleStreamIndex === 5, 'the request');
    await page.waitForPlaying();
    assert.equal(await page.count('.player-subs .cue'), 0);
  });

  await step('closes an open menu first when Escape is pressed', async () => {
    await page.moveMouse(500, 250);
    await page.click('.p-btn[title="Quality & speed"]');
    await page.waitForElement('.player-panel.open');
    await page.press('Escape');
    await page.waitForGone('.player-panel.open');
    assert.equal(await page.count('.player'), 1);
  });

  await step('hides the controls while playing', async () => {
    await page.moveMouse(500, 250);
    await page.waitForGone('.player.idle');
    await page.waitForElement('.player.idle');
  });

  await step('reports the position when leaving', async () => {
    const { time } = await page.video();
    await page.leavePlayer();
    const stopped = await eventually(() => mock.requests(/Playing\/Stopped/).at(-1), 'the stop report');
    assert.ok(Math.abs(stopped.body.PositionTicks / TICKS - time) < 5);
    await eventually(() => mock.requests(/DELETE \/Videos\/ActiveEncodings/).length, 'the conversion to be stopped');
  });

  await step('remembers the chosen quality', async () => {
    await page.watch(IDS.movie(30));
    await page.pickOption('Quality & speed', '360p');
    await page.waitForText('.player-badge', 'Transcode');
    await page.leavePlayer();
    await page.watch(IDS.movie(31));
    assert.equal(lastPlaybackInfo().MaxStreamingBitrate, 1_500_000);
    await page.eval(() => localStorage.removeItem('mq.quality'));
    await page.leavePlayer();
  });

  await step('converts the file when the preferred audio is not its first track', async () => {
    await page.watch(IDS.secondAudioDefault);
    assert.equal(await page.text('.player-badge'), 'Transcode');
    assert.equal(lastPlaybackInfo().AudioStreamIndex, 2);
  });
});
