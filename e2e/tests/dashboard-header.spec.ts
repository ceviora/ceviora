import { test, expect } from '@playwright/test';

// The top bar holds the language switch and sign-out at every width (User request 2026-11-14). Narrow screens
// have no other way to sign out, so the button must stay inside the viewport (WCAG 1.4.10 reflow at 320px).
for (const width of [320, 360, 390, 768, 1280]) {
  test(`language switch and sign-out stay inside a ${width}px wide top bar`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 720 });
    await page.goto('/dashboard');

    const signOut = page.getByRole('button', { name: /ログアウト|Sign out/ });
    const language = page.getByRole('group', { name: /言語|Language/ });
    await expect(signOut).toBeVisible();
    await expect(language).toBeVisible();

    for (const box of [
      await signOut.boundingBox(),
      await language.boundingBox(),
    ]) {
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
      expect(box!.y).toBeLessThan(48); // inside the 48px top bar
    }
  });
}
