import assert from 'node:assert/strict';
import { appTest } from './support/app-test.mjs';
import { IDS, TICKS } from './support/mock-jellyfin.mjs';

appTest('resuming', async ({ page, mock, step }) => {
  const MINUTE = 60_000;
  /** The position this browser saved itself, `age` milliseconds ago. */
  const savedHere = (itemId, sec, age) => page.eval((key, s, a) => {
    localStorage.setItem(key, JSON.stringify({ sec: s, at: Date.now() - a }));
  }, `mq.pos.${itemId}`, sec, age);
  const startsAt = async (itemId, seconds, query) => {
    await page.watch(itemId, query);
    const { time } = await page.video();
    await page.leavePlayer();
    assert.ok(Math.abs(time - seconds) < 8, `started at ${time}, expected ${seconds}`);
  };

  await step('starts where Jellyfin says', async () => {
    mock.userData(IDS.movie(40)).PlaybackPositionTicks = 200 * TICKS;
    await startsAt(IDS.movie(40), 200);
  });

  await step('starts over with "Play from beginning"', async () => {
    mock.userData(IDS.movie(41)).PlaybackPositionTicks = 200 * TICKS;
    await page.goto(`#/title/${IDS.movie(41)}`);
    await page.click('[title="Play from beginning"]');
    await page.waitForPlaying();
    assert.ok((await page.video()).time < 8);
    await page.leavePlayer();
  });

  await step('starts over when only the credits were left', async () => {
    mock.userData(IDS.movie(42)).PlaybackPositionTicks = 590 * TICKS;
    await startsAt(IDS.movie(42), 0);
  });

  await step('prefers the position in this browser when it is newer', async () => {
    Object.assign(mock.userData(IDS.movie(43)), {
      PlaybackPositionTicks: 200 * TICKS, LastPlayedDate: new Date(Date.now() - 10 * MINUTE).toISOString(),
    });
    await savedHere(IDS.movie(43), 300, MINUTE);
    await startsAt(IDS.movie(43), 300);
  });

  await step('prefers Jellyfin when the title was watched further on another device', async () => {
    Object.assign(mock.userData(IDS.movie(44)), { PlaybackPositionTicks: 400 * TICKS, LastPlayedDate: new Date().toISOString() });
    await savedHere(IDS.movie(44), 100, 10 * MINUTE);
    await startsAt(IDS.movie(44), 400);
  });

  await step('starts over when the resume point was removed on another device', async () => {
    await savedHere(IDS.movie(45), 300, 10 * MINUTE);
    await startsAt(IDS.movie(45), 0);
  });

  await step('starts over when the title was finished', async () => {
    mock.userData(IDS.movie(46)).Played = true;
    await savedHere(IDS.movie(46), 300, 1000);
    await startsAt(IDS.movie(46), 0);
  });

  await step('carries on at the same place after a reload', async () => {
    await page.watch(IDS.movie(47));
    await page.seek(250);
    await page.waitForTime(250, 5);
    await page.waitForPlaying();
    await page.reload();
    await page.waitForPlaying();
    await page.waitForTime(252, 8);
  });
});
