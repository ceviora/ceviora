English | [日本語](./github-app.ja.md)

# Connect GitHub

Connect GitHub and the dashboard fills itself: Ceviora reads the lockfiles of the repositories you pick, makes a project for each, and puts compromised dependencies in the inbox. No CI change and no project token is needed.

Your server uses **a GitHub App of your own**. There is no shared one to install, and the Ceviora project gets no access to your code. It takes about 15 minutes.

## Before you start

- The server is running, and you can sign in ([The server guide](./docker.md)).
- The dependency check is on (`./ceviora setup` asks about it, or see [Turn on the dependency check](./docker.md#turn-on-the-dependency-check)). Until the first download of the advisories is done, the results are not complete.
- You are an owner or admin of a team in Ceviora. For the repositories of an organization, you are also an owner of it on GitHub.

## 1. Create the GitHub App

On GitHub, open Settings, Developer settings, GitHub Apps, New GitHub App. To connect an organization, start from the settings of that organization: a private App can be installed only on the account that owns it.

| Field                                                  | Value                                                                                                                           |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| GitHub App name                                        | Any name that is free on GitHub, up to 34 characters, for example your account name and `-dependency-check`                     |
| Homepage URL                                           | The address of your server, the `APP_URL` in `.env`                                                                             |
| Callback URL                                           | `APP_URL` and `/api/github/install/callback`, for example `https://ceviora.example.com/api/github/install/callback`. Only one   |
| Expire user authorization tokens                       | On                                                                                                                              |
| Request user authorization (OAuth) during installation | On                                                                                                                              |
| Webhook, Active                                        | On if GitHub can reach your server. Off if not: see [A server that GitHub cannot reach](#a-server-that-github-cannot-reach)     |
| Webhook URL                                            | `APP_URL` and `/api/github/webhook`                                                                                             |
| Webhook secret                                         | The output of `openssl rand -hex 32`. You need it again in step 2                                                               |
| Repository permissions                                 | Contents: Read-only. Metadata: Read-only is added by GitHub. Nothing else                                                       |
| Organization permissions                               | Members: Read-only. Ceviora only checks that the person who connects is an owner; it does not read or store the list of members |
| Subscribe to events                                    | Push                                                                                                                            |
| Where can this GitHub App be installed?                | Only on this account                                                                                                            |

On the page of the new App, note the App ID and the Client ID, press "Generate a new client secret", and then "Generate a private key". The browser downloads the key as a `.pem` file.

## 2. Give the values to the server

**The key.** Whoever has it can read the code of the repositories you connect, and the list of members of an organization. Keep it out of the cloned directory. Only the worker may read it: in the container that is the user 1001. The computer itself can have a user 1001 too, so the directory is closed to everybody but root. This is for Docker on Linux that runs as root; rootless Docker and Docker Desktop are not tested.

```sh
sudo install -d -m 700 /etc/ceviora
sudo install -o 1001 -m 400 ~/Downloads/<the downloaded file>.pem /etc/ceviora/github-app.pem
rm ~/Downloads/<the downloaded file>.pem
```

**The values.** Add them to `.env` in the cloned directory:

```sh
GITHUB_APP_ID=<App ID>
GITHUB_APP_SLUG=<the last part of the App's address, github.com/apps/...>
GITHUB_APP_CLIENT_ID=<Client ID>
GITHUB_APP_CLIENT_SECRET=<client secret>
GITHUB_APP_WEBHOOK_SECRET=<webhook secret>
GITHUB_APP_SYNC_ENABLED=true
GITHUB_APP_PRIVATE_KEY_HOST_FILE=/etc/ceviora/github-app.pem
```

Then apply them. Docker Compose gives the key to the worker, and to nothing else:

```sh
docker compose -f docker-compose.yml up -d
```

## 3. Connect

1. In Ceviora, open Settings, GitHub integration, and choose the team.
2. Press "Connect GitHub". On GitHub, choose the account, then "Only select repositories" and the ones to check, and press "Install".
3. Back in Ceviora, the account is in the list. After a few minutes, each repository has a status, and the overview shows its project.

A repository needs a lockfile in its root: `pnpm-lock.yaml`, `package-lock.json` or `yarn.lock`, and, when their ecosystems are on, `uv.lock`, `poetry.lock` or `Cargo.lock`. For any other, run [`ceviora-check`](../cli/README.md#github-actions-example) in CI. At most 50 repositories of one connected account are checked.

Ceviora stores the name of the account, your GitHub user id, the names of the repositories and of their default branches, and the names and versions of the dependencies. It does not store the lockfiles or the code. See [Privacy notes for operators](./operator-privacy.md).

## A server that GitHub cannot reach

A server on your own computer or in a private network gets no webhooks. Turn "Active" off in the App, and let the server ask GitHub instead, here every 10 minutes:

```sh
GITHUB_APP_POLL_INTERVAL_MS=600000
```

Add the line to `.env` and run the last command of step 2 again. The browser still has to reach the callback URL, and `http://localhost:33000/api/github/install/callback` works for that.

## When something does not work

| You see                                                 | Do this                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "GitHub connections are not set up in this environment" | `GITHUB_APP_SLUG`, `GITHUB_APP_CLIENT_ID` or `GITHUB_APP_CLIENT_SECRET` is missing in `.env`, or the containers were not recreated with `up -d`                                                                                                                                                                                                                             |
| The list of repositories does not come                  | Read `docker compose -f docker-compose.yml logs worker`. Usually `GITHUB_APP_PRIVATE_KEY_HOST_FILE` is not set, the owner or the mode of the key is wrong, or `GITHUB_APP_ID` is missing. `GITHUB_APP_PRIVATE_KEY_FILE` has to stay empty: it would win over the path above. After you correct it, run `docker compose -f docker-compose.yml up -d --force-recreate worker` |
| The connection ends without the account                 | Press "Connect an account that already has the App". For an organization, you have to be an owner of it on GitHub                                                                                                                                                                                                                                                           |
| A push changes nothing                                  | Only the default branch counts. On the page of the App, Advanced, Recent Deliveries shows whether the webhook arrived                                                                                                                                                                                                                                                       |
| `up` says that the bind source path does not exist      | The path in `GITHUB_APP_PRIVATE_KEY_HOST_FILE` is wrong. It has to be an absolute path                                                                                                                                                                                                                                                                                      |

If the key leaks, make a new key on the page of the App and delete the old one right after that, before you change anything on the server: GitHub does not delete the only key of an App. Check there that the webhook URL is still yours, and make a new webhook secret. Then repeat step 2. The worker keeps the key it has read, so replace its container as well:

```sh
docker compose -f docker-compose.yml up -d --force-recreate worker
```

To disconnect, uninstall the App on GitHub. 30 days later, the worker deletes the connection and the projects made from it. Keep the key and the `GITHUB_APP_*` values until then: without them, nothing is deleted. After that, empty `GITHUB_APP_PRIVATE_KEY_HOST_FILE` in `.env`, run the `up` command of step 2, and only then delete the key file.

The [runbook](./runbooks/github-app.md) has the details: the replacement of each secret, the metrics, and the check of GitHub Actions workflows on the server.
