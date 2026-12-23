import assert from 'node:assert/strict';
import { appTest } from './support/app-test.mjs';

appTest('search', async ({ page, mock, step }) => {
  const search = (text) => page.fill('.search-input', text);
  const waitForResults = (text) => page.waitForText('.search-label', `Results for “${text}”`);

  await step('finds a title while typing, in any case', async () => {
    await page.click('.search-toggle');
    await search('direct movie');
    await waitForResults('direct movie');
    await page.waitForHash('#/search?q=direct%20movie');
    await page.waitForCount('.search-results .card', 1);
    assert.match(await page.text('.search-results .card'), /Direct Movie/);
  });

  await step('finds titles by actor, in any case', async () => {
    await search('test actor');
    await waitForResults('test actor');
    await page.waitForElement('.search-results .card');
  });

  await step('finds titles by genre, from part of its name', async () => {
    for (const text of ['Drama', 'dram']) {
      mock.clearRequests();
      await search(text);
      await waitForResults(text);
      await page.waitForElement('.search-results .card');
      assert.ok(mock.requests(/GET \/Items$/).some((r) => r.q.genres === 'Drama'), `no genre lookup for "${text}"`);
    }
  });

  await step('says when nothing matches', async () => {
    await search('zzzz');
    await page.waitForText('.empty', 'No results for “zzzz”');
  });

  await step('shows an error, not "no results", when the search fails', async () => {
    mock.fail({ match: /GET \/Items$/, status: 500 });
    await search('movie');
    await page.waitForText('.empty', 'Couldn’t search');
    mock.recover();
    await search('movie 1');
    await waitForResults('movie 1');
  });

  await step('keeps the search in the address after a reload', async () => {
    await page.reload();
    await waitForResults('movie 1');
    assert.equal(await page.eval(() => document.querySelector('.search-input').value), 'movie 1');
  });

  await step('goes back Home when the search is cleared', async () => {
    await page.click('.search-clear');
    await page.waitForHash('#/browse');
  });
});
