# Monthly client reports

A client's report lists what the user marked done for it in a month: sales actions on finds ([SEARCH.md](SEARCH.md#the-list-of-finds)) and, apart from them, ordinary interactions on posts of its communities ([COMMUNITIES.md](COMMUNITIES.md#ordinary-posts)). Each has the day, the kind of action, the site, the group on it when the post's address names one, the post's title and link, and the link to the user's own comment or bid. Once any of it was ordinary, the report also counts both kinds for each community, against the number of ordinary interactions the user wants before each sales reply there.

- **When.** The worker's `client-reports` job runs every 10 minutes and makes the report of each month that is over where the client is (`makeReports()` in `src/lib/server/reports.ts`). A worker that was down makes those it missed. A month in which nothing was done for a client gets none.
- **Final.** `client_reports` holds one row for each client and month. From then on, what was done for that client in that month can be neither changed nor undone, and nothing can be added to it, for as long as the client is there. Once the client is deleted its reports are gone, and what was done can be changed or undone again. The report is read from `actions` each time it is shown. It keeps the name the client had when it was made (`client_name`), so a client renamed later is not renamed in reports already sent, and the numbers of ordinary interactions the user wanted then (`ratios`), which are null in a report from before they were kept. The app works out where a client's month ends, not the database, which does not know every time zone by the name the app does. Before that, the client's page shows the month so far.
- **Downloads.** `/app/clients/<id>/reports/<month>/csv` and `/pdf` (`src/lib/server/report-files.ts`). The CSV lists the actions alone, without the counts for each community; its Kind column says Sales or Ordinary. In it, a cell that a spreadsheet would run as a formula starts with an apostrophe. The PDF is set in Noto Sans, which has Latin, Greek and Cyrillic letters; one in another script shows as an empty box, next to a link that still works.
- **Sharing.** The user can make a link to a final report. It opens `/reports?token=<key>` without signing in and shows the client's name, the month and the list. Turning it off clears `client_reports.share_key`, so the link never works again; the next one is new. The key is in the query, which the logs leave out, also those of browser errors. The page is never cached, and `robots.txt` lets search engines read it, since only then do they see its `noindex`.
- **How long.** Reports and their links go with the client or the account. What was done stays on its find when only the client is deleted.

## Log messages

- `One item of a job failed; the others go on` (`error`), with `make the reports of a client`: that client's reports are made on a later run.
- `Client report made` (`debug`): one for each, with its client and month.
- `Report not shown` and `Shared report not shown` (`warn`), with why. A shared link's key is never logged.
- `Report not shared: it is not there, or its month is not over` (`warn`).
- `Not marked done` and `Not undone` (`warn`), with why: `final` for one in a final report.
