English | [日本語](./0031-notification-settings-and-external-destinations.ja.md)

# ADR-0031: Notification settings that take effect, and external destinations (Slack, webhook)

- Status: Proposed (2026-12-04). Stage 1 (PR-A: what the settings screen promises, test sends, message formats) is implemented by the change that adds this ADR. Stage 2 (PR-B: sending real notifications to Slack and webhooks through an outbox) is implemented by `feature/external-notify-outbox` (2026-12-05), switched off by default with `EXTERNAL_NOTIFY_ENABLED`. A cleanup of the old notification code follows as PR-C.
- Related: ADR-0023 (pillar 1, dependency findings), ADR-0024 (pillar 2, vendor incidents, and the rule for who receives e-mail), ADR-0026 (GitHub App)

## Background

The notification settings screen offered more than the product did. An e-mail switch that did not stop the e-mail for a confirmed vendor incident or a malicious finding; a "recipient address" and a digest that nothing read; Slack and webhook destinations that only the test button ever used. The screen showed e-mail as off for a person with no saved row while mail was sent to that person. A test send that failed answered with a bare 500, and the test e-mail was built by a separate mailer with an HTML body linking to a page that no longer exists.

The rule this ADR sets: every setting on the screen takes effect, and a setting that cannot take effect is removed from the screen. Where the product does not yet do something, the screen says so.

## Decision

### 1. Settings that take effect (stage 1)

- E-mail on / off: the e-mail of a confirmed vendor incident (ADR-0024) and of a malicious finding (ADR-0023) is not sent to a person whose saved e-mail row has `isEnabled = false`. A person with no row is "on". The preferences are read once per incident or batch (`app/lib/notifications/delivery-preferences.ts`). If they cannot be read, the mail is sent: these are security notifications and a read error must not silence them. The e-mail of a suspicious submission is sent whatever the setting says (that decision of ADR-0023 is unchanged), and the screen says so. In-app notifications are not affected by the e-mail switch.
- The default for e-mail on the screen and in `GET /api/notifications/preferences` is "on" for a person with no row. Slack and webhook stay "off".
- Removed from the screen: the alternative e-mail address (there is no confirmation flow, so it would be a way to send mail to an address nobody verified) and the digest (no job reads it). The e-mail form sends the switch only; stored `settings` of an e-mail row are kept as they are, and a later cleanup removed those keys (`email`, `digestEnabled` and `digestFrequency`) from the schema, the default settings and the redaction.
- Not honoured, and not on the screen: `severityFilter` and `schedule`. A stored value is ignored, which errs on the side of more notifications.
- Left as they are in this stage: the Slack `channel`, `username` and `iconEmoji` fields. Nothing sends them and an Incoming Webhook ignores them; they are removed in PR-C.
- SMS and in-app have no settings: no SMS is sent and nothing reads an in-app setting. The schema of both (and of e-mail) accepts only an empty object (a save that sends `phoneNumber` or any other key gets 400), and the cleanup script (`notifications:legacy-settings-cleanup`) empties the stored `settings` of every e-mail, SMS and in-app row and deletes the SMS rows of `notification_logs`, where older versions wrote the phone number.

### 2. Test sends report why they failed

A failed test answers with a closed vocabulary of codes, never with text from the other side or from an error.

| Situation               | HTTP status | Codes                                                                                                                                                     |
| ----------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A setting of the person | 400         | CHANNEL_NOT_ENABLED, DESTINATION_MISSING, CHANNEL_NOT_SUPPORTED (SMS, IN_APP), WEBHOOK_URL_IS_SLACK, TEST_EMAIL_NOT_VERIFIED, TEST_EMAIL_OWN_ADDRESS_ONLY |
| The destination         | 422         | DESTINATION_NOT_ALLOWED, DESTINATION_REJECTED, DESTINATION_RATE_LIMITED, DESTINATION_UNAVAILABLE                                                          |
| Anything else           | 500         | none (a fixed sentence)                                                                                                                                   |

- A destination's own failure is a 422 so that it is not counted as an error of ours (the error-rate objective).
- DESTINATION_NOT_ALLOWED never says why an address was refused, so a person cannot probe our network by name. The other side's status and body are not returned. `notification_logs.errorMessage` holds the code only.
- `classifySendFailure` (`app/lib/notifications/send-failure.ts`) reads what a channel throws and does not change it; callers that test for `UnsafeOutboundUrlError` or the Slack library's errors keep working.
- A webhook URL on Slack's Incoming Webhook host is refused when it is saved (WEBHOOK_URL_IS_SLACK) and again when it is sent: a webhook body is not a payload Slack accepts, so it would fail every time. The screen tells the person to use the Slack section. The security boundary for outbound URLs (`lib/security/outbound-url.ts`) is unchanged.
- The test e-mail goes through the same mailer as real e-mail, to the verified account address only.

### 3. What a message contains

Pure functions in `app/lib/notifications/outbound-message.ts`.

