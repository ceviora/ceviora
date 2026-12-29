/**
 * The built-in vendor catalog (ADR-0024 pillar 2): widely used services and how to revoke the credentials given to them.
 * A SUPER_ADMIN adds it from the catalog screen (POST /api/admin/vendors/builtin); an entry that exists is never changed.
 *
 * - The steps are written for Ceviora from each vendor's own documentation (read 2026-12-23). `url` is the page to act on or to
 *   read; a few steps have none.
 *   They name the service only to say whose credentials to revoke: no affiliation, no copied text.
 * - There is no feed here: nothing is fetched from a vendor by adding it (its terms are checked before a source is set).
 * - `aliases` recognise the vendor in a news title. A name that is an ordinary word (Render, Neon, Linear, ...) is listed
 *   only in a form that is not, so a headline with the bare word is missed rather than matched wrongly.
 *   npm and PyPI too: their bare names head every story about a malicious package, which pillar 1 covers. Slack and
 *   Snowflake stay as they are: a headline about them has no other name, and their breaches did make the news.
 * - `ja` is the Japanese of `text`. The database keeps the English; the screen shows `ja` while the text is unchanged.
 */
export interface BuiltinVendor {
  slug: string;
  displayName: string;
  aliases: readonly string[];
  domains: readonly string[];
  steps: readonly { text: string; ja: string; url?: string }[];
}

