import assert from 'node:assert/strict';
import { appTest } from './support/app-test.mjs';
import { TEST_PASSWORD } from './support/mock-jellyfin.mjs';

appTest('sign in', { signedIn: false }, async ({ page, mock, step }) => {
  const [openProfile, lockedProfile] = ['.profile-tile:nth-child(1)', '.profile-tile:nth-child(2)'];

  await step('lists the profiles on the server', async () => {
    await page.waitForCount('.profile-tile', 3); // two profiles and "Sign in"
    assert.match(await page.text('.server-line'), /Connected to Test Server/);
  });

  await step('gives each profile its own colour', async () => {
    const hues = await page.eval(() => [...document.querySelectorAll('.profile-tile:not(.add) .profile-avatar')]
      .map((el) => getComputedStyle(el).getPropertyValue('--hue').trim()));
    assert.ok(hues[0] && hues[1] && hues[0] !== hues[1], `hues: ${hues}`);
  });

  await step('rejects a wrong password', async () => {
    await page.click(lockedProfile);
    await page.fill('input[type=password]', 'wrong');
    await page.press('Enter');
    await page.waitForText('.form-error', 'Incorrect username or password');
  });

  await step('signs in with the right password', async () => {
    await page.fill('input[type=password]', TEST_PASSWORD);
    await page.press('Enter');
    await page.waitForHash('#/browse');
    await page.waitForElement('.hero');
  });

  await step('stays signed in after a reload', async () => {
    await page.reload();
    await page.waitForElement('.hero');
  });

  await step('signs out', async () => {
    await page.hover('.profile');
    await page.click('.profile-menu > button:last-child');
    await page.waitForHash('#/profiles');
    assert.equal(mock.requests(/POST \/Sessions\/Logout/).length, 1);
  });

  await step('signs in with one click when there is no password', async () => {
    await page.click(openProfile);
    await page.waitForHash('#/browse');
    await page.waitForElement('.hero');
  });

  await step('goes back to the profiles when the session has expired', async () => {
    mock.expireSession();
    await page.goto('#/mylist');
    await page.waitForHash('#/profiles');
    await page.waitForCount('.profile-tile', 3);
  });

  await step('explains when a new server address does not answer', async () => {
    await page.click('.server-line a');
    await page.fill('input[type=url]', 'http://127.0.0.1:1');
    await page.press('Enter');
    await page.waitForText('.form-error', 'No Jellyfin server answered');
  });

  await step('recovers when the server comes back', async () => {
    mock.fail({ match: /System\/Info/, offline: true });
    await page.reload();
    await page.waitForText('.form-error', 'Couldn’t reach your Jellyfin server');
    mock.recover();
    await page.click('.login-form button[type=submit]');
    await page.waitForCount('.profile-tile', 3);
  });
});
