// @vitest-environment node
/** The CI example of the Setup tab fetches the CLI from the public repository, at a commit the reader fills in. */
import { describe, expect, it } from 'vitest';
import { WORKFLOW_SNIPPET } from '@/app/dashboard/projects/model';
import projects from '@/app/lib/i18n/messages/projects';

describe('the CI example of the Setup tab', () => {
  it('names the public repository, and leaves the commit to the reader', () => {
    expect(WORKFLOW_SNIPPET).toContain('repository: ceviora/ceviora\n');
    expect(WORKFLOW_SNIPPET).toContain('ref: <40-char-sha>\n');
  });

  it('explains every placeholder it has, and no other', () => {
    const inSnippet = new Set(WORKFLOW_SNIPPET.match(/<[a-z0-9-]+>/g));
    for (const locale of ['ja', 'en'] as const) {
      const note = projects[locale].setupNotePlaceholders;
      const told = [...note.matchAll(/<code>(<[^>]+>)<\/code>/g)].map(
        m => m[1]
      );
      expect(new Set(told)).toEqual(inSnippet);
    }
  });
});