export const BUILTIN_VENDORS: readonly BuiltinVendor[] = [
  {
    slug: 'github',
    displayName: 'GitHub',
    aliases: ['GitHub'],
    domains: ['github.com', 'docs.github.com'],
    steps: [
      {
        text: 'Revoke and recreate personal access tokens (classic and fine-grained).',
        ja: '個人用アクセストークン（classic と fine-grained）を失効させ、作り直す。',
        url: 'https://github.com/settings/tokens',
      },
      {
        text: 'Rotate GitHub Actions secrets (organization, repository and environment).',
        ja: 'GitHub Actions の secrets（organization・repository・environment）をローテーションする。',
      },
      {
        text: 'Regenerate client secrets and private keys of OAuth Apps and GitHub Apps.',
        ja: 'OAuth App と GitHub App の client secret と秘密鍵を作り直す。',
      },
    ],
  },
  {
    slug: 'npm',
    displayName: 'npm',
    aliases: ['npmjs', 'npm registry'],
    domains: ['npmjs.com', 'docs.npmjs.com'],
    steps: [
      {
        text: 'Revoke npm access tokens and create new ones (including granular tokens used by CI).',
        ja: 'npm のアクセストークン（CI が使う granular token を含む）を失効させ、作り直す。',
        url: 'https://docs.npmjs.com/revoking-access-tokens',
      },
      {
        text: 'Replace NPM_TOKEN in CI and check the published versions for anything unexpected.',
        ja: 'CI の NPM_TOKEN を差し替え、公開済みの版に覚えのないものが無いか確かめる。',
      },
    ],
  },
  {
    slug: 'vercel',
    displayName: 'Vercel',
    aliases: ['Vercel'],
    domains: ['vercel.com'],
    steps: [
      {
        text: 'Revoke Vercel access tokens and create new ones.',
        ja: 'Vercel のアクセストークンを失効させ、作り直す。',
        url: 'https://vercel.com/account/tokens',
      },
      {
        text: 'Rotate the secrets kept in project Environment Variables, then redeploy.',
        ja: 'プロジェクトの Environment Variables に置いた秘密をローテーションし、デプロイし直す。',
        url: 'https://vercel.com/docs/environment-variables/rotating-secrets',
      },
    ],
  },
  {
    slug: 'slack',
    displayName: 'Slack',
    aliases: ['Slack'],
    domains: ['slack.com', 'api.slack.com'],
    steps: [
      {
        text: 'Regenerate Slack app bot tokens and the signing secret.',
        ja: 'Slack アプリの bot token と signing secret を作り直す。',
        url: 'https://api.slack.com/apps',
      },
      {
        text: 'Recreate Incoming Webhook URLs and disable the old ones.',
        ja: 'Incoming Webhook の URL を作り直し、古いものを無効にする。',
      },
    ],
  },
  {
    slug: 'cloudflare',
    displayName: 'Cloudflare',
    aliases: ['Cloudflare'],
    domains: [
      'cloudflare.com',
      'dash.cloudflare.com',
      'developers.cloudflare.com',
    ],
    steps: [
      {
        text: 'Roll API tokens, and change the Global API Key if it is used.',
        ja: 'API トークンをロールする。Global API Key を使っている場合は、それも変える。',
        url: 'https://developers.cloudflare.com/fundamentals/api/how-to/roll-token/',
      },
    ],
  },
  {
    slug: 'circleci',
    displayName: 'CircleCI',
    aliases: ['CircleCI'],
    domains: ['circleci.com', 'app.circleci.com'],
    steps: [
      {
        text: 'Rotate every secret kept in project and context environment variables.',
        ja: 'プロジェクトと context の環境変数に置いた秘密を、すべてローテーションする。',
      },
      {
        text: 'Recreate personal and project API tokens.',
        ja: '個人とプロジェクトの API トークンを作り直す。',
        url: 'https://app.circleci.com/settings/user/tokens',
      },
    ],
  },
  {
    slug: 'aws',
    displayName: 'Amazon Web Services',
    aliases: ['Amazon Web Services', 'AWS'],
    domains: ['aws.amazon.com', 'docs.aws.amazon.com'],
    steps: [
      {
        text: 'Deactivate the exposed IAM user access keys, then create replacements and delete the old keys.',
        ja: '漏れた IAM ユーザーのアクセスキーを無効にし、代わりを作ってから古いキーを削除する。',
        url: 'https://docs.aws.amazon.com/IAM/latest/UserGuide/id-credentials-access-keys-update.html',
      },
      {
        text: 'Revoke active sessions on affected IAM roles; temporary credentials already issued otherwise keep working until they expire.',
        ja: '影響を受けた IAM ロールの有効なセッションを失効させる。発行済みの一時的な認証情報は、そのままでは期限まで使える。',
        url: 'https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_use_revoke-sessions.html',
      },
      {
        text: 'Restrict the permissions of the user or role behind leaked temporary credentials, so they cannot be used or reissued.',
        ja: '漏れた一時的な認証情報の元になったユーザーやロールの権限を絞り、使用と再発行を止める。',
        url: 'https://docs.aws.amazon.com/IAM/latest/UserGuide/id_credentials_temp_control-access_disable-perms.html',
      },
    ],
  },
  {
    slug: 'google-cloud',
    displayName: 'Google Cloud / Firebase',
    aliases: ['Google Cloud', 'Google Cloud Platform', 'GCP', 'Firebase'],
    domains: [
      'cloud.google.com',
      'docs.cloud.google.com',
      'firebase.google.com',
    ],
    steps: [
      {
        text: 'Disable, then delete, exposed service account keys; short-lived tokens already issued from a key survive this unless you also disable the service account.',
        ja: '漏れたサービスアカウントキーを無効にしてから削除する。発行済みの短命のトークンは、サービスアカウントも無効にしない限り残る。',
        url: 'https://docs.cloud.google.com/iam/docs/keys-disable-enable',
      },
      {
        text: 'Rotate exposed API keys and delete the previous key; the old key works until you delete it.',
        ja: '漏れた API キーをローテーションし、前のキーを削除する。古いキーは削除するまで使える。',
        url: 'https://docs.cloud.google.com/docs/authentication/api-keys',
      },
      {
        text: 'Reset exposed OAuth client secrets, and revoke compromised user and gcloud CLI credentials.',
        ja: '漏れた OAuth の client secret をリセットし、侵害されたユーザーと gcloud CLI の認証情報を失効させる。',
        url: 'https://docs.cloud.google.com/docs/security/compromised-credentials',
      },
    ],
  },
  {
    slug: 'azure',
    displayName: 'Microsoft Azure (Entra ID)',
    aliases: [
      'Microsoft Azure',
      'Azure',
      'Microsoft Entra',
      'Entra ID',
      'Azure AD',
      'Azure Active Directory',
    ],
    domains: ['azure.microsoft.com', 'learn.microsoft.com'],
    steps: [
      {
        text: 'Add a new credential to each affected Entra app registration, then remove all old client secrets and certificates, including those on its service principals.',
        ja: '影響を受けた Entra のアプリ登録に新しい認証情報を足し、古い client secret と証明書を（service principal のものも含めて）すべて削除する。',
        url: 'https://learn.microsoft.com/en-us/security/zero-trust/security-operations-playbook-compromised-malicious-app',
      },
      {
        text: 'Disable sign-in for a compromised enterprise application while you replace its credentials.',
        ja: '認証情報を差し替える間、侵害されたエンタープライズアプリケーションのサインインを無効にする。',
        url: 'https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/disable-user-sign-in-portal',
      },
      {
        text: 'Regenerate exposed storage account keys; this also revokes SAS tokens signed with them, but not user delegation SAS tokens.',
        ja: '漏れたストレージアカウントキーを再生成する。そのキーで署名した SAS トークンも無効になるが、ユーザー委任 SAS は残る。',
        url: 'https://learn.microsoft.com/en-us/azure/storage/common/storage-account-keys-manage',
      },
    ],
  },
  {
    slug: 'digitalocean',
    displayName: 'DigitalOcean',
    aliases: ['DigitalOcean', 'Digital Ocean'],
    domains: ['digitalocean.com', 'docs.digitalocean.com'],
    steps: [
      {
        text: 'Delete exposed personal access tokens to revoke their API access, then create new ones.',
        ja: '漏れた個人用アクセストークンを削除して API へのアクセスを止め、作り直す。',
        url: 'https://docs.digitalocean.com/reference/api/create-personal-access-token/',
      },
      {
        text: 'Regenerate or delete exposed Spaces access keys; regenerating invalidates the old secret and cuts off every application using it.',
        ja: '漏れた Spaces のアクセスキーを再生成するか削除する。再生成すると古い secret は無効になり、それを使うアプリはすべて止まる。',
        url: 'https://docs.digitalocean.com/products/spaces/how-to/manage-access/',
      },
    ],
  },
  {
    slug: 'heroku',
    displayName: 'Heroku',
    aliases: ['Heroku'],
    domains: ['heroku.com', 'devcenter.heroku.com'],
    steps: [
      {
        text: 'Revoke OAuth authorizations you no longer trust; this blocks all tokens issued under them.',
        ja: '信頼できなくなった OAuth の認可を取り消す。その認可で発行されたトークンはすべて使えなくなる。',
        url: 'https://devcenter.heroku.com/articles/oauth',
      },
      {
        text: 'Regenerate your account API token, which invalidates the current one; changing your password also does this.',
        ja: 'アカウントの API トークンを再生成する。今のトークンは無効になる（パスワードの変更でも同じ）。',
        url: 'https://devcenter.heroku.com/articles/authentication',
      },
      {
        text: 'Rotate Heroku Postgres credentials; open transactions can keep old connections alive for up to 30 minutes.',
        ja: 'Heroku Postgres の認証情報をローテーションする。実行中のトランザクションがあると、古い接続が最長 30 分残ることがある。',
        url: 'https://devcenter.heroku.com/articles/heroku-postgresql-credentials',
      },
    ],
  },
  {
    slug: 'netlify',
    displayName: 'Netlify',
    aliases: ['Netlify'],
    domains: ['netlify.com', 'docs.netlify.com'],
    steps: [
      {
        text: 'Delete exposed personal access tokens, and revoke the Netlify CLI login, in your user Applications settings.',
        ja: '漏れた個人用アクセストークンを削除し、ユーザー設定の Applications で Netlify CLI のログインを取り消す。',
        url: 'https://docs.netlify.com/api-and-cli-guides/cli-guides/get-started-with-cli/',
      },
      {
        text: 'Revoke access for third-party applications authorized on your Netlify account.',
        ja: 'Netlify のアカウントで認可した外部アプリケーションのアクセスを取り消す。',
        url: 'https://docs.netlify.com/manage/workspaces-and-account/personal-user-settings/overview/',
      },
      {
        text: 'If you cannot tell which tokens leaked, reset your password: it permanently invalidates all earlier personal access and OAuth tokens.',
        ja: 'どのトークンが漏れたか分からないときは、パスワードをリセットする。それまでの個人用アクセストークンと OAuth トークンがすべて無効になる。',
        url: 'https://docs.netlify.com/api-and-cli-guides/api-guides/get-started-with-api/',
      },
    ],
  },
  {
    slug: 'render',
    displayName: 'Render',
    aliases: ['Render.com'],
    domains: ['render.com'],
    steps: [
      {
        text: 'Revoke exposed API keys; this takes effect immediately, so replace any key still in use first.',
        ja: '漏れた API キーを失効させる。すぐに効くので、使用中のキーは先に差し替える。',
        url: 'https://render.com/docs/api-keys',
      },
      {
        text: 'Regenerate exposed deploy hook URLs; the old URL stops working.',
        ja: '漏れた deploy hook の URL を再生成する。古い URL は使えなくなる。',
        url: 'https://render.com/docs/deploy-hooks',
      },
      {
        text: 'Create a new default Render Postgres credential, move your services to it, then delete the exposed user.',
        ja: 'Render Postgres の新しい既定の認証情報を作り、サービスを移してから、漏れたユーザーを削除する。',
        url: 'https://render.com/docs/postgresql-credentials',
      },
    ],
  },
  {
    slug: 'railway',
    displayName: 'Railway',
    aliases: ['Railway.com', 'Railway.app'],
    domains: ['railway.com', 'docs.railway.com', 'railway.app'],
    steps: [
      {
        text: 'Delete exposed account, workspace and project tokens, then create new ones; deletion takes effect immediately.',
        ja: '漏れたアカウント・ワークスペース・プロジェクトのトークンを削除し、作り直す。削除はすぐに効く。',
        url: 'https://docs.railway.com/integrations/api',
      },
      {
        text: 'Reset exposed database passwords; the old password stops working immediately.',
        ja: '漏れたデータベースのパスワードをリセットする。古いパスワードはすぐに使えなくなる。',
        url: 'https://docs.railway.com/integrations/api/manage-database-credentials',
      },
    ],
  },
  {
    slug: 'fly-io',
    displayName: 'Fly.io',
    aliases: ['Fly.io'],
    domains: ['fly.io', 'docs.fly.io'],
    steps: [
      {
        text: 'Revoke exposed app and organization tokens and create new ones; list organization tokens separately with the org scope.',
        ja: '漏れたアプリと organization のトークンを失効させ、作り直す。organization のトークンは、org の範囲を指定して別に一覧する。',
        url: 'https://docs.fly.io/security/tokens',
      },
      {
        text: 'Rotate exposed Managed Postgres passwords and end existing sessions, which otherwise stay open after rotation.',
        ja: '漏れた Managed Postgres のパスワードをローテーションし、既存のセッションを終わらせる（ローテーションだけでは接続が残る）。',
        url: 'https://docs.fly.io/flyctl/cmd/fly_mpg_users_rotate-password',
      },
    ],
  },
  {
    slug: 'supabase',
    displayName: 'Supabase',
    aliases: ['Supabase'],
    domains: ['supabase.com'],
    steps: [
      {
        text: 'Create a new secret key, replace the leaked one, then delete it; if it is being abused, delete it first.',
        ja: '新しい secret key を作り、漏れたキーを差し替えてから削除する。悪用されている最中なら、先に削除する。',
        url: 'https://supabase.com/docs/guides/security/rotate-leaked-api-keys',
      },
      {
        text: 'If a legacy service_role key leaked, deactivate the legacy keys; creating new keys does not revoke them, and anon and service_role go together.',
        ja: '従来の service_role キーが漏れたときは、従来のキーを無効にする。新しいキーを作っても失効せず、anon と service_role は一緒に無効になる。',
        url: 'https://supabase.com/docs/guides/getting-started/api-keys',
      },
      {
        text: 'Rotate the JWT signing key, then revoke the previous key or legacy JWT secret; until revoked, it is still trusted.',
        ja: 'JWT の署名鍵をローテーションし、前の鍵（または従来の JWT secret）を失効させる。失効させるまでは信頼され続ける。',
        url: 'https://supabase.com/docs/guides/auth/signing-keys',
      },
    ],
  },
  {
    slug: 'neon',
    displayName: 'Neon',
    aliases: ['Neon.tech', 'Neon.com', 'Neon Postgres', 'Neon database'],
    domains: ['neon.com', 'neon.tech'],
    steps: [
      {
        text: 'Revoke exposed personal, organization and project-scoped API keys; revocation is immediate and permanent.',
        ja: '漏れた個人・organization・プロジェクト範囲の API キーを失効させる。失効はすぐに効き、元に戻せない。',
        url: 'https://neon.com/docs/manage/api-keys',
      },
      {
        text: 'Reset the passwords of exposed Postgres roles, then update every connection string that uses them.',
        ja: '漏れた Postgres のロールのパスワードをリセットし、それを使う接続文字列をすべて更新する。',
        url: 'https://neon.com/docs/manage/roles',
      },
    ],
  },
  {
    slug: 'planetscale',
    displayName: 'PlanetScale',
    aliases: ['PlanetScale'],
    domains: ['planetscale.com'],
    steps: [
      {
        text: 'Delete exposed service tokens and create new ones.',
        ja: '漏れた service token を削除し、作り直す。',
        url: 'https://planetscale.com/docs/api/service-tokens',
      },
      {
        text: 'Delete exposed Vitess (MySQL) database passwords; clients already connected with one are dropped within five minutes, not instantly.',
        ja: '漏れた Vitess（MySQL）のデータベースのパスワードを削除する。接続中のクライアントはすぐではなく、5 分以内に切断される。',
        url: 'https://planetscale.com/docs/vitess/connecting/connection-strings',
      },
      {
        text: 'For PlanetScale Postgres, reset the password of each exposed role; rotating the default role means downtime for apps that use it.',
        ja: 'PlanetScale Postgres では、漏れたロールのパスワードをそれぞれリセットする。既定のロールをローテーションすると、それを使うアプリは止まる。',
        url: 'https://planetscale.com/docs/postgres/connecting/roles',
      },
    ],
  },
  {
    slug: 'mongodb-atlas',
    displayName: 'MongoDB Atlas',
    aliases: ['MongoDB Atlas', 'MongoDB'],
    domains: ['mongodb.com', 'www.mongodb.com'],
    steps: [
      {
        text: 'Generate a new service account secret and revoke the old one; otherwise the old secret can keep working for up to 7 days.',
        ja: '新しい service account secret を作り、古いものを失効させる。失効させないと、古い secret が最長 7 日使えることがある。',
        url: 'https://www.mongodb.com/docs/atlas/tutorial/rotate-service-account-secrets/',
      },
      {
        text: 'Delete exposed organization API keys; this also removes them from every project they could access.',
        ja: '漏れた organization の API キーを削除する。アクセスできたすべてのプロジェクトからも消える。',
        url: 'https://www.mongodb.com/docs/atlas/configure-api-access-org/',
      },
      {
        text: 'Change the passwords of exposed database users; for X.509 users, delete the user, because the certificate cannot be revoked.',
        ja: '漏れたデータベースユーザーのパスワードを変える。X.509 のユーザーは証明書を失効できないので、ユーザーごと削除する。',
        url: 'https://www.mongodb.com/docs/atlas/security-add-mongodb-users/',
      },
    ],
  },
  {
    slug: 'upstash',
    displayName: 'Upstash',
    aliases: ['Upstash'],
    domains: ['upstash.com'],
    steps: [
      {
        text: 'Reset the password of each exposed Redis database in the Upstash console.',
        ja: '漏れた Redis データベースのパスワードを、それぞれ Upstash のコンソールでリセットする。',
        url: 'https://upstash.com/docs/redis/features/security',
      },
      {
        text: 'If a QStash token leaked, use the immediate rotate-token call; the normal reset keeps the old token working until you finish it.',
        ja: 'QStash のトークンが漏れたときは、即時の rotate-token の呼び出しを使う。通常のリセットでは、完了するまで古いトークンが使える。',
        url: 'https://upstash.com/docs/qstash/howto/reset-token',
      },
      {
        text: 'Roll QStash signing keys, and update your apps between the rolls.',
        ja: 'QStash の署名鍵をロールする。ロールとロールの間に、アプリを更新する。',
        url: 'https://upstash.com/docs/qstash/howto/roll-signing-keys',
      },
    ],
  },
  {
    slug: 'snowflake',
    displayName: 'Snowflake',
    aliases: ['Snowflake'],
    domains: ['snowflake.com', 'docs.snowflake.com'],
    steps: [
      {
        text: 'Remove exposed programmatic access tokens; if you rotate instead, expire the old secret immediately, as it can otherwise stay valid for 24 hours.',
        ja: '漏れた programmatic access token を削除する。代わりにローテーションするときは、古い secret をすぐに失効させる（そのままでは 24 時間有効なことがある）。',
        url: 'https://docs.snowflake.com/en/user-guide/programmatic-access-tokens',
      },
      {
        text: 'Rotate exposed key pairs with a grace period of 0; by default the old public key is accepted for 24 more hours.',
        ja: '漏れたキーペアを、猶予期間 0 でローテーションする。既定では、古い公開鍵がさらに 24 時間受け付けられる。',
        url: 'https://docs.snowflake.com/en/user-guide/key-pair-auth',
      },
    ],
  },
  {
    slug: 'gitlab',
    displayName: 'GitLab',
    aliases: ['GitLab'],
    domains: ['gitlab.com', 'docs.gitlab.com'],
    steps: [
      {
        text: 'Revoke or rotate personal access tokens; either action disables the old token immediately, so update the tools that use it.',
        ja: '個人用アクセストークンを失効かローテーションさせる。どちらも古いトークンはすぐ無効になるので、使っているツールを更新する。',
        url: 'https://docs.gitlab.com/user/profile/personal_access_tokens/',
      },
      {
        text: 'Revoke or rotate project access tokens, and do the same for group access tokens.',
        ja: 'プロジェクトアクセストークンを失効かローテーションさせる。グループアクセストークンも同じようにする。',
        url: 'https://docs.gitlab.com/user/project/settings/project_access_tokens/',
      },
      {
        text: 'Revoke project and group deploy tokens, then issue replacements for the systems that pull code or images.',
        ja: 'プロジェクトとグループの deploy token を失効させ、コードやイメージを取得するシステム向けに発行し直す。',
        url: 'https://docs.gitlab.com/user/project/deploy_tokens/',
      },
    ],
  },
  {
    slug: 'atlassian',
    displayName: 'Atlassian (Bitbucket, Jira, Confluence)',
    aliases: ['Atlassian', 'Bitbucket', 'Jira', 'Confluence Cloud'],
    domains: ['atlassian.com', 'bitbucket.org', 'support.atlassian.com'],
    steps: [
      {
        text: 'Revoke the API tokens of each Atlassian account and create new ones for Jira, Confluence and Bitbucket.',
        ja: 'Atlassian アカウントごとに API トークンを失効させ、Jira・Confluence・Bitbucket 用に作り直す。',
        url: 'https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/',
      },
      {
        text: 'Revoke the API tokens of service accounts in Atlassian Administration, and allow up to 10 minutes for this to take effect.',
        ja: 'Atlassian Administration でサービスアカウントの API トークンを失効させる。反映まで最長 10 分かかる。',
        url: 'https://support.atlassian.com/user-management/docs/manage-api-tokens-for-service-accounts/',
      },
      {
        text: 'Revoke Bitbucket repository access tokens, and check for project and workspace access tokens as well.',
        ja: 'Bitbucket の repository access token を失効させ、project と workspace の access token も確かめる。',
        url: 'https://support.atlassian.com/bitbucket-cloud/docs/revoke-a-repository-access-token/',
      },
    ],
  },
  {
    slug: 'docker',
    displayName: 'Docker Hub',
    aliases: ['Docker Hub', 'DockerHub', 'Docker Inc'],
    domains: ['docker.com', 'hub.docker.com', 'docs.docker.com'],
    steps: [
      {
        text: 'Deactivate or delete personal access tokens, including ones Docker Desktop generated, then create new ones.',
        ja: '個人用アクセストークン（Docker Desktop が作ったものを含む）を無効にするか削除し、作り直す。',
        url: 'https://docs.docker.com/security/access-tokens/personal-access-tokens/',
      },
      {
        text: 'Deactivate or delete organization access tokens and issue replacements; a deactivated token works again if reactivated.',
        ja: 'organization access token を無効にするか削除し、発行し直す。無効にしただけのトークンは、有効に戻すとまた使える。',
        url: 'https://docs.docker.com/security/access-tokens/organization-access-tokens/',
      },
    ],
  },
  {
    slug: 'pypi',
    displayName: 'PyPI',
    aliases: ['PyPI registry', 'Python Package Index'],
    domains: ['pypi.org', 'blog.pypi.org', 'docs.pypi.org'],
    steps: [
      {
        text: 'Revoke PyPI API tokens and replace them, starting with tokens scoped to the whole account.',
        ja: 'PyPI の API トークンを失効させ、差し替える。アカウント全体に効くトークンから始める。',
        url: 'https://blog.pypi.org/posts/2024-12-11-ultralytics-attack-analysis/',
      },
      {
        text: 'Check the account security history for unexpected events, and reset the password if anything looks suspicious.',
        ja: 'アカウントのセキュリティ履歴に覚えのない操作が無いか確かめ、不審ならパスワードをリセットする。',
        url: 'https://docs.pypi.org/your-account/security-alerts/',
      },
      {
        text: 'Create the replacement API tokens in account settings with single-project scope, or move to Trusted Publishing.',
        ja: '代わりの API トークンは、アカウント設定で 1 プロジェクトだけの範囲にして作る。または Trusted Publishing に移る。',
        url: 'https://docs.pypi.org/publishing/publishing-to-pypi/',
      },
    ],
  },
  {
    slug: 'crates-io',
    displayName: 'crates.io',
    aliases: ['crates.io'],
    domains: ['crates.io', 'doc.rust-lang.org'],
    steps: [
      {
        text: 'Revoke the crates.io API tokens in your crates.io account and create new ones.',
        ja: 'crates.io のアカウントで API トークンを失効させ、作り直す。',
        url: 'https://doc.rust-lang.org/cargo/reference/publishing.html',
      },
      {
        text: 'Do not rely on cargo logout: it only removes the local copy, so revoke the token on the registry website too.',
        ja: 'cargo logout に頼らない。手元の写しを消すだけなので、レジストリのサイトでもトークンを失効させる。',
        url: 'https://doc.rust-lang.org/cargo/commands/cargo-logout.html',
      },
    ],
  },
  {
    slug: 'travis-ci',
    displayName: 'Travis CI',
    aliases: ['Travis CI', 'Travis-CI', 'TravisCI'],
    domains: ['travis-ci.com', 'docs.travis-ci.com'],
    steps: [
      {
        text: 'Revoke the third-party credentials you stored in Travis CI at their issuers, then update the values used by your builds.',
        ja: 'Travis CI に置いた外部サービスの認証情報を発行元で失効させ、build が使う値を更新する。',
        url: 'https://docs.travis-ci.com/user/best-practices-security/',
      },
      {
        text: 'Regenerate the Travis CI API token and update the scripts that use it.',
        ja: 'Travis CI の API トークンを再生成し、それを使うスクリプトを更新する。',
        url: 'https://docs.travis-ci.com/user/web-ui/',
      },
      {
        text: 'Replace secrets kept in repository settings; variables encrypted in .travis.yml must be encrypted again and committed.',
        ja: 'リポジトリの設定に置いた秘密を差し替える。.travis.yml で暗号化した変数は、暗号化し直して commit する。',
        url: 'https://docs.travis-ci.com/user/environment-variables/',
      },
    ],
  },
  {
    slug: 'buildkite',
    displayName: 'Buildkite',
    aliases: ['Buildkite'],
    domains: ['buildkite.com'],
    steps: [
      {
        text: 'Revoke agent tokens with the "Revoke token and agent access" option; the default option leaves connected agents running.',
        ja: 'agent token を「Revoke token and agent access」で失効させる。既定の選択肢では、接続中の agent が動き続ける。',
        url: 'https://buildkite.com/docs/agent/self-hosted/tokens',
      },
      {
        text: 'Revoke user API access tokens, or have an administrator remove your organization from a suspect token.',
        ja: 'ユーザーの API アクセストークンを失効させる。または、管理者が疑わしいトークンから自分の organization を外す。',
        url: 'https://buildkite.com/docs/apis/managing-api-tokens',
      },
      {
        text: 'Revoke cloud credentials that jobs obtained through OIDC at the cloud provider; revoking an agent token does not cancel them.',
        ja: 'job が OIDC で得たクラウドの認証情報を、クラウド側で失効させる。agent token を失効させても取り消されない。',
        url: 'https://buildkite.com/docs/agent/self-hosted/tokens',
      },
    ],
  },
  {
    slug: 'codecov',
    displayName: 'Codecov',
    aliases: ['Codecov'],
    domains: ['codecov.io', 'about.codecov.io', 'docs.codecov.com'],
    steps: [
      {
        text: 'Rotate every credential that was exposed to CI jobs running Codecov, at the service that issued it.',
        ja: 'Codecov を実行した CI の job から見えた認証情報を、すべて発行元でローテーションする。',
        url: 'https://about.codecov.io/security-update/',
      },
      {
        text: 'Replace the repository or global upload token in Codecov and update the CODECOV_TOKEN secret in your CI.',
        ja: 'Codecov のリポジトリまたは全体の upload token を差し替え、CI の CODECOV_TOKEN を更新する。',
        url: 'https://docs.codecov.com/docs/codecov-tokens',
      },
    ],
  },
  {
    slug: 'sonarqube-cloud',
    displayName: 'SonarQube Cloud (SonarCloud)',
    aliases: ['SonarQube Cloud', 'SonarCloud', 'SonarSource'],
    domains: ['sonarcloud.io', 'sonarsource.com', 'docs.sonarsource.com'],
    steps: [
      {
        text: 'Revoke Scoped Organization Tokens, create replacements, and update the value in your CI configuration.',
        ja: 'Scoped Organization Token を失効させて作り直し、CI の設定の値を更新する。',
        url: 'https://docs.sonarsource.com/sonarqube-cloud/administering-sonarcloud/managing-organization/scoped-organization-tokens',
      },
      {
        text: 'Revoke personal access tokens and any agent app tokens from the Access Tokens page of each account.',
        ja: 'アカウントごとに、Access Tokens のページで個人用アクセストークンと agent app token を失効させる。',
        url: 'https://docs.sonarsource.com/sonarqube-cloud/managing-your-account/managing-tokens',
      },
    ],
  },
  {
    slug: 'snyk',
    displayName: 'Snyk',
    aliases: ['Snyk'],
    domains: ['snyk.io', 'docs.snyk.io'],
    steps: [
      {
        text: 'Revoke and regenerate the Snyk API token of each user; integrations using the old one stop working immediately.',
        ja: 'ユーザーごとに Snyk の API トークンを失効させ、再生成する。古いトークンを使う連携はすぐに止まる。',
        url: 'https://docs.snyk.io/developer-tools/snyk-api/authentication-for-api/revoke-and-regenerate-a-snyk-api-token',
      },
      {
        text: 'Delete exposed service account tokens, or replace the client secret of OAuth service accounts using the "replace" mode.',
        ja: '漏れた service account のトークンを削除する。OAuth の service account は、「replace」の方式で client secret を差し替える。',
        url: 'https://docs.snyk.io/platform-administration/service-accounts/manage-service-accounts-using-the-snyk-api',
      },
      {
        text: 'Revoke personal access tokens separately in account settings; each user can have several active at once.',
        ja: '個人用アクセストークンは、アカウント設定で別に失効させる。1 人が同時に複数持てる。',
        url: 'https://docs.snyk.io/developer-tools/snyk-api/authentication-for-api/personal-access-tokens-pats',
      },
    ],
  },
  {
    slug: 'hashicorp',
    displayName: 'HCP Terraform (HashiCorp)',
    aliases: ['HashiCorp', 'HCP Terraform', 'Terraform Cloud'],
    domains: ['hashicorp.com', 'app.terraform.io', 'developer.hashicorp.com'],
    steps: [
      {
        text: 'Regenerate the organization API token and delete team tokens; adding a new team token does not invalidate older ones.',
        ja: 'organization の API トークンを再生成し、team token を削除する。新しい team token を足しても、古いものは無効にならない。',
        url: 'https://developer.hashicorp.com/terraform/cloud-docs/users-teams-organizations/api-tokens',
      },
      {
        text: 'Have each user revoke their API tokens, and any GitHub App token, on the Tokens page of their account.',
        ja: 'ユーザーごとに、アカウントの Tokens のページで API トークンと GitHub App のトークンを失効させる。',
        url: 'https://developer.hashicorp.com/terraform/cloud-docs/users-teams-organizations/users',
      },
      {
        text: 'Delete HCP service principal keys and generate new ones; each service principal can hold two keys.',
        ja: 'HCP の service principal の鍵を削除し、作り直す。1 つの service principal が鍵を 2 つ持てる。',
        url: 'https://developer.hashicorp.com/hcp/docs/hcp/iam/service-principal/key',
      },
    ],
  },
  {
    slug: 'postman',
    displayName: 'Postman',
    aliases: ['Postman Inc', 'Postman API', 'getpostman'],
    domains: ['postman.com', 'learning.postman.com'],
    steps: [
      {
        text: 'Regenerate or delete each Postman API key, and delete any collection access keys you no longer trust.',
        ja: 'Postman の API キーをそれぞれ再生成するか削除し、信頼できなくなった collection access key を削除する。',
        url: 'https://learning.postman.com/docs/reference/postman-api/authentication/',
      },
      {
        text: "On Enterprise plans, have an admin revoke the organization's API keys in bulk from the API key dashboard.",
        ja: 'Enterprise プランでは、管理者が API キーのダッシュボードで organization の API キーをまとめて失効させる。',
        url: 'https://learning.postman.com/docs/administration/managing-your-team/managing-api-keys/',
      },
    ],
  },
  {
    slug: 'jetbrains',
    displayName: 'JetBrains',
    aliases: ['JetBrains'],
    domains: ['jetbrains.com', 'www.jetbrains.com'],
    steps: [
      {
        text: 'Delete YouTrack permanent tokens in each user profile and create new ones; they have no expiration date.',
        ja: 'ユーザーごとに、プロフィールで YouTrack の permanent token を削除し、作り直す。このトークンに期限は無い。',
        url: 'https://www.jetbrains.com/help/youtrack/cloud/manage-permanent-token.html',
      },
      {
        text: 'Replace TeamCity access tokens from the Access Tokens page of each user profile.',
        ja: 'ユーザーごとに、プロフィールの Access Tokens のページで TeamCity のアクセストークンを差し替える。',
        url: 'https://www.jetbrains.com/help/teamcity/cloud/configuring-your-user-profile.html',
      },
    ],
  },
  {
    slug: 'sentry',
    displayName: 'Sentry',
    aliases: ['Sentry.io'],
    domains: ['sentry.io', 'docs.sentry.io'],
    steps: [
      {
        text: 'Revoke organization and personal auth tokens and create new ones; organization tokens need an owner or manager.',
        ja: 'organization と個人の auth token を失効させ、作り直す。organization のトークンには owner か manager の権限が要る。',
        url: 'https://docs.sentry.io/account/auth-tokens/',
      },
      {
        text: 'Revoke the tokens of internal integrations; they do not expire on their own and one integration can have many.',
        ja: 'internal integration のトークンを失効させる。自然には期限が切れず、1 つの integration が多数持てる。',
        url: 'https://docs.sentry.io/integrations/integration-platform/internal-integration/',
      },
      {
        text: 'Rotate the project DSN if you see unwanted events; a DSN can only submit events, not read data.',
        ja: '覚えのないイベントがあれば、プロジェクトの DSN をローテーションする。DSN はイベントを送れるだけで、データは読めない。',
        url: 'https://docs.sentry.io/concepts/key-terms/dsn-explainer/',
      },
    ],
  },
  {
    slug: 'datadog',
    displayName: 'Datadog',
    aliases: ['Datadog'],
    domains: ['datadoghq.com', 'docs.datadoghq.com'],
    steps: [
      {
        text: 'Revoke exposed Datadog API keys and create new ones; keys made by a disabled user stay valid until you revoke them.',
        ja: '漏れた Datadog の API キーを失効させ、作り直す。無効にしたユーザーが作ったキーも、失効させるまで有効なままになる。',
        url: 'https://docs.datadoghq.com/account_management/api-app-keys/',
      },
      {
        text: 'Revoke application keys, including those owned by service accounts; you cannot restore them yourself.',
        ja: 'application key を、service account のものも含めて失効させる。失効させたキーは自分では戻せない。',
        url: 'https://docs.datadoghq.com/account_management/org_settings/service_accounts/',
      },
      {
        text: 'Revoke personal access tokens in Organization Settings; this takes effect within seconds.',
        ja: 'Organization Settings で個人用アクセストークンを失効させる。数秒で効く。',
        url: 'https://docs.datadoghq.com/account_management/personal-access-tokens/',
      },
    ],
  },
  {
    slug: 'new-relic',
    displayName: 'New Relic',
    aliases: ['New Relic', 'NewRelic'],
    domains: ['newrelic.com', 'docs.newrelic.com'],
    steps: [
      {
        text: 'Replace user keys: create a new key, update your integrations, then delete every key tied to the affected user.',
        ja: 'user key を差し替える。新しいキーを作って連携を更新し、影響を受けたユーザーのキーをすべて削除する。',
        url: 'https://docs.newrelic.com/docs/apis/intro-apis/new-relic-api-keys/',
      },
      {
        text: 'Replace license and browser keys; ask New Relic support to regenerate the original account keys, which you cannot delete.',
        ja: 'license key と browser key を差し替える。アカウントの最初のキーは自分で削除できないので、New Relic のサポートに再生成を頼む。',
        url: 'https://docs.newrelic.com/docs/apis/nerdgraph/examples/use-nerdgraph-manage-license-keys-user-keys/',
      },
    ],
  },
  {
    slug: 'grafana-cloud',
    displayName: 'Grafana Cloud',
    aliases: ['Grafana Cloud', 'Grafana Labs', 'Grafana'],
    domains: ['grafana.com', 'grafana.net'],
    steps: [
      {
        text: 'Delete Grafana Cloud access policy tokens and create new ones; deletion can take a few minutes to apply everywhere.',
        ja: 'Grafana Cloud の access policy token を削除し、作り直す。削除がすべてに効くまで数分かかることがある。',
        url: 'https://grafana.com/docs/grafana-cloud/platform/security-and-account-management/security-and-access/authentication-and-permissions/access-policies/create-access-policies/',
      },
      {
        text: 'Delete service account tokens inside each Grafana stack; they are separate from access policy tokens.',
        ja: 'Grafana の stack ごとに service account token を削除する。access policy token とは別のもの。',
        url: 'https://grafana.com/docs/grafana/latest/developer-resources/api-reference/http-api/api-legacy/serviceaccount/',
      },
    ],
  },
  {
    slug: 'launchdarkly',
    displayName: 'LaunchDarkly',
    aliases: ['LaunchDarkly'],
    domains: ['launchdarkly.com'],
    steps: [
      {
        text: 'Delete exposed API access tokens and create new ones; calls made with a deleted token are rejected.',
        ja: '漏れた API access token を削除し、作り直す。削除したトークンの呼び出しは拒否される。',
        url: 'https://launchdarkly.com/docs/home/account/api-clone-delete',
      },
      {
        text: 'Replace the SDK key in every application first, then remove the old one; it stays valid until it is deleted or reaches its expiry date.',
        ja: '先にすべてのアプリの SDK key を新しいものに替え、古いキーを削除する。古いキーは、削除するか期限が来るまで有効。',
        url: 'https://launchdarkly.com/docs/home/account/environment/keys',
      },
    ],
  },
  {
    slug: 'pagerduty',
    displayName: 'PagerDuty',
    aliases: ['PagerDuty'],
    domains: ['pagerduty.com', 'docs.pagerduty.com'],
    steps: [
      {
        text: "Remove general access REST API keys and users' personal API keys, then create new ones.",
        ja: 'general access の REST API key とユーザーの個人用 API key を削除し、作り直す。',
        url: 'https://docs.pagerduty.com/account-admin/api-access-keys',
      },
      {
        text: 'Generate a new integration key for each exposed service integration; the old key is overwritten as soon as you confirm.',
        ja: '漏れた service integration ごとに、新しい integration key を作る。確定するとすぐに古いキーは上書きされる。',
        url: 'https://docs.pagerduty.com/incident-management/services/services-and-integrations',
      },
    ],
  },
  {
    slug: 'okta',
    displayName: 'Okta',
    aliases: ['Okta'],
    domains: ['okta.com', 'help.okta.com', 'developer.okta.com'],
    steps: [
      {
        text: "Revoke every API token you gave out on the Tokens tab under Security > API; for an active agent's token, deactivate the agent first.",
        ja: '発行した API トークンを、Security > API の Tokens タブですべて失効させる。動いている agent のトークンは、先に agent を無効にする。',
        url: 'https://help.okta.com/en-us/content/topics/security/api.htm',
      },
      {
        text: 'Generate a second client secret for each OIDC app, move servers to it, then set the old one to Inactive; both work until you do.',
        ja: 'OIDC アプリごとに 2 つ目の client secret を作り、サーバーを移してから古いものを Inactive にする。それまでは両方が使える。',
        url: 'https://help.okta.com/oie/en-us/content/topics/apps/oauth-client-cred-mgmt.htm',
      },
      {
        text: 'Revoke issued OAuth refresh tokens, not only access tokens: revoking an access token leaves its refresh token valid.',
        ja: '発行済みの OAuth のリフレッシュトークンも失効させる。アクセストークンだけを失効させても、リフレッシュトークンは有効なまま残る。',
        url: 'https://developer.okta.com/docs/guides/revoke-tokens/main/',
      },
    ],
  },
  {
    slug: 'auth0',
    displayName: 'Auth0',
    aliases: ['Auth0'],
    domains: ['auth0.com'],
    steps: [
      {
        text: 'Rotate the client secret of each application (Settings > Danger Zone > Rotate); the old secret may still be accepted for up to 30 seconds.',
        ja: 'アプリケーションごとに client secret をローテーションする（Settings > Danger Zone > Rotate）。古い secret は最長 30 秒受け付けられることがある。',
        url: 'https://auth0.com/docs/get-started/applications/rotate-client-secret',
      },
      {
        text: 'Use Rotate & Revoke Key for the tenant signing key; rotating alone leaves the previous key valid until you revoke it.',
        ja: 'テナントの署名鍵は Rotate & Revoke Key を使う。ローテーションだけでは、失効させるまで前の鍵が有効なまま残る。',
        url: 'https://auth0.com/docs/get-started/tenant-settings/signing-keys/revoke-signing-keys',
      },
      {
        text: 'Revoke refresh tokens that may be exposed; issued Management API access tokens cannot be revoked and only end when they expire.',
        ja: '漏れた可能性のあるリフレッシュトークンを失効させる。発行済みの Management API のアクセストークンは失効できず、期限が来るまで使える。',
        url: 'https://auth0.com/docs/secure/tokens/access-tokens/management-api-access-tokens',
      },
    ],
  },
  {
    slug: '1password',
    displayName: '1Password',
    aliases: ['1Password'],
    domains: ['1password.com', 'www.1password.dev', 'support.1password.com'],
    steps: [
      {
        text: 'Revoke service account tokens (Developer > Service accounts > Revoke Token); this cuts off vault access immediately.',
        ja: 'service account のトークンを失効させる（Developer > Service accounts > Revoke Token）。vault へのアクセスはすぐに止まる。',
        url: 'https://www.1password.dev/service-accounts/manage-service-accounts',
      },
      {
        text: 'Revoke Connect server access tokens and create new ones for each Secrets Automation environment.',
        ja: 'Secrets Automation の環境ごとに、Connect server のアクセストークンを失効させ、作り直す。',
        url: 'https://www.1password.dev/connect/manage-connect',
      },
      {
        text: 'Revoke Events Reporting bearer tokens used by your SIEM; issue a replacement first if you cannot lose events.',
        ja: 'SIEM が使う Events Reporting の bearer token を失効させる。イベントを取りこぼせない場合は、先に代わりを発行する。',
        url: 'https://support.1password.com/events-reporting/',
      },
    ],
  },
  {
    slug: 'openai',
    displayName: 'OpenAI',
    aliases: ['OpenAI', 'Open AI'],
    domains: ['openai.com', 'help.openai.com', 'developers.openai.com'],
    steps: [
      {
        text: 'Delete exposed API keys on the API keys page and create new ones; deleted keys can no longer be used.',
        ja: '漏れた API キーを API keys のページで削除し、作り直す。削除したキーは使えなくなる。',
        url: 'https://help.openai.com/en/articles/4936850-where-do-i-find-my-openai-api-key',
      },
      {
        text: 'Rotate the signing secret of each webhook endpoint; the old one stops at once unless you ask to keep it for 24 hours.',
        ja: 'webhook の endpoint ごとに signing secret をローテーションする。24 時間残すと指定しない限り、古いものはすぐに止まる。',
        url: 'https://developers.openai.com/api/reference/resources/webhooks/methods/rotate_secret',
      },
    ],
  },
  {
    slug: 'anthropic',
    displayName: 'Anthropic (Claude API)',
    aliases: ['Anthropic', 'Claude API', 'Claude.ai'],
    domains: ['anthropic.com', 'platform.claude.com', 'support.claude.com'],
    steps: [
      {
        text: 'Delete exposed API keys on the API keys page of the Claude Console; Disable is reversible, Delete is permanent.',
        ja: '漏れた API キーを Claude Console の API keys のページで削除する。Disable は元に戻せるが、Delete は戻せない。',
        url: 'https://platform.claude.com/docs/en/manage-claude/api-keys',
      },
      {
        text: 'Create replacement Admin API keys, then delete the old ones on the Admin keys page; they are managed separately from ordinary keys.',
        ja: '代わりの Admin API key を作ってから、古いものを Admin keys のページで削除する。通常のキーとは別に管理されている。',
        url: 'https://platform.claude.com/docs/en/manage-claude/admin-api-keys',
      },
    ],
  },
  {
    slug: 'hugging-face',
    displayName: 'Hugging Face',
    aliases: ['Hugging Face', 'HuggingFace'],
    domains: ['huggingface.co'],
    steps: [
      {
        text: 'Delete or refresh exposed User Access Tokens in the Access Tokens tab of your settings.',
        ja: '漏れた User Access Token を、設定の Access Tokens タブで削除するか更新する。',
        url: 'https://huggingface.co/docs/hub/security-tokens',
      },
      {
        text: "Revoke members' tokens in the organization settings (Enterprise plan); they still work outside the organization until their owners delete them.",
        ja: 'organization の設定でメンバーのトークンを失効させる（Enterprise プラン）。持ち主が削除するまで、organization の外では使える。',
        url: 'https://huggingface.co/docs/hub/enterprise-tokens-management',
      },
      {
        text: 'Rotate the client secret of your OAuth apps in the application settings.',
        ja: 'OAuth アプリの client secret を、アプリケーションの設定でローテーションする。',
        url: 'https://huggingface.co/docs/hub/oauth',
      },
    ],
  },
  {
    slug: 'stripe',
    displayName: 'Stripe',
    aliases: ['Stripe'],
    domains: ['stripe.com', 'docs.stripe.com'],
    steps: [
      {
        text: 'Rotate exposed secret and restricted API keys with expiration set to Now; any later choice keeps the old key working for up to 7 days.',
        ja: '漏れた secret key と restricted key を、期限を Now にしてローテーションする。それ以外を選ぶと、古いキーが最長 7 日使える。',
        url: 'https://docs.stripe.com/keys',
      },
      {
        text: 'Roll the signing secret of each webhook endpoint in Workbench and expire the current one immediately, not after the optional delay.',
        ja: 'Workbench で webhook の endpoint ごとに signing secret をロールする。猶予を付けず、今のものをすぐに失効させる。',
        url: 'https://docs.stripe.com/webhooks',
      },
    ],
  },
  {
    slug: 'twilio',
    displayName: 'Twilio',
    aliases: ['Twilio', 'SendGrid', 'Twilio SendGrid'],
    domains: ['twilio.com', 'www.twilio.com', 'sendgrid.com'],
    steps: [
      {
        text: 'Delete exposed Twilio API keys in the Console (Settings > Account settings > API keys & auth tokens) and create new ones.',
        ja: '漏れた Twilio の API キーを Console で削除し（Settings > Account settings > API keys & auth tokens）、作り直す。',
        url: 'https://www.twilio.com/docs/iam/api-keys/keys-in-console',
      },
      {
        text: 'Create a secondary Auth Token, move your apps to it, then promote it; the old primary token works until you promote.',
        ja: '2 つ目の Auth Token を作り、アプリを移してから昇格させる。昇格させるまで、古い Auth Token が使える。',
        url: 'https://www.twilio.com/docs/iam/api/authtoken',
      },
      {
        text: 'Delete SendGrid API keys under Settings > API Keys and create replacements; they are separate from Twilio keys.',
        ja: 'SendGrid の API キーを Settings > API Keys で削除し、作り直す。Twilio のキーとは別のもの。',
        url: 'https://www.twilio.com/docs/sendgrid/ui/account-and-settings/api-keys',
      },
    ],
  },
  {
    slug: 'mailgun',
    displayName: 'Mailgun',
    aliases: ['Mailgun', 'Sinch Mailgun'],
    domains: ['mailgun.com', 'documentation.mailgun.com'],
    steps: [
      {
        text: 'Revoke exposed API keys and domain sending keys in the Mailgun dashboard, then create new keys with the needed role.',
        ja: '漏れた API キーと domain sending key を Mailgun のダッシュボードで失効させ、必要な権限で作り直す。',
        url: 'https://documentation.mailgun.com/docs/mailgun/user-manual/api-key-mgmt/rbac-mgmt',
      },
      {
        text: 'Rotate the HTTP webhook signing key under Settings > API Security; one key covers all domains and is separate from API keys.',
        ja: 'Settings > API Security で HTTP webhook signing key をローテーションする。1 つの鍵が全ドメインに効き、API キーとは別のもの。',
        url: 'https://documentation.mailgun.com/docs/mailgun/user-manual/webhooks/securing-webhooks',
      },
      {
        text: 'Change or delete the SMTP credentials of each sending domain.',
        ja: '送信ドメインごとに、SMTP の認証情報を変えるか削除する。',
        url: 'https://documentation.mailgun.com/docs/mailgun/api-reference/send/mailgun/credentials',
      },
    ],
  },
  {
    slug: 'resend',
    displayName: 'Resend',
    aliases: ['Resend.com', 'Resend email'],
    domains: ['resend.com'],
    steps: [
      {
        text: 'Delete the exposed API key in the dashboard (More options > Remove API key); this revokes it right away, and keys never expire on their own.',
        ja: '漏れた API キーをダッシュボードで削除する（More options > Remove API key）。すぐに失効する。キーは自然には期限が切れない。',
        url: 'https://resend.com/docs/knowledge-base/how-to-handle-a-leaked-api-key',
      },
      {
        text: 'Create a replacement key and deploy it to your services; the old and new keys both work until you delete the old one.',
        ja: '代わりのキーを作ってサービスに配る。古いキーを削除するまで、両方が使える。',
        url: 'https://resend.com/docs/knowledge-base/how-to-handle-api-keys',
      },
    ],
  },
  {
    slug: 'notion',
    displayName: 'Notion',
    aliases: ['Notion Labs', 'Notion.so', 'Notion.com'],
    domains: ['notion.com', 'developers.notion.com', 'www.notion.com'],
    steps: [
      {
        text: 'Refresh the token of each internal connection in the Developer portal; existing tokens keep working until the grace period you choose ends.',
        ja: 'Developer portal で internal connection ごとにトークンを更新する。選んだ猶予期間が終わるまで、今のトークンが使える。',
        url: 'https://developers.notion.com/guides/connections-and-tokens/token-rotation',
      },
      {
        text: "Revoke personal access tokens; workspace admins can revoke any member's token from Settings > Connections.",
        ja: '個人用アクセストークンを失効させる。ワークスペースの管理者は、Settings > Connections で全メンバーのトークンを失効できる。',
        url: 'https://developers.notion.com/guides/connections-and-tokens/personal-access-tokens',
      },
      {
        text: 'Revoke the OAuth access tokens your public integration holds by calling the revoke endpoint.',
        ja: 'public integration が持つ OAuth のアクセストークンを、失効の endpoint を呼んで失効させる。',
        url: 'https://developers.notion.com/reference/revoke-token',
      },
    ],
  },
  {
    slug: 'figma',
    displayName: 'Figma',
    aliases: ['Figma'],
    domains: ['figma.com', 'help.figma.com', 'developers.figma.com'],
    steps: [
      {
        text: 'Revoke personal access tokens under Settings > Security and create new ones for integrations you still need.',
        ja: 'Settings > Security で個人用アクセストークンを失効させ、まだ必要な連携の分だけ作り直す。',
        url: 'https://help.figma.com/hc/en-us/articles/8085703771159-Manage-personal-access-tokens',
      },
      {
        text: 'Revoke plan access tokens rather than refreshing them; after a refresh the previous secret still works for 24 hours.',
        ja: 'plan access token は、更新せずに失効させる。更新では、前の secret が 24 時間使える。',
        url: 'https://developers.figma.com/docs/rest-api/plan-access-tokens/',
      },
    ],
  },
  {
    slug: 'linear',
    displayName: 'Linear',
    aliases: ['Linear.app', 'Linear app'],
    domains: ['linear.app'],
    steps: [
      {
        text: "Revoke personal API keys; admins can view and revoke every member's keys in the workspace API settings.",
        ja: '個人の API キーを失効させる。管理者は、ワークスペースの API の設定で全メンバーのキーを見て失効できる。',
        url: 'https://linear.app/docs/api-and-webhooks',
      },
      {
        text: "Rotate your OAuth app's client secret and webhook signing secret under Settings > API; each has its own Rotate secret control.",
        ja: 'Settings > API で、OAuth アプリの client secret と webhook の signing secret をローテーションする。Rotate secret の操作はそれぞれ別にある。',
        url: 'https://linear.app/developers/oauth-2-0-authentication',
      },
      {
        text: "Revoke users' OAuth access and refresh tokens separately; rotating the client secret does not invalidate them.",
        ja: '利用者の OAuth のアクセストークンとリフレッシュトークンは、別に失効させる。client secret をローテーションしても無効にならない。',
        url: 'https://linear.app/developers/oauth-2-0-authentication',
      },
    ],
  },
  {
    slug: 'zapier',
    displayName: 'Zapier',
    aliases: ['Zapier'],
    domains: ['zapier.com', 'help.zapier.com', 'docs.zapier.com'],
    steps: [
      {
        text: "Delete app connections on Zapier's App Connections page, then also revoke Zapier's access or key in each connected app.",
        ja: 'Zapier の App Connections のページで接続を削除し、接続先のアプリの側でも Zapier のアクセスやキーを失効させる。',
        url: 'https://help.zapier.com/hc/en-us/articles/8496290788109-Manage-your-app-connections',
      },
      {
        text: 'Regenerate Zapier MCP connection tokens; the previous token stops working immediately for every client that uses it.',
        ja: 'Zapier MCP の接続のトークンを再生成する。前のトークンは、それを使うすべてのクライアントですぐに使えなくなる。',
        url: 'https://docs.zapier.com/mcp/overview/how-connections-work',
      },
    ],
  },
  {
    slug: 'discord',
    displayName: 'Discord',
    aliases: ['Discord Inc', 'Discord.com', 'Discord app'],
    domains: ['discord.com', 'docs.discord.com'],
    steps: [
      {
        text: 'Reset the bot token on the Bot page of the Developer Portal, then deploy the new token.',
        ja: 'Developer Portal の Bot のページで bot token をリセットし、新しいトークンを配る。',
        url: 'https://docs.discord.com/developers/quick-start/getting-started',
      },
      {
        text: 'Delete exposed webhooks and create new ones; anyone who has the webhook token can use or delete it without logging in.',
        ja: '漏れた webhook を削除し、作り直す。webhook のトークンを持つ人は、ログインせずに使ったり削除したりできる。',
        url: 'https://docs.discord.com/developers/resources/webhook',
      },
      {
        text: 'Revoke the OAuth2 tokens your app holds; revoking one ends every token of that authorization.',
        ja: 'アプリが持つ OAuth2 のトークンを失効させる。1 つを失効させると、その認可のトークンがすべて終わる。',
        url: 'https://docs.discord.com/developers/topics/oauth2',
      },
    ],
  },
  {
    slug: 'salesforce',
    displayName: 'Salesforce',
    aliases: ['Salesforce'],
    domains: ['salesforce.com', 'developer.salesforce.com'],
    steps: [
      {
        text: "Revoke OAuth refresh tokens at your My Domain's revocation endpoint; this also revokes their access tokens.",
        ja: 'My Domain の失効の endpoint で、OAuth のリフレッシュトークンを失効させる。そのアクセストークンも失効する。',
        url: 'https://developer.salesforce.com/docs/platform/mobile-sdk/guide/oauth-revoking-tokens.html',
      },
      {
        text: 'Generate and apply new consumer details for each connected app in App Manager; applying them revokes all its existing tokens.',
        ja: 'App Manager で接続アプリケーションごとに新しい consumer details を生成し、適用する。適用すると、それまでのトークンはすべて失効する。',
      },
      {
        text: 'Reset the security token of each integration user under Reset My Security Token in personal settings.',
        ja: '連携に使うユーザーごとに、個人設定の「私のセキュリティトークンのリセット」でセキュリティトークンをリセットする。',
      },
    ],
  },
  {
    slug: 'hubspot',
    displayName: 'HubSpot',
    aliases: ['HubSpot'],
    domains: ['hubspot.com', 'developers.hubspot.com'],
    steps: [
      {
        text: 'Rotate service keys with Rotate and expire now; Rotate and expire later keeps the old key working for 7 days.',
        ja: 'service key を「Rotate and expire now」でローテーションする。「Rotate and expire later」では、古いキーが 7 日使える。',
        url: 'https://developers.hubspot.com/docs/apps/developer-platform/build-apps/authentication/account-service-keys',
      },
      {
        text: 'Rotate the access token of each legacy private app, also with Rotate and expire now.',
        ja: '従来の private app ごとに、アクセストークンを同じく「Rotate and expire now」でローテーションする。',
        url: 'https://developers.hubspot.com/docs/apps/legacy-apps/private-apps/overview',
      },
      {
        text: "Rotate the client secret of your apps on the app's Auth tab; this invalidates the old secret.",
        ja: 'アプリの Auth タブで client secret をローテーションする。古い secret は無効になる。',
        url: 'https://developers.hubspot.com/docs/apps/developer-platform/build-apps/manage-apps-in-hubspot',
      },
    ],
  },
  {
    slug: 'zendesk',
    displayName: 'Zendesk',
    aliases: ['Zendesk'],
    domains: ['zendesk.com', 'support.zendesk.com', 'developer.zendesk.com'],
    steps: [
      {
        text: 'Deactivate exposed API tokens in Admin Center, which blocks them immediately, then delete them; deletion requires deactivation first.',
        ja: '漏れた API トークンを Admin Center で無効にしてから削除する。無効にした時点で使えなくなる（無効にしないと削除できない）。',
        url: 'https://support.zendesk.com/hc/en-us/articles/4408889192858-Managing-API-token-access-to-the-Zendesk-API',
      },
      {
        text: 'Revoke OAuth access tokens through the OAuth Tokens API; they are separate from API tokens.',
        ja: 'OAuth のアクセストークンを OAuth Tokens API で失効させる。API トークンとは別のもの。',
        url: 'https://developer.zendesk.com/api-reference/ticketing/oauth/oauth_tokens/',
      },
      {
        text: 'Reset the signing secret of each webhook and update your receiver at the same time.',
        ja: 'webhook ごとに signing secret をリセットし、受信側も同時に更新する。',
        url: 'https://developer.zendesk.com/documentation/webhooks/verifying/',
      },
    ],
  },
  {
    slug: 'shopify',
    displayName: 'Shopify',
    aliases: ['Shopify'],
    domains: ['shopify.com', 'shopify.dev'],
    steps: [
      {
        text: "Rotate the app's client secret in the Dev Dashboard; the old secret, and tokens issued under it, work until you revoke the old secret.",
        ja: 'Dev Dashboard でアプリの client secret をローテーションする。古い secret と、それで発行したトークンは、古い secret を失効させるまで使える。',
        url: 'https://shopify.dev/docs/apps/build/authentication-authorization/manage-credentials',
      },
      {
        text: 'Uninstall and reinstall admin-created custom apps to replace their Admin API access token, which never expires.',
        ja: '管理画面で作ったカスタムアプリは、アンインストールして入れ直し、Admin API のアクセストークンを替える。このトークンに期限は無い。',
        url: 'https://shopify.dev/docs/apps/build/authentication-authorization/legacy/admin-custom-apps',
      },
      {
        text: 'Revoke service account tokens used by Shopify CLI in CI and generate new ones.',
        ja: 'CI の Shopify CLI が使う service account のトークンを失効させ、作り直す。',
        url: 'https://shopify.dev/docs/apps/build/cli-for-apps/service-accounts',
      },
    ],
  },
  {
    slug: 'algolia',
    displayName: 'Algolia',
    aliases: ['Algolia'],
    domains: ['algolia.com', 'www.algolia.com'],
    steps: [
      {
        text: 'Delete exposed API keys in the dashboard and move your apps to new ones; this also ends every secured API key derived from them.',
        ja: '漏れた API キーをダッシュボードで削除し、アプリを新しいキーに移す。そこから作った secured API key もすべて使えなくなる。',
        url: 'https://www.algolia.com/doc/guides/security/api-keys',
      },
      {
        text: 'Revoke a leaked secured API key by deleting the main key it was generated from; it cannot be revoked by itself.',
        ja: '漏れた secured API key は、元になった main key を削除して失効させる。単独では失効できない。',
        url: 'https://www.algolia.com/doc/guides/security/api-keys',
      },
    ],
  },
];

const JA = new Map(
  BUILTIN_VENDORS.flatMap(v => v.steps.map(s => [s.text, s.ja] as const))
);

/** The Japanese of a built-in step, by its English text; undefined for a text an operator wrote or changed. */
export const builtinStepJa = (text: string): string | undefined => JA.get(text);
