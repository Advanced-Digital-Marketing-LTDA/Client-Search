# Alerts

A search can tell its workspace's owner of the finds it brings, and a watched map search of its [new listings](#new-listings), by email, by notifications on their phones and computers and in Telegram. None takes credits. The code is in `src/lib/server/alerts`, and the emails themselves in `src/lib/server/mail`.

## Which finds

Every channel tells of finds that search brought its workspace first, that reach its lowest score, do not pay under its [smallest budgets](SCORING.md#budgets), came since the channel was turned on, and that the user has not opened, marked or saved. `notification_finds` holds one row for each find and channel in a workspace, so no find is in two messages on the same channel, even when several searches match it. A paused search sends nothing; what it had waiting goes out once it runs again.

A search of a client tells of nothing itself: its finds become that client's sales tasks.

## Daily sales tasks

A client (`clients`) gets a number of sales tasks a day, from 1 to 10, picked from the finds of its searches, and one message a day of them. Everything else its searches find stays in the inbox without an alert.

- **When.** At the hour the user picks for the client, in their time zone, once a day. The `alert-dispatch` job picks them (`tasks.ts`) and records the day in `client_days` and the tasks in `client_tasks`. A worker that was down for days picks those of the last day only, and logs which days it skipped. When the user moves the client to another hour or time zone, it goes on with the day after the last it had.
- **Which.** The best scores first, then the newest: finds of its running searches that reach the search's lowest score, do not pay under its smallest budgets, came in the last 7 days, and that the user has not opened, marked or saved. A find that was a task before, or that is in a message already, is not picked.
- **Too few.** With fewer finds than tasks asked for, the client's page says so, and it shows when the searches wait for credits or a key. With none, nothing is sent.
- **Channels.** "Notify me" sends one notification to each device and one Telegram message, and "Email me the day's tasks" one email. Each lists the day's tasks and is sent as below.
- **Stealth mode.** While it is on, the message also says how many ordinary interactions go before the next sales reply on the tasks' platforms ([COMMUNITIES.md](COMMUNITIES.md#stealth-mode)).
- **Its searches.** A search belongs to one client at most. Picking a client for a search turns that search's own alerts off, and deleting the client leaves its searches without alerts.

## New listings

A watched map search ([MAPS.md](MAPS.md#new-listings)) tells of the businesses its looks found new on the map. "Notify me", which is ticked for a new watch, covers the devices and Telegram (`map_watches.notify_since`), and "Email me" the emails (`email_since`).

- **When.** Once its look of the day is over, `alert-dispatch` (`watches.ts`) sends one message on each channel. With no new listing, none is sent.
- **Which.** Those listed since the channel was turned on, that did not close and that the user has not marked. A device hears of none from before the user's first device was turned on, and a chat of none from before it was connected. `notification_businesses` holds one row for each business and channel in a workspace, so none is in two messages on the same channel, even when several watches see it.
- **What.** An email lists up to 25 with their address, phone and website, a Telegram message 5, and a notification names 3, the newest first. All lead to the New listings page.
- **Off.** A message that waits is dropped when the watch was stopped or its alert turned off meanwhile, also when it was turned on again since.

They are sent as the messages of finds are, as below.

## When emails come

A search emails nothing until the user turns it on in the search builder.

| Setting | What arrives |
| --- | --- |
| Immediately | One email for each find, within about a minute of its score. More than 5 waiting at once, as a first run brings, come in one email. |
| Every 15 or 30 minutes, 1, 3, 6 or 12 hours | One email of the finds since the last, at whole intervals from midnight UTC, like the searches' runs. |
| Every day or week | One email of the finds since the last, at the hour the user picks in their time zone, and for a weekly one on the day they pick. |

Daily and weekly emails follow the clocks of the time zone (`schedule.ts`): an hour the clocks skip becomes the moment after the skip, and an hour they show twice counts the first time.

- **Length.** An email lists up to 25 finds, best scores first, and links to the inbox for the rest. With no finds, none is sent.
- **Searches that slow down.** A search that finds nothing waits longer between runs ([SEARCH.md](SEARCH.md#runs)). Its emails keep the times above.
- **Pausing.** On the list of searches the user pauses and resumes a search's emails apart from the search. Once resumed, it emails only finds that come from then on; earlier ones it had not emailed yet stay in the inbox, also those in an email that waited to be sent again.
- **Editing.** Changing a search keeps an email that is already due; the new schedule counts after it.

## Sending emails

Every minute the worker's `alert-dispatch` job takes each search whose email is due (`searches.email_next_at`), records its email in `notifications` with the finds in it, queues an `alert-email` job and moves the search to its next time, in one transaction. A search that fails is logged, the others go on, and the job then fails so the queue records it.

The `alert-email` job sends one email to the owner's confirmed address.

- An email the mail server refuses is tried again, 12 times in all over about 5 hours. An email whose job ran out of tries, for this or any other reason, is marked `failed_at` and logged at `error` by the next `alert-dispatch`.
- `attempted_at` is set just before sending. When a worker stops while sending, or the connection breaks once the message is on its way, the email may have gone out, so it is marked failed and logged at `error` rather than sent twice. If the mail server turns out to have refused it after all, its record is deleted, so its finds go in a later email.
- For a week after an email failed, the list of searches, the client's page or the New listings page says it may not have arrived.
- An email is dropped with its record when its search was meanwhile paused, deleted or told to email nothing, or its finds were hidden.

## Notifications

A new search notifies the owner's devices unless they untick "Notify me" (`searches.notify_since`). Each phone or computer is turned on once, under Settings, Notifications, with web push: the browser signs up at its maker's push service, and the page saves its address there and its keys in `push_devices`. On an iPhone or iPad this works only from the Home Screen, which the page explains.

- **Sign-in.** A device belongs to the session it was turned on in, so signing out, an expired session or a deleted account takes it out of the list. A browser that another account turns on moves to that account.
- **Push services.** The worker sends only to the services of Google, Mozilla, Microsoft and Apple (`PUSH_SERVICES`). Any other address is refused when a device is turned on.
- **When.** The `alert-dispatch` job runs every minute. A search with finds waiting sends one notification: the find itself, or how many there are and the best one. A device hears of no find from before the user's first device was turned on.
- **Sending.** One `alert-push` job for each device encrypts the notification for that browser and signs it with `PUSH_PRIVATE_KEY`. One that fails is tried 5 times in all over about 10 minutes, and logged at `error` each time. One that arrives twice shows once, by its tag. The push service keeps it for a device that is off for a day.
- **Problems.** The notifications page says when the last one to a device could not be delivered (`failed_at`), or that a browser stopped taking them (`ended_at`, once its service answers 404 or 410) and has to be turned on again.
- **On the device.** `src/service-worker` shows the notification and opens the find, or the inbox for several, when it is pressed. It stores no page.

## Telegram

A bot sends new finds to the owner's own chat with it, for the same searches that notify their devices (`searches.notify_since`). On the hosted service the app's bot sends them for every plan (`TELEGRAM_BOT_TOKEN`). On a self-hosted server each workspace saves the token of its own bot, made with @BotFather, under Settings, Provider keys.

- **Connecting.** Under Settings, Notifications, "Connect Telegram" makes a link to the bot with a code in it. It works once, for 15 minutes; only its hash is stored (`telegram_links`). The user presses Start in Telegram, which sends the bot that code, then the button on the page. The app then reads what the bot was sent, connects every private chat that sent a working code (`telegram_chats`) and keeps nothing else of it. Each user gets 30 tries in 15 minutes.
- **One reader.** Telegram gives a bot's messages to one program. A bot that has a webhook, or that another program reads, cannot connect chats; the page says so for a self-hosted bot.
- **When.** The `alert-dispatch` job runs every minute. A search with finds waiting sends one message: the find itself, or the best 5 with a link to the inbox for the rest. A chat hears of no find from before it was connected.
- **Sending.** An `alert-telegram` job sends each message as emails are sent: tried 12 times in all over about 5 hours when Telegram refuses it, and never sent again when it may have arrived.
- **Problems.** The notifications page says when the last message could not be delivered (`failed_at`), or that the chat takes no more (`ended_at`), as after its user blocked the bot. It then has to be connected again. A message that waited to be sent again when a chat was connected is dropped.

## Links in the emails

Every email has a link that pauses its search's emails, or stops its client's or its watched map search's, and one that unsubscribes from all of the workspace's email alerts, which the `List-Unsubscribe` header carries too. They open `/email-alerts` with the search's, client's or watch's `email_key`, a random id, so they work without signing in. Opening the page changes nothing, since mail scanners open links; a button on it does. Each address gets 30 clicks in 15 minutes. Turning the emails on again needs a sign-in.
