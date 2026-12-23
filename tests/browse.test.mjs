import assert from 'node:assert/strict';
import { appTest, eventually, sleep } from './support/app-test.mjs';
import { IDS, TICKS } from './support/mock-jellyfin.mjs';

appTest('browsing', async ({ page, mock, step }) => {
  const resumed = IDS.movie(20);

  /** Waits for a Home row and tags its first card, so the test can point at it. */
  const firstCardIn = async (title) => {
    await page.waitFor((t) => {
      const row = [...document.querySelectorAll('.row.ready')].find((r) => r.querySelector('.row-title').textContent.startsWith(t));
      document.querySelector('[data-test-card]')?.removeAttribute('data-test-card');
      row?.querySelector('.card').setAttribute('data-test-card', '');
      return !!row;
    }, { args: [title], message: `the "${title}" row` });
    return '[data-test-card]';
  };

  await step('shows a billboard, Continue Watching and new titles', async () => {
    mock.userData(resumed).PlaybackPositionTicks = 120 * TICKS;
    await page.load('#/browse');
    await page.waitForElement('.hero .btn-play');
    await firstCardIn('New in Movies');
    const card = await firstCardIn('Continue Watching for open');
    assert.equal(await page.count(`${card} .progress`), 1);
  });

  await step('removes a title from Continue Watching without marking it watched', async () => {
    await page.hover(await firstCardIn('Continue Watching'));
    await page.waitForElement('.preview.open');
    await page.click('.preview [title="Remove from Continue Watching"]');
    await page.waitFor(() => ![...document.querySelectorAll('.row-title')].some((el) => el.textContent.startsWith('Continue Watching')));
    assert.equal(mock.userData(resumed).PlaybackPositionTicks, 0);
    assert.equal(mock.userData(resumed).Played, false);
  });

  await step('adds a title to My List from the hover preview', async () => {
    await page.hover(await firstCardIn('New in Movies'));
    await page.waitForElement('.preview.open');
    const name = await page.text('.preview-name');
    await page.click('.preview [title="Add to My List"]');
    await page.waitForText('body', 'Added to My List');
    await page.goto('#/mylist');
    await page.waitForText('.grid .card', name);
  });

  await step('says so when My List is empty', async () => {
    for (let n = 1; n <= 70; n++) mock.userData(IDS.movie(n)).IsFavorite = false;
    await page.reload();
    await page.waitForText('.empty', 'Your list is empty');
  });

  await step('filters movies by genre, including names with symbols', async () => {
    await page.goto('#/movies');
    await page.waitForCount('.genre-select option', 4);
    mock.clearRequests();
    await page.select('.genre-select', 'Sci-Fi & Fantasy');
    await page.waitForText('.empty', 'Nothing found');
    assert.ok(mock.requests(/GET \/Items$/).some((r) => r.q.genres === 'Sci-Fi & Fantasy'));
  });

  await step('loads more of a long list while scrolling', async () => {
    await page.goto('#/movies?genre=Action');
    await page.waitFor(() => document.querySelectorAll('.grid .card').length >= 60);
    await sleep(300); // the list only notices scrolling once it has been drawn
    await page.eval(() => scrollTo(0, document.body.scrollHeight));
    await page.waitForCount('.grid .card', 70);
  });

  await step('lists the titles of a person', async () => {
    mock.clearRequests();
    await page.goto(`#/person/${IDS.actor}`);
    await page.waitForText('.sub-header h1', 'Test Actor');
    await page.waitForElement('.grid .card');
    assert.ok(mock.requests(/GET \/Items$/).some((r) => r.q.personIds === IDS.actor));
  });

  await step('shows an error, not an empty library, when Jellyfin fails', async () => {
    mock.fail({ match: /GET \/(UserViews|Items)$/, status: 500 });
    await page.load('#/browse');
    await page.waitForText('.empty', 'Something went wrong');
    await page.goto('#/mylist');
    await page.waitForText('.empty', 'Couldn’t load this list');
    mock.recover();
    await page.goto('#/browse');
    await page.waitForElement('.hero');
  });

  await step('picks up what was just watched when the player closes', async () => {
    await page.watch(resumed);
    await page.seek(200);
    await page.waitForTime(200, 5);
    await page.leavePlayer();
    await eventually(() => mock.userData(resumed).PlaybackPositionTicks > 0, 'Jellyfin to save the position');
    await page.reload();
    await firstCardIn('Continue Watching');
  });
});
