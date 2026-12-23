import assert from 'node:assert/strict';
import { appTest, sleep } from './support/app-test.mjs';
import { IDS } from './support/mock-jellyfin.mjs';

appTest('phone', { phone: true }, async ({ page, step }) => {
  const fitsScreen = async (where) => {
    const { content, screen } = await page.eval(() => ({ content: document.documentElement.scrollWidth, screen: innerWidth }));
    assert.ok(content <= screen, `${where} is ${content}px wide on a ${screen}px screen`);
  };

  await step('fits the screen and navigates from the menu', async () => {
    await page.waitForElement('.row.ready .card');
    await fitsScreen('Home');
    await page.tap('.nav-mobile-btn');
    await page.tap('.nav-mobile-menu [data-path="/movies"]');
    await page.waitForHash('#/movies');
    await page.waitForText('.nav-mobile-btn', 'Movies');
  });

  await step('gives the search box enough room', async () => {
    await page.tap('.search-toggle');
    await page.fill('.search-input', 'direct');
    await page.waitForText('.search-label', 'Results for');
    const box = await page.eval(() => document.querySelector('.search-input').getBoundingClientRect().toJSON());
    assert.ok(box.left >= 0 && box.right <= 375 && box.width >= 120, `search box from ${box.left} to ${box.right}`);
    await fitsScreen('Search');
  });

  await step('opens a title by tapping its card', async () => {
    await page.tap('.search-results .card');
    await page.waitForText('.modal-title', 'Direct Movie');
    await fitsScreen('The title page');
  });

  await step('double tap seeks 10 seconds', async () => {
    await page.tap('.modal-actions .btn-play');
    await page.waitForPlaying();
    await page.resize(812, 375); // turned sideways
    await page.waitForElement('.player.idle');
    await page.tapAt(700, 150); // the first tap only shows the controls
    await page.waitForGone('.player.idle');
    const { time } = await page.video();
    await page.tapAt(700, 150);
    await page.tapAt(700, 150);
    await page.waitForTime(time + 10.5, 2);
  });

  await step('a single tap hides the controls', async () => {
    await page.waitForElement('.player.idle');
    await page.tapAt(400, 150);
    await page.waitForGone('.player.idle');
    await sleep(400); // longer than a double tap
    await page.tapAt(400, 150);
    await page.waitForElement('.player.idle', 1500); // well before they hide by themselves
    assert.equal((await page.video()).paused, false);
  });
});

appTest('phone that blocks autoplay', { phone: true, blockAutoplay: true }, async ({ page, step }) => {
  await step('shows a play button and starts on tap', async () => {
    await page.load(`#/watch/${IDS.directMovie}`);
    await page.waitFor(() => document.querySelector('video').readyState >= 3 && !document.querySelector('.player-spinner.show'));
    assert.equal((await page.video()).paused, true);
    await page.tap('.big-play');
    await page.waitForPlaying();
  });
});
