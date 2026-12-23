import assert from 'node:assert/strict';
import { appTest } from './support/app-test.mjs';
import { IDS } from './support/mock-jellyfin.mjs';

appTest('episodes', async ({ page, step }) => {
  // The address changes before the old video is replaced, so check both.
  const isWatching = (s, e) => page.waitFor((id) => (
    location.hash.startsWith(`#/watch/${id}`) && document.querySelector('video').src.includes(id)
  ), { args: [IDS.episode(s, e)], timeout: 15_000, message: `episode ${s}-${e}` });
  const jumpTo = async (seconds) => {
    await page.seek(seconds);
    await page.waitForTime(seconds, 3);
  };

  await step('plays the first episode of a series', async () => {
    await page.watch(IDS.series);
    await isWatching(1, 1);
    assert.equal(await page.text('.player-title'), 'Test Series S1:E1 Episode 1-1');
  });

  await step('skips the intro', async () => {
    await jumpTo(25);
    await page.waitForText('.skip-btn.show', 'Skip Intro');
    await page.press('s');
    await page.waitForTime(60);
    await page.waitForGone('.skip-btn.show');
  });

  await step('offers the next episode when the credits start', async () => {
    await jumpTo(571);
    await page.waitForText('.next-card.show', 'Episode 1-2');
  });

  await step('lets the credits run, then counts down to the next episode', async () => {
    await page.click('.next-card .btn-ghost');
    await page.waitForGone('.next-card.show');
    await jumpTo(598);
    await page.waitForElement('.next-card.show');
    await isWatching(1, 2);
    await page.waitForPlaying();
  });

  await step('plays another episode from the list', async () => {
    await page.moveMouse(500, 250);
    await page.click('.p-btn[title="Episodes"]');
    await page.waitForCount('.player-panel.open .panel-ep', 3);
    await page.click('.panel-ep:nth-child(3)');
    await isWatching(1, 3);
    await page.waitForPlaying();
  });

  await step('goes on to the next season', async () => {
    await jumpTo(571);
    await page.waitForText('.next-card.show', 'Episode 2-1');
    await page.press('n');
    await isWatching(2, 1);
    await page.waitForPlaying();
  });

  await step('closes the player after the last episode', async () => {
    await page.leavePlayer();
    await page.watch(IDS.episode(2, 3));
    await page.seek(599);
    await page.waitForGone('.player');
  });
});
