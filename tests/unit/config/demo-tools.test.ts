// @vitest-environment node
/**
 * The account tool runs as production (so that the app's production rules apply to it), the demo's loader does not, the demo's
 * images carry the label `--reset` finds them by, and the sample CI example that belongs to a job has no step.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { getMessages } from '@/app/lib/i18n/messages';
import { buildDemoPlan } from '../../../scripts/demo/demo-data';

const root = join(__dirname, '..', '..', '..');
type Compose = {
  services: Record<
    string,
    {
      environment?: Record<string, string>;
      build?: { labels?: Record<string, string>; target?: string };
    }
  >;
};
const prod = parse(
  readFileSync(join(root, 'docker-compose.yml'), 'utf8')
) as Compose;
const demo = parse(
  readFileSync(join(root, 'docker-compose.demo.yml'), 'utf8')
) as Compose;

describe('compose files and the tools image', () => {
  it('gives the production account tool NODE_ENV=production, and the demo loader none (its guard needs a non-production environment)', () => {
    expect(prod.services['tools']!.environment!['NODE_ENV']).toBe('production');
    expect(demo.services['seed']!.environment!['NODE_ENV']).toBeUndefined();
  });

  it('labels every image of the demo with the demo label, so that --reset finds one whose tag was taken off', () => {
    for (const name of ['app', 'migrate', 'seed'])
      expect(demo.services[name]!.build!.labels, name).toEqual({
        'io.github.ceviora.demo': '1',
      });
    expect(readFileSync(join(root, 'ceviora'), 'utf8')).toContain(
      'label=$DEMO_LABEL'
    );
  });

  it('labels every container, the volume and the network of the demo, so that nothing is found by its name alone', () => {
    const doc = parse(
      readFileSync(join(root, 'docker-compose.demo.yml'), 'utf8')
    ) as {
      services: Record<string, { labels?: Record<string, string> }>;
      volumes: Record<string, { labels?: Record<string, string> }>;
      networks: Record<string, { labels?: Record<string, string> }>;
    };
    const mark = { 'io.github.ceviora.demo': '1' };
    for (const [name, svc] of Object.entries(doc.services))
      expect(svc.labels, name).toEqual(mark);
    expect(doc.volumes['postgres_data']!.labels).toEqual(mark);
    expect(doc.networks['default']!.labels).toEqual(mark);
  });

  it('says in the compose file that the tools image is built first and removed after setup', () => {
    const text = readFileSync(join(root, 'docker-compose.yml'), 'utf8');
    expect(text).toContain('--profile tools build --pull --no-cache tools');
  });
});

describe('the sample data', () => {
  it('gives the self-hosted runner example no step, and a dash for it in its key', () => {
    const plan = buildDemoPlan('en', new Date('2026-12-27T12:00:00Z'));
    const runner = plan.github.workflowFindings.find(
      w => w.rule === 'self-hosted-runner'
    )!;
    expect(runner.step).toBeNull();
    expect(runner.key.endsWith(':-')).toBe(true);
    expect(
      plan.github.workflowFindings
        .filter(w => w.rule !== 'self-hosted-runner')
        .every(w => typeof w.step === 'number')
    ).toBe(true);
  });

  it('says in the demo notice that the advisories are invented and not those of the databases named below', () => {
    const ja = getMessages('ja').inbox.off.demo.body;
    expect(ja).toContain('アドバイザリ');
    expect(ja).toContain('OSV などの実在のデータベース');
    const en = getMessages('en').inbox.off.demo.body;
    expect(en).toContain('advisory');
    expect(en).toContain('OSV or any other real database');
  });
});
