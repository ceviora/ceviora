import type { Locator } from '@playwright/test';

/**
 * Waits until React has taken over a server-rendered element. Before that, a submit button sends its form the browser's
 * own way (a navigation to the page's own address), and the form's handler never runs. A quiet network does not tell: the
 * scripts can be loaded and not have run yet. React sets a property named `__reactProps$<random>` on each element it
 * takes over, and nothing on the page shows it otherwise.
 */
export async function waitUntilInteractive(element: Locator): Promise<void> {
  await element.evaluate(
    node =>
      new Promise<void>(resolve => {
        const check = () => {
          if (Object.keys(node).some(key => key.startsWith('__reactProps$')))
            resolve();
          else setTimeout(check, 50);
        };
        check();
      })
  );
}
