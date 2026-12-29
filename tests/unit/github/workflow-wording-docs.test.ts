// @vitest-environment node
/**
 * The wording of what the GitHub App fetches and keeps (ADR-0028 section 7): the ADR quotes the section 7 form, and
 * none of the user-facing places still says that only one lockfile is fetched.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(path, 'utf8');

const SECTION_7 = [
  '読み取りだけ（書き込みの権限なし）。取得するのは、既定の branch の名前と最新の commit の sha、root の tree、lockfile 1 つ、`.github` の下のファイルの名前の一覧と、その下の workflow と action のファイル、root の action のファイルです。',
  'ファイルの原文は保存しません。',
  '保存するのは、workflow の点検の指摘（規則・ファイルの path・job の名前・step の番号・行）、固定されていない action の名前と参照（社内の action の名前や、GitHub のアカウント名・branch 名を含むことがあります）、使っていそうな SaaS ベンダーの候補の手がかり（依存の名前・ファイル名・action の名前）、候補を見送った記録です。',
];

describe('ADR-0028 section 7 wording in the documents', () => {
  it('the ADR itself quotes the same text (so the documents cannot drift from it)', () => {
    const adr = read('docs/adr/0028-github-app-stage2-workflows.md');
    for (const part of SECTION_7) expect(adr).toContain(part);
  });

  it.each(['app/lib/i18n/messages/github.ts'])(
    '%s no longer says that only a lockfile is fetched',
    path => {
      const text = read(path);
      expect(text).not.toMatch(/root の tree と lockfile 1 つだけ/);
      expect(text).not.toMatch(
        /lockfile（pnpm-lock\.yaml または package-lock\.json）1 つだけです/
      );
      expect(text).not.toMatch(/only (the )?(root tree|one lockfile)/i);
    }
  );
});
