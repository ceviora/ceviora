import { test, expect, type Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { PASSWORD_HASH_COST } from '@/app/lib/auth/password-cost';
import { createPrismaClient } from '@/lib/prisma-client';
import { newInvitationToken } from '@/app/lib/teams/invitation-digest';
import { waitUntilInteractive } from '../helpers/form-ready';
import { resetLoginRateLimit } from '../helpers/login-rate-limit';

// The link of the invitation email (/teams/accept-invitation?token=...): opening it changes nothing, it needs a login
// (and comes back to the link after it), shows the team to the invited account only, and the button accepts.
// The test makes its own accounts, team and invitation (and removes them), and signs in through the form.

// One worker runs both tests: they share the accounts and the team made in beforeAll
test.describe.configure({ mode: 'serial' });
test.use({ storageState: { cookies: [], origins: [] } });
test.beforeEach(async ({ context, baseURL }) => {
  // The other files sign in from the same address, and the login route allows 5 attempts in 15 minutes
  await resetLoginRateLimit();
  await context.addCookies([
    { name: 'ceviora_locale', value: 'ja', url: baseURL! },
  ]);
});

const db = createPrismaClient();
const stamp = `${Date.now()}`;
const password = `Pw-${randomBytes(12).toString('hex')}`;
const invitee = `e2e-invitee-${stamp}@example.test`;
const stranger = `e2e-stranger-${stamp}@example.test`;
const teamName = `E2E Team ${stamp}`;
const created: { userIds: string[]; teamId?: string } = { userIds: [] };
let token: string;
let invitationId: string;
let teamId: string;
let ownerId: string;

async function signIn(page: Page, email: string) {
  await page.waitForSelector('#email');
  // Sent before the page's script runs, the form would go to /login? and the way back to the invitation would be lost
  await waitUntilInteractive(page.locator('button[type="submit"]'));
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(password);
  await page.locator('button[type="submit"]').click();
}

test.beforeAll(async () => {
  const passwordHash = await bcrypt.hash(password, PASSWORD_HASH_COST);
  const make = async (email: string) => {
    const user = await db.user.create({
      data: { email, name: email, passwordHash, emailVerified: true },
    });
    created.userIds.push(user.id);
    return user.id;
  };
  ownerId = await make(`e2e-owner-${stamp}@example.test`);
  await make(invitee);
  await make(stranger);
  const team = await db.team.create({
    data: { name: teamName, slug: `e2e-team-${stamp}` },
  });
  teamId = team.id;
  created.teamId = team.id;
  await db.teamMember.create({
    data: { teamId, userId: ownerId, role: 'OWNER' },
  });
  const invitation = newInvitationToken();
  token = invitation.token;
  const row = await db.teamInvitation.create({
    data: {
      teamId,
      email: invitee,
      role: 'VIEWER',
      token: invitation.stored,
      expiresAt: new Date(Date.now() + 86_400_000),
      invitedById: ownerId,
    },
  });
  invitationId = row.id;
});

test.afterAll(async () => {
  if (created.teamId)
    await db.team.deleteMany({ where: { id: created.teamId } });
  await db.auditLog.deleteMany({ where: { userId: { in: created.userIds } } });
  await db.user.deleteMany({ where: { id: { in: created.userIds } } });
  await db.$disconnect();
});

test('a logged-out visitor is sent to the login and back; opening the link accepts nothing; the button does', async ({
  page,
}) => {
  await page.goto(`/teams/accept-invitation?token=${token}`);
  await expect(page).toHaveURL(/\/login\?next=/);
  await signIn(page, invitee);

  // back on the invitation page, which shows the team and the role to the invited account
  // the address still holds the token while the page is shown (a language switch or a reload keeps working)
  await expect(page).toHaveURL(/\/teams\/accept-invitation\?token=/);
  await expect(page.getByText(teamName).first()).toBeVisible();
  await expect(page.getByText('閲覧者')).toBeVisible();

  // a GET (also a mail scanner's) changed nothing
  expect(
    (await db.teamInvitation.findUniqueOrThrow({ where: { id: invitationId } }))
      .status
  ).toBe('PENDING');
  expect(await db.teamMember.count({ where: { teamId } })).toBe(1);

  await page.getByRole('button', { name: '招待を受ける' }).click();
  await expect(page.getByRole('status')).toContainText('参加しました');
  // the invitation is answered: the token is out of the address bar
  await expect(page).toHaveURL(/\/teams\/accept-invitation$/);
  await expect(
    page.getByRole('link', { name: 'ダッシュボードへ' })
  ).toBeVisible();

  expect(
    (await db.teamInvitation.findUniqueOrThrow({ where: { id: invitationId } }))
      .status
  ).toBe('ACCEPTED');
  expect(await db.teamMember.count({ where: { teamId } })).toBe(2);

  // the same link now says nothing about the team
  await page.goto(`/teams/accept-invitation?token=${token}`);
  await expect(page.getByText('この招待は使えません')).toBeVisible();
  await expect(page.getByText(teamName)).toHaveCount(0);
});

test('another account that holds the link sees nothing about the invitation', async ({
  page,
}) => {
  // a new invitation (the first was used by the test above)
  const fresh = newInvitationToken();
  await db.teamInvitation.create({
    data: {
      teamId,
      email: invitee,
      role: 'MEMBER',
      token: fresh.stored,
      status: 'PENDING',
      expiresAt: new Date(Date.now() + 86_400_000),
      invitedById: ownerId,
    },
  });
  await page.goto(
    `/login?next=${encodeURIComponent(`/teams/accept-invitation?token=${fresh.token}`)}`
  );
  await signIn(page, stranger);
  await expect(page).toHaveURL(/\/teams\/accept-invitation\?token=/);
  await expect(page.getByText('この招待は使えません')).toBeVisible();
  await expect(page.getByText(teamName)).toHaveCount(0);
  await expect(page.getByRole('button', { name: '招待を受ける' })).toHaveCount(
    0
  );
});
