# Email alerts

A search can email its workspace's owner the finds it brings. It emails none until the user turns it on in the search builder. Emails take no credits. The code is in `src/lib/server/alerts`, and the email itself in `src/lib/server/mail/finds.ts`.

## When emails come

| Setting | What arrives |
| --- | --- |
| Immediately | One email for each find, within about a minute of its score. More than 5 waiting at once, as a first run brings, come in one email. |
| Every 15 or 30 minutes, 1, 3, 6 or 12 hours | One email of the finds since the last, at whole intervals from midnight UTC, like the searches' runs. |
| Every day or week | One email of the finds since the last, at the hour the user picks in their time zone, and for a weekly one on the day they pick. |

Daily and weekly emails follow the clocks of the time zone (`schedule.ts`): an hour the clocks skip becomes the moment after the skip, and an hour they show twice counts the first time.

- **Which finds.** An email holds finds that search brought its workspace first, that reach its lowest score, came since its emails were turned on or resumed, and that the user has not opened, marked or saved. With none, no email is sent. It lists up to 25, best scores first, and links to the inbox for the rest.
- **Once.** `notification_finds` holds one row for each find and channel in a workspace, so no find is in two emails, even when several searches match it.
- **Pausing.** On the list of searches the user pauses and resumes a search's emails apart from the search. Once resumed, it emails only finds that come from then on; earlier ones it had not emailed yet stay in the inbox, also those in an email that waited to be sent again. A paused search sends no emails either; those it had waiting go out once it runs again.
- **Editing.** Changing a search keeps an email that is already due; the new schedule counts after it.

## Sending

Every minute the worker's `alert-dispatch` job takes each search whose email is due (`searches.email_next_at`), records its email in `notifications` with the finds in it, queues an `alert-email` job and moves the search to its next time, in one transaction. A search that fails is logged, the others go on, and the job then fails so the queue records it.

The `alert-email` job sends one email to the owner's confirmed address.

- An email the mail server refuses is tried again, 12 times in all over about 5 hours. An email whose job ran out of tries, for this or any other reason, is marked `failed_at` and logged at `error` by the next `alert-dispatch`.
- `attempted_at` is set just before sending. When a worker stops while sending, or the connection breaks once the message is on its way, the email may have gone out, so it is marked failed and logged at `error` rather than sent twice. If the mail server turns out to have refused it after all, its record is deleted, so its finds go in a later email.
- For a week after an email failed, the list of searches says it may not have arrived.
- An email is dropped with its record when its search was meanwhile paused, deleted or told to email nothing, or its finds were hidden.

## Links in the emails

Every email has a link that pauses its search's emails and one that unsubscribes from all of the workspace's email alerts, which the `List-Unsubscribe` header carries too. They open `/email-alerts` with the search's `email_key`, a random id, so they work without signing in. Opening the page changes nothing, since mail scanners open links; a button on it does. Each address gets 30 clicks in 15 minutes. Turning the emails on again needs a sign-in.
