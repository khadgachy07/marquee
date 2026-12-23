import assert from 'node:assert/strict';
import { appTest, sleep } from './support/app-test.mjs';
import { IDS } from './support/mock-jellyfin.mjs';

// The slowest test: the player waits 45 seconds before it gives up on a stream.
appTest('losing the connection while playing', async ({ page, mock, step }) => {
  const segments = { match: /GET \/videos\/\w+\/seg/i, offline: true };

  await step('carries on after a short outage', async () => {
    await page.watch(IDS.hlsMovie);
    mock.fail(segments);
    await page.seek(400);
    await sleep(3000);
    assert.equal(await page.hasPlayerError(), false);
    mock.recover();
    await page.waitForPlaying();
    await page.waitForTime(401, 4);
  });

  await step('shows an error after a long one, and can try again', async () => {
    mock.fail(segments);
    await page.seek(200);
    await page.waitForPlayerError(65_000);
    mock.recover();
    await page.click('.player-error .btn-play');
    await page.waitForPlaying();
    await page.waitForTime(201, 6);
  });
});
