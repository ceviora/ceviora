import {
  SEED_CREDENTIALS_FILE,
  readSeedCredentialFile,
} from '../../prisma/seed-credentials';

/**
 * The seeded admin's password for the e2e tests: SEED_ADMIN_PASSWORD (blank counts as unset), or the file the seed
 * keeps at the repository root (.env.seed.local, read by the seed's own reader). Nothing is generated here, and the
 * value is never printed.
 */
export function seedAdminPassword(): string {
  const fromEnv = process.env.SEED_ADMIN_PASSWORD;
  if (fromEnv !== undefined && fromEnv.trim() !== '') return fromEnv;

  const saved = readSeedCredentialFile(SEED_CREDENTIALS_FILE);
  const value = saved.SEED_ADMIN_PASSWORD;
  if (value === undefined || value === '') {
    throw new Error(
      'The seeded admin password is not available: set SEED_ADMIN_PASSWORD, or run the seed so that .env.seed.local exists'
    );
  }
  return value;
}
