import assert from 'node:assert/strict';
import { appTest, eventually } from './support/app-test.mjs';
import { IDS, TICKS } from './support/mock-jellyfin.mjs';

appTest('playback problems', async ({ page, mock, step }) => {
  await step('plays and seeks in a file Jellyfin has to convert', async () => {
    await page.watch(IDS.hlsMovie);
    assert.equal(await page.text('.player-badge'), 'Transcode');
    await page.seek(300);
    await page.waitForTime(301, 4);
    await page.waitForPlaying();
    await page.leavePlayer();
  });

  await step('converts a file the browser cannot play', async () => {
    await page.watch(IDS.brokenFile);
    assert.equal(await page.text('.player-badge'), 'Transcode');
    assert.equal(await page.hasPlayerError(), false);
    await page.leavePlayer();
  });

  await step('explains when there is nothing to play', async () => {
    await page.goto(`#/watch/${IDS.noStream}`);
    await page.waitForPlayerError();
    await page.waitForText('.player-error', 'This title couldn’t be played');
    await page.click('.player-error .btn-info'); // Go back
    await page.waitForGone('.player');
  });

  await step('explains when playing is not allowed', async () => {
    await page.goto(`#/watch/${IDS.forbidden}`);
    await page.waitForPlayerError();
    await page.waitForText('.player-error', 'You don’t have permission');
    await page.leavePlayer();
  });

  await step('can retry a failed quality change at the same place', async () => {
    await page.watch(IDS.movie(50));
    await page.seek(200);
    await page.waitForTime(200, 5);
    mock.fail({ match: /PlaybackInfo/, status: 500 });
    await page.pickOption('Quality & speed', '360p');
    await page.waitForPlayerError();
    mock.recover();
    await page.click('.player-error .btn-play'); // Try again
    await page.waitForPlaying();
    await page.waitForTime(202, 8);
    assert.equal(await page.hasPlayerError(), false);
    assert.equal(mock.requests(/PlaybackInfo/).at(-1).body.MaxStreamingBitrate, 1_500_000);
    await page.eval(() => localStorage.removeItem('mq.quality'));
    await page.leavePlayer();
  });

  await step('gives up on a failed conversion and keeps the resume point', async () => {
    mock.userData(IDS.unplayable).PlaybackPositionTicks = 200 * TICKS;
    await page.goto(`#/watch/${IDS.unplayable}`);
    await page.waitForPlayerError(40_000);
    mock.clearRequests();
    await page.leavePlayer();
    await eventually(() => mock.requests(/Playing\/Stopped/).length, 'the stop report');
    assert.equal(mock.userData(IDS.unplayable).PlaybackPositionTicks, 200 * TICKS);
  });
});