- The words are the in-app notification's title and body (already free of secrets, hashes and e-mail addresses). Nothing else is added: no e-mail address, name or user id. `data` holds ids only (team, project, incident).
- Slack: the top-level `text` is the title with `&`, `<` and `>` escaped, at most 150 characters, and the payload sets `mrkdwn: false` so that it is not read as mrkdwn. A header block and a section block are `plain_text` (150 and 2900 code points, cut with an ellipsis; an empty value is replaced by a fixed text). Nothing that comes from outside is put into mrkdwn (this replaces the "no mrkdwn" sentence of ADR-0024 with a stricter one: mrkdwn only for the link Ceviora builds). The link `<url|Open in Ceviora>` is added only when the application origin is valid (`validatedAppBaseUrl`, the check that invitation links already use), the path passes `isSafeNotificationLink`, and the URL contains no `|`, `<`, `>` or white space. There is no button: an Incoming Webhook has no interactivity.
- Webhook, version 1: a JSON body with `schema` (`ceviora.notification.v1`), `id`, `type`, `severity`, `title`, `text` (at most 8000 code points), `url` or null, `createdAt` and `data`. Headers: `User-Agent: Ceviora-Notify/1` and `X-Ceviora-Delivery: <id>`. It replaces the earlier body, which only the test send used.
- The links in e-mail (vendor incidents, findings, suspicious submissions) use the same validated origin. When it is unset or not a plain https origin, the mail carries no URL (the place is named in words, and the API path stands without an origin), it is still sent, and the misconfiguration is logged once per process. The path of an in-app notification does not change.
- No signature in this version: the URL is the secret. A per-destination signing secret (issue, show once, rotate) is stage 2 or later work and is reviewed by 2026-12-31.

### 4. Sending real notifications to Slack and webhooks (stage 2, PR-B)

- Recipients: the saved, enabled Slack and webhook settings of the active owners and admins of the team of the incident (the same people as the e-mail). A member's setting is not used. The incidents are the ones that already produce in-app notifications. The setting stays per user; there is no team-level destination in this ADR.
- An outbox, not a direct call: a delivery to a destination the person supplied can be slow or fail for days. The vendor delivery runs in a loop under one global lock and the finding delivery runs inside a project lock, so a slow destination must not hold either, and a failing one must not keep an incident undelivered. A row of `notification_logs` with a deterministic id is the outbox (the id comes from the incident key, the channel and the normalised URL, so two admins who saved the same URL cause one send, and a second run adds nothing). The row holds a masked recipient, the subject and a strict version-1 body; the URL is read again from the setting at send time and is never put in the row or in a job.
- A new queue and worker send the rows (concurrency 4, 10 second timeout, 6 attempts with exponential back-off). A sweep every 60 seconds expires rows older than 24 hours (FAILED) and adds the jobs of PENDING rows again, 200 at a time, up to `EXTERNAL_NOTIFY_SWEEP_MAX` rows (default 10,000) per run. A temporary failure (429, 408, 5xx, network) is retried; any other 4xx, a refused address and a webhook on Slack's host fail at once. The existing delivery paths only add rows, after their required sends and before their completion mark, and never wait for the queue. Delivery is at least once.
- A flag (`EXTERNAL_NOTIFY_ENABLED`, default off) turns it on. The schema does not change.
- Accepted trade-offs of stage 2: no check of the person's role at send time (it is judged when the row is added, so for up to about 15 minutes, or at most 24 hours, a person who has just left the admin role can still be reached); no team-level destination (an admin of several teams gets all of them at one place); no signature; a permanent failure is visible only in the worker's logs until a screen for it is designed (the counter `ceviora_external_notify_total` grows in the worker, which is not scraped; `/api/metrics` shows only the number of PENDING rows and the age of the oldest, read from the database; a gauge of FAILED and EXPIRED rows read the same way, with an alert, is required before the flag is turned on in production); several admins who saved the same URL share one row tied to the first setting, so if that admin turns the setting off or changes it before the send, the others are not reached either; the 4 concurrent sends are shared by every destination (no per-destination limit); delivery is at least once, so a destination that accepted a message but whose answer could not be read may receive it again.

## Consequences

- A person who saved e-mail as off while the screen showed it as off by default stops receiving those two e-mails when stage 1 is deployed. Before deploying, count the rows with channel EMAIL and `isEnabled` false.
- The test answer changes from 500 to 400 or 422 with a code for the cases above; its only client is the settings screen.
- In an environment where the application origin is not a valid https origin (`APP_URL` unset or not plain), the links in e-mail disappear: the mail names the place in words, and the misconfiguration is logged once per process.
- If every owner and admin of a team switched e-mail off, a malicious finding reaches that team in the app only (and in Slack once stage 2 is on).
- Rollback of stage 1 is a revert; stage 2 is switched off with its flag.

## Alternatives considered

- Call Slack and webhooks from the three existing delivery paths directly: a slow destination would hold the global vendor lock and the project lock, and a permanently failing one would keep an incident undelivered for its whole lifetime.
- Share the existing required-notification queue: it would share its attempts and its dead-letter queue with optional destinations, and a rollback would leave unknown job names failing there.
- Keep e-mail required and remove the switch: the screen would be honest, but it takes a choice from the person that the product can give.
- Send to members as well as owners and admins: each member would hold a way to take incident data out of the team.
- Only warn about a Slack URL saved as a webhook: the configuration can only fail, so it should not be savable.
- Implement the digest, the alternative address and `severityFilter` now: undefined behaviour, and the alternative address needs a confirmation flow.
