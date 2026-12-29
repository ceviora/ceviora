/**
 * The sample data of `./ceviora demo`, as a plan: what to write, with no database and no clock of its own (the time
 * and the language come in, so the same call gives the same plan). scripts/demo/seed-demo.ts writes it.
 *
 * Everything here is invented. The packages live under the scope `@demo-fixture` or start with `demo-fixture-`, the
 * vendors, the organization and the repositories carry `example` or `demo`, the links go to `example.invalid`, and the
 * advisories are named DEMO-* / MAL-DEMO-*: no real company, package or advisory is shown as compromised. The team
 * says that it is sample data, in its name.
 *
 * Every id is derived from a fixed name (`demoId`), so loading twice writes the same rows.
 */
import { createHash } from 'node:crypto';
import { scoreOf } from '../../app/lib/supply-chain/cvss';
import {
  DEMO_ADMIN_EMAIL,
  DEMO_TEAM_SLUG,
  DEMO_TEAMMATE_EMAIL,
} from './seed-demo-guard';

export type DemoLocale = 'en' | 'ja';

export const isDemoLocale = (value: unknown): value is DemoLocale =>
  value === 'en' || value === 'ja';

const HOUR = 60 * 60 * 1000;

/** A stable UUID-shaped id of a name (the same name, the same id). */
export function demoId(name: string): string {
  const h = createHash('sha1').update(`ceviora-demo:${name}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const sha = (name: string): string =>
  createHash('sha1').update(`ceviora-demo-commit:${name}`).digest('hex');

interface Text {
  en: string;
  ja: string;
}
const pick = (locale: DemoLocale, text: Text): string => text[locale];

// ---------------------------------------------------------------------------------------------------------------------
// Packages and advisories
// ---------------------------------------------------------------------------------------------------------------------

interface Pkg {
  name: string;
  version: string;
  direct: boolean;
  dev?: boolean;
  /** The direct packages it comes from (only for a package that is not direct) */
  via?: string[];
}

const direct = (name: string, version: string, dev = false): Pkg => ({
  name,
  version,
  direct: true,
  dev,
});
const indirect = (name: string, version: string, via: string[]): Pkg => ({
  name,
  version,
  direct: false,
  via,
});

const UI = '@demo-fixture/ui-kit';
const HTTP = '@demo-fixture/http-client';
const TELEMETRY = '@demo-fixture/telemetry-helper';
const ROUTER = 'demo-fixture-router';
const FORMS = 'demo-fixture-forms';
const YAML = '@demo-fixture/yaml-reader';
const MERGE = 'demo-fixture-deep-merge';
const STRINGS = 'demo-fixture-string-utils';
const COLORIZE = 'demo-fixture-colorize';
const ENV_LOADER = 'demo-fixture-env-loader';

interface AdvisorySpec {
  id: string;
  malicious: boolean;
  /** 4 Critical, 3 High, 2 Moderate, 1 Low; null for a malicious package */
  severity: 1 | 2 | 3 | 4 | null;
  vector?: string;
  name: string;
  /** malicious: the versions named; vulnerable: the first fixed version */
  versions?: string[];
  fixed?: string;
  ageHours: number;
  summary: Text;
}

const ADVISORIES: AdvisorySpec[] = [
  {
    id: 'MAL-DEMO-0001',
    malicious: true,
    severity: null,
    name: TELEMETRY,
    versions: ['2.4.1', '2.4.2'],
    ageHours: 5,
    summary: {
      en: 'Sample: malicious code in @demo-fixture/telemetry-helper (it reads environment variables and sends them to another host)',
      ja: 'サンプル: @demo-fixture/telemetry-helper に悪意のあるコード（環境変数を読み取り、別のホストへ送信する）',
    },
  },
  {
    id: 'MAL-DEMO-0002',
    malicious: true,
    severity: null,
    name: COLORIZE,
    versions: ['1.0.9'],
    ageHours: 24 * 9,
    summary: {
      en: 'Sample: malicious code in demo-fixture-colorize (a postinstall script downloads a second stage)',
      ja: 'サンプル: demo-fixture-colorize に悪意のあるコード（postinstall が追加のコードをダウンロードする）',
    },
  },
  {
    id: 'MAL-DEMO-0003',
    malicious: true,
    severity: null,
    name: ENV_LOADER,
    versions: ['0.3.7'],
    ageHours: 24 * 20,
    summary: {
      en: 'Sample: malicious code in demo-fixture-env-loader (it copies .env files)',
      ja: 'サンプル: demo-fixture-env-loader に悪意のあるコード（.env ファイルをコピーする）',
    },
  },
  {
    id: 'DEMO-VULN-0001',
    malicious: false,
    severity: 4,
    vector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H',
    name: YAML,
    fixed: '1.3.0',
    ageHours: 30,
    summary: {
      en: 'Sample: @demo-fixture/yaml-reader runs code from a crafted document (remote code execution)',
      ja: 'サンプル: @demo-fixture/yaml-reader が細工された文書のコードを実行する（リモートコード実行）',
    },
  },
  {
    id: 'DEMO-VULN-0002',
    malicious: false,
    severity: 3,
    vector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H',
    name: HTTP,
    fixed: '1.5.0',
    ageHours: 24 * 3,
    summary: {
      en: 'Sample: @demo-fixture/http-client can be made to hang by a crafted redirect (denial of service)',
      ja: 'サンプル: @demo-fixture/http-client が細工されたリダイレクトで止まる（サービス拒否）',
    },
  },
  {
    id: 'DEMO-VULN-0003',
    malicious: false,
    severity: 2,
    vector: 'CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N',
    name: MERGE,
    fixed: '1.0.0',
    ageHours: 24 * 6,
    summary: {
      en: 'Sample: demo-fixture-deep-merge lets a crafted object change the prototype (prototype pollution)',
      ja: 'サンプル: demo-fixture-deep-merge で細工されたオブジェクトがプロトタイプを書き換えられる（プロトタイプ汚染）',
    },
  },
  {
    id: 'DEMO-VULN-0004',
    malicious: false,
    severity: 1,
    vector: 'CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:N/I:N/A:L',
    name: STRINGS,
    fixed: '1.1.0',
    ageHours: 24 * 12,
    summary: {
      en: 'Sample: demo-fixture-string-utils takes a long time on a long input (regular expression)',
      ja: 'サンプル: demo-fixture-string-utils が長い入力で時間がかかる（正規表現）',
    },
  },
  {
    id: 'DEMO-VULN-0005',
    malicious: false,
    severity: 3,
    vector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:U/C:H/I:L/A:N',
    name: ROUTER,
    fixed: '5.0.0',
    ageHours: 24 * 10,
    summary: {
      en: 'Sample: demo-fixture-router redirects to another site from a crafted link (open redirect)',
      ja: 'サンプル: demo-fixture-router が細工されたリンクから別のサイトへ転送する（オープンリダイレクト）',
    },
  },
];

// ---------------------------------------------------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------------------------------------------------

interface FindingSpec {
  advisory: string;
  name: string;
  version: string;
  /** Hours before the load */
  firstSeenHours: number;
  openedHours: number;
  resolvedHours?: number;
  acknowledgedHours?: number;
  acknowledgedBy?: 'admin' | 'teammate';
  /** An earlier, closed period of the same finding (it came back) */
  earlier?: {
    openedHours: number;
    resolvedHours: number;
    acknowledgedHours?: number;
    acknowledgedBy?: 'admin' | 'teammate';
  };
}

interface ProjectSpec {
  slug: string;
  name: string;
  description: Text;
  lockfileKind: 'package-lock' | 'pnpm-lock';
  packages: Pkg[];
  findings: FindingSpec[];
  checkedHoursAgo: number;
  /** The project is read from a GitHub repository (the check of its workflows) */
  github?: boolean;
}

const PROJECTS: ProjectSpec[] = [
  {
    slug: 'shop-web',
    name: 'example-shop-web',
    description: {
      en: 'Sample storefront (invented project)',
      ja: 'サンプルのストアフロント（架空のプロジェクト）',
    },
    lockfileKind: 'package-lock',
    checkedHoursAgo: 2,
    packages: [
      direct(UI, '3.2.0'),
      direct(HTTP, '1.4.2'),
      direct(TELEMETRY, '2.4.1'),
      direct(ROUTER, '5.0.1'),
      direct(FORMS, '2.1.0'),
      direct('demo-fixture-test-runner', '4.0.0', true),
      indirect(YAML, '1.2.0', [FORMS]),
      indirect(MERGE, '0.9.1', [UI, ROUTER]),
      indirect(STRINGS, '1.0.3', [UI]),
      indirect('demo-fixture-emitter', '3.0.2', [HTTP]),
      indirect('demo-fixture-url-parts', '2.2.0', [HTTP, ROUTER]),
      indirect('demo-fixture-polyfill', '1.8.1', [UI]),
      indirect('demo-fixture-async-queue', '0.4.0', [TELEMETRY]),
      indirect('demo-fixture-ansi', '5.1.0', ['demo-fixture-test-runner']),
    ],
    findings: [
      {
        advisory: 'MAL-DEMO-0001',
        name: TELEMETRY,
        version: '2.4.1',
        firstSeenHours: 3,
        openedHours: 3,
      },
      {
        advisory: 'DEMO-VULN-0001',
        name: YAML,
        version: '1.2.0',
        firstSeenHours: 26,
        openedHours: 26,
      },
      {
        advisory: 'DEMO-VULN-0002',
        name: HTTP,
        version: '1.4.2',
        firstSeenHours: 70,
        openedHours: 70,
      },
      {
        advisory: 'DEMO-VULN-0003',
        name: MERGE,
        version: '0.9.1',
        firstSeenHours: 24 * 5,
        openedHours: 24 * 5,
      },
      {
        advisory: 'DEMO-VULN-0004',
        name: STRINGS,
        version: '1.0.3',
        firstSeenHours: 24 * 5,
        openedHours: 24 * 5,
      },
    ],
  },
  {
    slug: 'shop-api',
    name: 'example-shop-api',
    description: {
      en: 'Sample API server (invented project)',
      ja: 'サンプルの API サーバー（架空のプロジェクト）',
    },
    lockfileKind: 'pnpm-lock',
    checkedHoursAgo: 5,
    packages: [
      direct(HTTP, '1.5.1'),
      direct(ROUTER, '5.0.1'),
      direct('demo-fixture-orm', '6.1.0'),
      direct('demo-fixture-test-runner', '4.0.0', true),
      indirect(MERGE, '1.0.2', ['demo-fixture-orm']),
      indirect('demo-fixture-emitter', '3.0.2', [HTTP]),
      indirect('demo-fixture-pool', '2.0.4', ['demo-fixture-orm']),
      indirect(STRINGS, '1.1.2', [ROUTER, 'demo-fixture-orm']),
    ],
    findings: [
      // Confirmed and closed: the version left the lockfile and the team said the keys were rotated
      {
        advisory: 'MAL-DEMO-0002',
        name: COLORIZE,
        version: '1.0.9',
        firstSeenHours: 24 * 9,
        openedHours: 24 * 9,
        resolvedHours: 24 * 8,
        acknowledgedHours: 24 * 7,
        acknowledgedBy: 'teammate',
      },
      // Fixed by an update
      {
        advisory: 'DEMO-VULN-0005',
        name: ROUTER,
        version: '4.9.0',
        firstSeenHours: 24 * 10,
        openedHours: 24 * 10,
        resolvedHours: 24 * 2,
      },
    ],
  },
  {
    slug: 'mobile-bff',
    name: 'example-mobile-bff',
    description: {
      en: 'Sample backend for the mobile app (invented project)',
      ja: 'サンプルのモバイルアプリ用バックエンド（架空のプロジェクト）',
    },
    lockfileKind: 'package-lock',
    checkedHoursAgo: 1,
    packages: [
      direct(ENV_LOADER, '0.3.7'),
      direct(HTTP, '1.5.1'),
      direct('demo-fixture-session', '3.3.0'),
      indirect('demo-fixture-cookie-jar', '2.0.0', ['demo-fixture-session']),
      indirect('demo-fixture-emitter', '3.0.2', [HTTP]),
      indirect(STRINGS, '1.1.2', ['demo-fixture-session']),
    ],
    findings: [
      // It was closed once and has come back: a dependency update put the version in again
      {
        advisory: 'MAL-DEMO-0003',
        name: ENV_LOADER,
        version: '0.3.7',
        firstSeenHours: 24 * 20,
        openedHours: 4,
        earlier: {
          openedHours: 24 * 20,
          resolvedHours: 24 * 17,
          acknowledgedHours: 24 * 16,
          acknowledgedBy: 'admin',
        },
      },
    ],
  },
  {
    slug: 'docs-site',
    name: 'example-docs-site',
    description: {
      en: 'Sample documentation site (invented project)',
      ja: 'サンプルのドキュメントサイト（架空のプロジェクト）',
    },
    lockfileKind: 'pnpm-lock',
    checkedHoursAgo: 8,
    packages: [
      direct('demo-fixture-static-site', '8.2.1'),
      direct('demo-fixture-markdown', '4.0.3'),
      indirect('demo-fixture-highlight', '11.0.0', ['demo-fixture-markdown']),
      indirect(STRINGS, '1.1.2', ['demo-fixture-static-site']),
    ],
    findings: [],
  },
  {
    slug: 'deploy-pipeline',
    name: 'example-deploy-pipeline',
    description: {
      en: 'Sample deployment scripts, read from a GitHub repository (invented)',
      ja: 'サンプルのデプロイ用スクリプト。GitHub のリポジトリから読む（架空）',
    },
    lockfileKind: 'package-lock',
    checkedHoursAgo: 6,
    github: true,
    packages: [
      direct('demo-fixture-cli-kit', '2.5.0'),
      direct(HTTP, '1.5.1'),
      indirect(MERGE, '0.9.1', ['demo-fixture-cli-kit']),
      indirect('demo-fixture-emitter', '3.0.2', [HTTP]),
    ],
    findings: [
      {
        advisory: 'DEMO-VULN-0003',
        name: MERGE,
        version: '0.9.1',
        firstSeenHours: 24 * 2,
        openedHours: 24 * 2,
      },
    ],
  },
];

interface WorkflowFindingSpec {
  rule: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  path: string;
  job: string;
  step: number | null;
  line: number;
  subject?: string;
  openedHours: number;
  baseline: boolean;
}

const WORKFLOW_FINDINGS: WorkflowFindingSpec[] = [
  {
    rule: 'pwn-request',
    severity: 'critical',
    path: '.github/workflows/preview.yml',
    job: 'preview',
    step: 2,
    line: 14,
    openedHours: 6,
    baseline: false,
  },
  {
    rule: 'script-injection',
    severity: 'high',
    path: '.github/workflows/release.yml',
    job: 'publish',
    step: 3,
    line: 31,
    openedHours: 30,
    baseline: false,
  },
  {
    rule: 'unpinned-action',
    severity: 'medium',
    path: '.github/workflows/release.yml',
    job: 'publish',
    step: 1,
    line: 22,
    subject: 'example-demo-org/demo-deploy-action@v2',
    openedHours: 24 * 4,
    baseline: true,
  },
  {
    rule: 'self-hosted-runner',
    severity: 'medium',
    path: '.github/workflows/preview.yml',
    job: 'preview',
    // a job-level finding, not tied to a step
    step: null,
    line: 9,
    openedHours: 24 * 4,
    baseline: true,
  },
];

// ---------------------------------------------------------------------------------------------------------------------
// Vendors
// ---------------------------------------------------------------------------------------------------------------------

interface VendorSpec {
  slug: string;
  displayName: Text;
  aliases: string[];
  domains: string[];
  playbook: Text[];
  /** Used by the demo team */
  chosen: boolean;
}

const VENDORS: VendorSpec[] = [
  {
    slug: 'demo-cloud-hosting',
    displayName: { en: 'DemoCloud Hosting', ja: 'DemoCloud Hosting' },
    aliases: ['DemoCloud'],
    domains: ['demo-cloud.example.com'],
    chosen: true,
    playbook: [
      {
        en: 'Rotate every API key that was created in the DemoCloud console.',
        ja: 'DemoCloud のコンソールで作った API キーをすべて作り直す。',
      },
      {
        en: 'Revoke the deploy tokens that CI uses, then issue new ones.',
        ja: 'CI が使うデプロイトークンを失効させ、新しく発行する。',
      },
    ],
  },
  {
    slug: 'sample-auth-provider',
    displayName: { en: 'SampleAuth', ja: 'SampleAuth' },
    aliases: ['Sample Auth'],
    domains: ['sample-auth.example.com'],
    chosen: true,
    playbook: [
      {
        en: 'Rotate the client secret of each application and sign out all sessions.',
        ja: '各アプリのクライアントシークレットを作り直し、すべてのセッションをサインアウトさせる。',
      },
      {
        en: 'Review the sign-in log for the period named in the notice.',
        ja: 'お知らせにある期間のサインインログを確認する。',
      },
    ],
  },
  {
    slug: 'demo-ci-service',
    displayName: { en: 'DemoCI', ja: 'DemoCI' },
    aliases: ['Demo CI'],
    domains: ['demo-ci.example.com'],
    chosen: true,
    playbook: [
      {
        en: 'Replace every secret stored in the DemoCI project settings.',
        ja: 'DemoCI のプロジェクト設定に保存したシークレットをすべて入れ替える。',
      },
    ],
  },
  {
    slug: 'fixture-mail-api',
    displayName: { en: 'FixtureMail', ja: 'FixtureMail' },
    aliases: ['Fixture Mail'],
    domains: ['fixture-mail.example.com'],
    chosen: false,
    playbook: [
      {
        en: 'Create a new API key and delete the old one.',
        ja: '新しい API キーを作り、古いものを削除する。',
      },
    ],
  },
];

interface IncidentSpec {
  slug: string;
  vendor: string;
  kind: 'news' | 'vendor_official';
  confidence: 'confirmed' | 'suspected';
  title: Text;
  hoursAgo: number;
  /** open: not yet acknowledged */
  acknowledgedHoursAgo?: number;
}

const INCIDENTS: IncidentSpec[] = [
  {
    slug: 'demo-cloud-1',
    vendor: 'demo-cloud-hosting',
    kind: 'news',
    confidence: 'suspected',
    title: {
      en: 'Sample report: DemoCloud customers say that access keys were used from unknown addresses',
      ja: 'サンプルの報道: DemoCloud の顧客が、アクセスキーが知らないアドレスから使われたと報告',
    },
    hoursAgo: 7,
  },
  {
    slug: 'sample-auth-1',
    vendor: 'sample-auth-provider',
    kind: 'vendor_official',
    confidence: 'confirmed',
    title: {
      en: 'Sample notice: SampleAuth confirms that an attacker read stored client secrets',
      ja: 'サンプルの通知: SampleAuth が、攻撃者が保存されたクライアントシークレットを読み取ったと確認',
    },
    hoursAgo: 40,
  },
  {
    slug: 'demo-ci-1',
    vendor: 'demo-ci-service',
    kind: 'vendor_official',
    confidence: 'confirmed',
    title: {
      en: 'Sample notice: DemoCI reports that build logs exposed environment values for two hours',
      ja: 'サンプルの通知: DemoCI が、ビルドログに環境変数の値が 2 時間表示されたと報告',
    },
    hoursAgo: 24 * 12,
    acknowledgedHoursAgo: 24 * 11,
  },
];

// ---------------------------------------------------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------------------------------------------------

export interface DemoPlan {
  locale: DemoLocale;
  team: {
    id: string;
    slug: string;
    name: string;
    description: string;
  };
  users: {
    id: string;
    email: string;
    name: string;
    role: 'SUPER_ADMIN' | 'USER';
    /** Only the first one can sign in */
    canSignIn: boolean;
    memberRole: 'OWNER' | 'MEMBER';
  }[];
  syncRun: {
    id: string;
    startedAt: Date;
    finishedAt: Date;
    advisoryCount: number;
  };
  advisories: {
    id: string;
    modified: Date;
    published: Date;
    isMalicious: boolean;
    summary: string;
    raw: Record<string, unknown>;
    severity: number | null;
    severitySource: string | null;
    cvss: { version: string; vector: string; baseScore: number }[];
    name: string;
    versions: string[];
    fixed: string | null;
  }[];
  projects: {
    id: string;
    slug: string;
    name: string;
    set: {
      id: string;
      digest: string;
      components: {
        name: string;
        version: string;
        direct: boolean;
        dev: boolean;
        origins: string[];
        originState: number;
      }[];
    };
    snapshots: {
      id: string;
      ref: string;
      commitSha: string;
      lockfileKind: string;
      createdAt: Date;
    }[];
    headLastSeenAt: Date;
    findings: {
      id: string;
      advisoryId: string;
      name: string;
      version: string;
      isMalicious: boolean;
      severity: number | null;
      firstSeenAt: Date;
      openedAt: Date;
      resolvedAt: Date | null;
      acknowledgedAt: Date | null;
      acknowledgedBy: 'admin' | 'teammate' | null;
      earlier: {
        id: string;
        openedAt: Date;
        resolvedAt: Date;
        acknowledgedAt: Date | null;
        acknowledgedBy: 'admin' | 'teammate' | null;
      } | null;
    }[];
    github: boolean;
  }[];
  github: {
    installationId: string;
    repositoryId: string;
    accountLogin: string;
    fullName: string;
    projectKey: string;
    workflowFindings: {
      id: string;
      key: string;
      rule: string;
      severity: string;
      path: string;
      job: string;
      step: number | null;
      line: number;
      subject: string | null;
      openedAt: Date;
      baseline: boolean;
    }[];
  };
  news: {
    sourceId: string;
    sourceName: string;
    items: {
      id: string;
      externalId: string;
      title: string;
      publishedAt: Date;
      url: string;
    }[];
  };
  vendors: {
    id: string;
    slug: string;
    displayName: string;
    aliases: string[];
    domains: string[];
    revokePlaybook: { text: string }[];
    chosen: boolean;
  }[];
  incidents: {
    id: string;
    vendorSlug: string;
    sourceKind: 'news' | 'vendor_official';
    sourceKey: string;
    sourceUrl: string;
    newsId: string | null;
    title: string;
    publishedAt: Date;
    confidence: 'confirmed' | 'suspected';
    noticeId: string;
    notifiedAt: Date | null;
    acknowledgedAt: Date | null;
  }[];
}

const at = (now: Date, hoursAgo: number): Date =>
  new Date(now.getTime() - hoursAgo * HOUR);

/** The team's description doubles as the mark of the language the data was loaded in (seed-demo.ts reads it). */
export const demoTeamDescription = (locale: DemoLocale): string =>
  pick(locale, {
    en: 'Sample data made by ./ceviora demo. Every project, package, advisory and vendor here is invented.',
    ja: './ceviora demo が作成したサンプルデータです。ここにあるプロジェクト・パッケージ・アドバイザリ・ベンダーはすべて架空です。',
  });

const digestOf = (packages: Pkg[]): string =>
  createHash('sha256')
    .update(
      [...packages]
        .map(p => `${p.name}@${p.version}:${p.direct ? 1 : 0}`)
        .sort()
        .join('\n')
    )
    .digest('hex');

export function buildDemoPlan(locale: DemoLocale, now: Date): DemoPlan {
  const syncStarted = at(now, 1);
  const advisories = ADVISORIES.map(a => {
    const entry =
      a.vector !== undefined
        ? {
            version: '3.1',
            vector: a.vector,
            baseScore: scoreOf('3.1', a.vector),
          }
        : null;
    if (entry && entry.baseScore === null)
      throw new Error(`demo advisory ${a.id}: the CVSS vector does not score`);
    const modified = at(now, a.ageHours);
    const summary = pick(locale, a.summary);
    return {
      id: a.id,
      modified,
      published: modified,
      isMalicious: a.malicious,
      summary,
      raw: {
        id: a.id,
        summary,
        modified: modified.toISOString(),
        database_specific: { demo: true },
      },
      severity: a.severity,
      severitySource: a.severity === null ? null : 'cvss',
      cvss: entry ? [{ ...entry, baseScore: entry.baseScore! }] : [],
      name: a.name,
      versions: a.versions ?? [],
      fixed: a.fixed ?? null,
    };
  });
  const advisoryById = new Map(ADVISORIES.map(a => [a.id, a]));

  const projects = PROJECTS.map(spec => {
    const set = {
      id: demoId(`set:${spec.slug}`),
      digest: digestOf(spec.packages),
      components: spec.packages.map(p => ({
        name: p.name,
        version: p.version,
        direct: p.direct,
        dev: p.dev === true,
        origins: p.via ?? [],
        originState: p.via && p.via.length > 0 ? 1 : 0,
      })),
    };
    const checked = at(now, spec.checkedHoursAgo);
    return {
      id: demoId(`project:${spec.slug}`),
      slug: spec.slug,
      name: spec.name,
      set,
      snapshots: [
        {
          id: demoId(`snapshot:${spec.slug}:old`),
          ref: 'main',
          commitSha: sha(`${spec.slug}:old`),
          lockfileKind: spec.lockfileKind,
          createdAt: at(now, 24 * 6),
        },
        {
          id: demoId(`snapshot:${spec.slug}:new`),
          ref: 'main',
          commitSha: sha(`${spec.slug}:new`),
          lockfileKind: spec.lockfileKind,
          createdAt: checked,
        },
      ],
      headLastSeenAt: checked,
      findings: spec.findings.map(f => {
        const advisory = advisoryById.get(f.advisory)!;
        const id = demoId(
          `finding:${spec.slug}:${f.advisory}:${f.name}@${f.version}`
        );
        return {
          id,
          advisoryId: f.advisory,
          name: f.name,
          version: f.version,
          isMalicious: advisory.malicious,
          severity: advisory.severity,
          firstSeenAt: at(now, f.firstSeenHours),
          openedAt: at(now, f.openedHours),
          resolvedAt:
            f.resolvedHours === undefined ? null : at(now, f.resolvedHours),
          acknowledgedAt:
            f.acknowledgedHours === undefined
              ? null
              : at(now, f.acknowledgedHours),
          acknowledgedBy: f.acknowledgedBy ?? null,
          earlier: f.earlier
            ? {
                id: demoId(`period:${id}`),
                openedAt: at(now, f.earlier.openedHours),
                resolvedAt: at(now, f.earlier.resolvedHours),
                acknowledgedAt:
                  f.earlier.acknowledgedHours === undefined
                    ? null
                    : at(now, f.earlier.acknowledgedHours),
                acknowledgedBy: f.earlier.acknowledgedBy ?? null,
              }
            : null,
        };
      }),
      github: spec.github === true,
    };
  });

  const githubProject = PROJECTS.find(p => p.github)!;
  const newsSourceId = demoId('news-source');
  const news = INCIDENTS.filter(i => i.kind === 'news').map(i => ({
    id: demoId(`news:${i.slug}`),
    externalId: `demo-${i.slug}`,
    title: pick(locale, i.title),
    publishedAt: at(now, i.hoursAgo),
    url: `https://example.invalid/demo/news/${i.slug}`,
  }));

  return {
    locale,
    team: {
      id: demoId('team'),
      slug: DEMO_TEAM_SLUG,
      name: pick(locale, {
        en: 'Demo Team (sample data)',
        ja: 'デモチーム（サンプルデータ）',
      }),
      description: demoTeamDescription(locale),
    },
    users: [
      {
        id: demoId('user:admin'),
        email: DEMO_ADMIN_EMAIL,
        name: pick(locale, { en: 'Demo Admin', ja: 'デモ管理者' }),
        role: 'SUPER_ADMIN',
        canSignIn: true,
        memberRole: 'OWNER',
      },
      {
        id: demoId('user:teammate'),
        email: DEMO_TEAMMATE_EMAIL,
        name: pick(locale, {
          en: 'Sample Teammate',
          ja: 'サンプルのチームメイト',
        }),
        role: 'USER',
        canSignIn: false,
        memberRole: 'MEMBER',
      },
    ],
    syncRun: {
      id: demoId('osv-sync'),
      startedAt: syncStarted,
      finishedAt: new Date(syncStarted.getTime() + 20 * 60 * 1000),
      advisoryCount: advisories.length,
    },
    advisories,
    projects,
    github: {
      installationId: demoId('github-installation'),
      repositoryId: demoId('github-repository'),
      accountLogin: 'example-demo-org',
      fullName: 'example-demo-org/example-deploy-pipeline',
      projectKey: githubProject.slug,
      workflowFindings: WORKFLOW_FINDINGS.map(w => ({
        id: demoId(`workflow:${w.rule}:${w.path}:${w.job}:${w.step ?? '-'}`),
        key: `${w.rule}:${w.path}:${w.job}:${w.step ?? '-'}`,
        rule: w.rule,
        severity: w.severity,
        path: w.path,
        job: w.job,
        step: w.step,
        line: w.line,
        subject: w.subject ?? null,
        openedAt: at(now, w.openedHours),
        baseline: w.baseline,
      })),
    },
    news: {
      sourceId: newsSourceId,
      sourceName: 'Demo news feed (fictional)',
      items: news,
    },
    vendors: VENDORS.map(v => ({
      id: demoId(`vendor:${v.slug}`),
      slug: v.slug,
      displayName: pick(locale, v.displayName),
      aliases: v.aliases,
      domains: v.domains,
      revokePlaybook: v.playbook.map(step => ({ text: pick(locale, step) })),
      chosen: v.chosen,
    })),
    incidents: INCIDENTS.map(i => {
      const publishedAt = at(now, i.hoursAgo);
      return {
        id: demoId(`incident:${i.slug}`),
        vendorSlug: i.vendor,
        sourceKind: i.kind,
        sourceKey: `demo-${i.slug}`,
        sourceUrl: `https://example.invalid/demo/incident/${i.slug}`,
        newsId: i.kind === 'news' ? demoId(`news:${i.slug}`) : null,
        title: pick(locale, i.title),
        publishedAt,
        confidence: i.confidence,
        noticeId: demoId(`notice:${i.slug}`),
        notifiedAt: i.acknowledgedHoursAgo === undefined ? null : publishedAt,
        acknowledgedAt:
          i.acknowledgedHoursAgo === undefined
            ? null
            : at(now, i.acknowledgedHoursAgo),
      };
    }),
  };
}
