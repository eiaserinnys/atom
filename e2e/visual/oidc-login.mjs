// Run against a local dashboard preview: node e2e/visual/oidc-login.mjs <url> <output>
import { chromium, expect } from '@playwright/test';
import path from 'node:path';

const [url, output] = process.argv.slice(2);
if (!url || !output) throw new Error('Provide a local dashboard preview URL and output directory.');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: 'en-US' });
  page.setDefaultTimeout(5000);
  page.on("pageerror", error => console.error(error.message));
  await page.route("**/tree", route => route.fulfill({ json: [] }));
  let authenticated = false;
  await page.route('**/api/**', route => {
    const endpoint = new URL(route.request().url()).pathname;
    const responses = {
      '/api/auth/status': authenticated
        ? { authenticated: true, id: 'owner', email: 'owner@example.com', name: 'Owner', role: 'admin' }
        : { authenticated: false },
      '/api/auth/providers': { google: false, slack: false, password: true, oidc: 'Example Identity' },
      '/api/config/oidc-links': [{ issuer: 'https://identity.example.com', subject: 'user-123', email: 'editor@example.com' }],
      '/api/config/users': [{ id: 'editor', email: 'editor@example.com', role: 'editor', is_active: true }],
    };
    return route.fulfill({ json: responses[endpoint] ?? [] });
  });
  await page.goto(url);
  const link = page.getByRole('link', { name: 'Sign in with Example Identity' });
  await expect(link).toHaveAttribute('href', '/api/auth/oidc');
  await page.screenshot({ path: path.join(output, 'oidc-login.png') });
  await page.goto(new URL("?auth_error=missing_email", url).href);
  await expect(page.getByRole("alert")).toContainText("did not share an email address");

  authenticated = true;
  await page.reload();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Users', exact: true }).press("Enter");
  await expect(page.getByText('editor@example.com · Pending sign-in link')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Confirm', exact: true })).toBeVisible();
  await page.screenshot({ path: path.join(output, 'oidc-pending-link.png') });
} finally {
  await browser.close();
}
