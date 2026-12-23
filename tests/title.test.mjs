import assert from 'node:assert/strict';
import { appTest, eventually } from './support/app-test.mjs';
import { IDS, TICKS } from './support/mock-jellyfin.mjs';

appTest('title page', async ({ page, mock, step }) => {
  const open = async (itemId, name) => {
    await page.goto(`#/title/${itemId}`);
    await page.waitForText('.modal-title', name);
  };
  const close = async () => {
    await page.press('Escape');
    await page.waitForGone('.modal-overlay');
  };
  const focused = (selector) => page.eval((s) => document.activeElement.matches(s), selector);

  await step('shows the details of a movie', async () => {
    await open(IDS.directMovie, 'Direct Movie');
    const side = await page.text('.modal-side');
    for (const text of ['Test Actor', 'Test Director', 'Test Studio', 'Action, Drama']) assert.ok(side.includes(text), text);
    await page.waitForCount('.similar-card', 3);
    assert.doesNotMatch(await page.eval(() => document.querySelector('.modal').innerText), /null|undefined|NaN/);
  });

  await step('closes with Escape', async () => {
    await close();
    await page.waitForHash('#/browse');
  });

  await step('keeps the keyboard inside and gives focus back afterwards', async () => {
    await page.waitForElement('.row.ready .card');
    await page.eval(() => {
      const card = document.querySelector('.row.ready .card');
      card.setAttribute('data-test-opener', '');
      card.focus();
    });
    await page.press('Enter');
    await page.waitForElement('.modal .btn-play');
    assert.ok(await focused('.modal'));
    assert.deepEqual(await page.eval(() => ['#main', '#header'].map((s) => document.querySelector(s).inert)), [true, true]);
    await close();
    assert.ok(await focused('[data-test-opener]'));
    assert.equal(await page.eval(() => document.querySelector('#main').inert), false);
  });

  await step('opens a similar title with Enter, but not from its + button', async () => {
    await open(IDS.directMovie, 'Direct Movie');
    await page.waitForCount('.similar-card', 3);
    await page.eval(() => document.querySelector('.similar-card .circle-btn').focus());
    await page.press('Enter');
    await eventually(() => mock.userData(IDS.movie(10)).IsFavorite, 'the title to join My List');
    assert.equal(await page.hash(), `#/title/${IDS.directMovie}`);
    await page.eval(() => document.querySelector('.similar-card').focus());
    await page.press('Enter');
    await page.waitForHash(`#/title/${IDS.movie(10)}`);
    await page.waitForText('.modal-title', 'Movie 10');
  });

  await step('marking a title watched drops its resume point everywhere', async () => {
    const itemId = IDS.movie(21);
    mock.userData(itemId).PlaybackPositionTicks = 120 * TICKS;
    await page.eval((key) => localStorage.setItem(key, JSON.stringify({ sec: 120, at: Date.now() })), `mq.pos.${itemId}`);
    await open(itemId, 'Movie 21');
    await page.waitForText('.modal-actions .btn-play', 'Resume');
    await page.click('[title="Mark as watched"]');
    await page.waitForElement('[title="Mark as unwatched"]');
    await page.waitForText('.modal-actions .btn-play', 'Play');
    await page.waitForGone('[title="Play from beginning"], .modal-progress');
    assert.equal(mock.userData(itemId).Played, true);
    assert.equal(await page.eval((key) => localStorage.getItem(key), `mq.pos.${itemId}`), null);
  });

  await step('undoes the watched mark when Jellyfin refuses it', async () => {
    mock.fail({ match: /UserPlayedItems/, status: 500 });
    await open(IDS.movie(22), 'Movie 22');
    await page.click('[title="Mark as watched"]');
    await eventually(() => mock.requests(/UserPlayedItems/).some((r) => r.path.endsWith(IDS.movie(22))), 'the request');
    await page.waitForElement('[title="Mark as watched"]:not(.active)');
    mock.recover();
  });

  await step('shows HTML in titles and descriptions as plain text', async () => {
    await open(IDS.htmlInTitle, '<img src=x');
    assert.equal(await page.text('.overview'), '<script>window.__xss=1</script>');
    assert.equal(await page.eval(() => window.__xss), undefined);
  });

  await step('works without artwork', () => open(IDS.noArtwork, 'No Artwork'));

  await step('lists the titles in a collection', async () => {
    await open(IDS.collection, 'Test Collection');
    await page.waitForText('.modal-sections', 'In This Collection');
    const names = await page.eval(() => [...document.querySelectorAll('.more-like:first-child .similar-name')].map((el) => el.textContent));
    assert.deepEqual(names, ['Direct Movie', 'Test Series']);
  });

  await step('lists the episodes of each season', async () => {
    await open(IDS.series, 'Test Series');
    await page.waitForText('.play-sub', 'Start S1:E1');
    await page.waitForCount('.episode', 3);
    await page.select('.season-select', IDS.season(2));
    await page.waitForText('.ep-name', 'Episode 2-1');
  });

  await step('offers the next episode after one was watched', async () => {
    mock.userData(IDS.episode(1, 1)).Played = true;
    await page.goto('#/browse');
    await page.waitForGone('.modal-overlay');
    await open(IDS.series, 'Test Series');
    await page.waitForText('.play-sub', 'Start S1:E2');
  });

  await step('marks every episode when a series is marked watched', async () => {
    await page.click('[title="Mark as watched"]');
    await page.waitForCount('.episode.watched', 3);
    assert.ok(mock.userData(IDS.episode(2, 3)).Played);
  });

  await step('explains when a title cannot be loaded, and can be closed', async () => {
    await page.goto(`#/title/${IDS.missing}`);
    await page.waitForText('.modal-error', 'Couldn’t load this title');
    await page.click('.modal-close');
    await page.waitForGone('.modal-error');
  });
});
