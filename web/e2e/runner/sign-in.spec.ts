import { expect, test } from '@playwright/test';

// Text entered the moment each field appears must stay there.
test('keeps an email and a code typed as soon as their fields appear', async ({ page }) => {
  await page.route(
    (url) => /^\/(v1|\.well-known|api\/auth)\//.test(url.pathname),
    async (route) => {
      const { pathname } = new URL(route.request().url());
      // Vary the timing, so typing lands at different points of each render.
      await new Promise((done) => setTimeout(done, Math.random() * 40));
      if (pathname === '/.well-known/runbook')
        return route.fulfill({ json: { auth: { methods: ['email'] } } });
      if (pathname.endsWith('/get-session')) return route.fulfill({ json: null });
      if (pathname.endsWith('/send-verification-otp'))
        return route.fulfill({ json: { success: true } });
      return route.fulfill({ status: 404, json: {} });
    },
  );
  for (let i = 0; i < 25; i++) {
    const address = `person${i}@example.test`;
    await page.goto('/home', { waitUntil: 'commit' });
    await page.getByLabel('Email address').fill(address);
    await expect(page.getByLabel('Email address')).toHaveValue(address);
    await page.getByRole('button', { name: 'Continue with email' }).click();
    await page.getByLabel('6-digit code').fill('123456');
    await expect(page.getByLabel('6-digit code')).toHaveValue('123456');
    await expect(page.getByRole('button', { name: 'Verify code' })).toBeEnabled();
  }
});
