/** Shared by the web client and the webhook: GitHub's numeric ids and the headers of an API call. */
import { z } from 'zod';

/** A GitHub numeric id (installation, repository, account, user): a positive safe integer. */
export const GithubIdSchema = z.number().int().positive();

export const GITHUB_API_VERSION = '2022-11-28';
export const GITHUB_USER_AGENT = 'ceviora-github-app';

/** Headers every GitHub API call carries (the authorization is added by the caller). */
export const GITHUB_HEADERS: Readonly<Record<string, string>> = {
  accept: 'application/vnd.github+json',
  'x-github-api-version': GITHUB_API_VERSION,
  'user-agent': GITHUB_USER_AGENT,
};
