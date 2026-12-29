English | [日本語](./README.ja.md)

# Ceviora E2E Tests

End-to-end tests for the Ceviora dashboard, written with Playwright.

## What is covered

- Sign-in, sign-out and the signed-in session (`e2e/tests/auth.spec.ts`, `simple-login.spec.ts`)
- Smoke checks: the application loads, the sign-in screen is reachable (`smoke.spec.ts`, `basic-connectivity.spec.ts`)
- The dashboard header (`dashboard-header.spec.ts`)
- The overview: the counts and the next step of each project (`overview-projects.spec.ts`)
- The project screen: findings (`project-findings.spec.ts`) and the scrolling of the workflow findings
  (`project-workflow-scroll.spec.ts`)
- The accessibility checks a script can make, on every screen (`a11y.spec.ts`)
- The invitation link (`invitation-accept.spec.ts`)
- The GitHub App connection screen and the workflow check screens (`github-connection.spec.ts`, `github-workflow.spec.ts`)

There are no visual regression snapshots and no performance tests in this suite. Performance is checked with k6 (`k6/`).

## Quick Start

### Prerequisites

- Node.js (the version in `.nvmrc`) and pnpm 10
- A running Ceviora application on port 33000 (`pnpm dev`)
- The sample data of `pnpm db:seed`: every run first signs in as `admin@ceviora.local`
- PostgreSQL, and a throwaway Redis instead of the development one: the sign-in tests reset the login limit in it. Start
  the application with that Redis, and set `E2E_REDIS_URL` to the same value as its `REDIS_URL` (an address of this
  machine; the ports of the compose files are refused)
- For the accessibility checks (`a11y.spec.ts`): the signed-in account is a SUPER_ADMIN and its team has at least
  one project. The seed gives neither: its `admin@ceviora.local` is an `ADMIN` (raise it with `pnpm user:role`, see
  `docs/development.md`), and it creates no project (add one on the Projects screen)

### Installation

```bash
# Install dependencies
pnpm install

# Install Playwright browsers
pnpm exec playwright install
```

### Running Tests

```bash
# Run all tests
pnpm test:e2e

# Run tests with UI mode
pnpm test:e2e:ui

# Run tests in debug mode
pnpm test:e2e:debug

# Run one browser
pnpm test:e2e:chrome
pnpm test:e2e:firefox
pnpm test:e2e:webkit

# Run the mobile projects
pnpm test:e2e:mobile

# View the test report
pnpm test:e2e:show-report
```

## Test Structure

```
e2e/
├── fixtures/           # Test data
│   └── test-data.ts
├── helpers/            # Login rate limit reset, seed password, form readiness, accessibility checks
├── pages/              # Page Object Models
│   ├── base.page.ts
│   ├── dashboard.page.ts
│   └── login.page.ts
├── setup/              # Authentication setup (saves the signed-in state)
│   └── auth.setup.ts
├── tests/              # Test specifications (*.spec.ts)
└── utils/              # Test utilities
    └── test-helpers.ts
```

## Configuration

### Environment Variables

```bash
E2E_BASE_URL=http://localhost:33000  # Application URL
E2E_REDIS_URL=redis://127.0.0.1:<port>  # Redis of the server under test (same value as the server's REDIS_URL)
CI=true                               # CI environment flag
```

Login rate limit: specs that sign in more than 5 times in 15 minutes reset the login route's counters
(`e2e/helpers/login-rate-limit.ts`). Start the server with `REDIS_URL` set (otherwise the counters live in the server's
memory and cannot be reset), and set `E2E_REDIS_URL` to the same value as the server's `REDIS_URL`. Only `E2E_REDIS_URL` is
read (`.env` is loaded by Playwright and its `REDIS_URL` is the always-on development Redis), there is no default, and the
development Redis (6379 + `BASE_PORT_OFFSET`, 36379 by default, and the `REDIS_PORT` of `.env`, `.env.local`, `.env.development` and `.env.development.local`; a `REDIS_PORT` exported by the shell is not read, so a runner may export its own throwaway port there) is refused, and so is any host other than `127.0.0.1`, `::1` and `localhost`. The URL
must be `redis(s)://host[:port][/db]` with no query string.
The Redis ports published by the compose files (36379 for development, 36382 for the pilot, 46379 for the production-like
setup) are refused as well.

### Playwright Configuration (`playwright.config.ts`)

- Projects: a setup project, then Chromium, Firefox, WebKit, Mobile Chrome and Mobile Safari
- Tests run in parallel; two retries on CI
- A screenshot and a video are kept for failed tests; a trace is kept only on the first retry (where retries are on, such as CI)
- Test timeout 30 seconds, whole run 10 minutes
- HTML, JUnit and JSON reporters

## Writing New Tests

### Page Object Model Example

```typescript
export class NewPage extends BasePage {
  readonly element: Locator;

  constructor(page: Page) {
    super(page);
    this.element = page.getByTestId('element');
  }

  async performAction() {
    await this.element.click();
  }
}
```

### Test Example

```typescript
test('new feature test', async ({ page }) => {
  const newPage = new NewPage(page);
  await newPage.goto();
  await newPage.performAction();
  await expect(page).toHaveURL('/expected-url');
});
```

## Debugging

### Debug Single Test

```bash
PWDEBUG=1 pnpm test:e2e path/to/test.spec.ts
```

### View Trace

```bash
pnpm exec playwright show-trace trace.zip
```

### Codegen Tool

```bash
pnpm test:e2e:codegen
```

## Best Practices

1. **Use Page Objects**: Keep selectors in page classes
2. **Data Isolation**: Clean up test data after each test
3. **Explicit Waits**: Use proper wait conditions
4. **Meaningful Names**: Clear test and variable names
5. **Atomic Tests**: Each test should be independent

## Troubleshooting

### Common Issues

1. **Connection Failed**
   - Ensure the application is running
   - Check port 33000 is accessible

2. **Timeout Errors**
   - Increase timeout in specific tests
   - Check network conditions
   - Verify selectors are correct

3. **Database Connection**
   - Ensure PostgreSQL is running on port 35433
   - Check DATABASE_URL in environment

## Support

- Check test logs in `test-results/`
- View the HTML report: `pnpm test:e2e:show-report`
