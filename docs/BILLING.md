# Billing

The hosted service sells a monthly plan and credit packs through Stripe. A self-hosted server sells nothing, and refuses to start with Stripe's settings. The code is in `src/lib/server/billing`, the page is Settings, Plan and credits (`src/routes/settings/billing`), and what each product costs and holds is in `src/lib/pricing.ts`.

## What is sold

| Product | Price | Credits | Lookup key in Stripe |
| --- | --- | --- | --- |
| Monthly plan | $13.99 a month | 2,000 for each paid month | `clientsearch_monthly` |
| Pack | $9.99 once | 1,500 | `clientsearch_credits_1500` |
| Pack | $31.99 once | 5,000 | `clientsearch_credits_5000` |
| Pack | $57.99 once | 10,000 | `clientsearch_credits_10000` |

- **Plan credits expire.** Each paid month starts at 2,000: what is left of the month before is taken back when the next month is paid, or a day after the month is over. That day keeps searches going while the payment is on its way. Credits a run holds when its month ends still go to that run.
- **Pack credits never expire**, and stay when the plan ends. Plan credits are spent first.
- **With no credits left**, a workspace's searches on paid providers wait. Those on the free sources go on while its plan is paid, and wait too when it has neither a paid plan nor credits.

## Set up Stripe

1. Make a product for the plan and one for each pack, each with one price in US dollars: exactly the price above, with its lookup key. The plan's recurs every month; the packs' are paid once. The app looks each price up when a user buys, and refuses to sell, logged at `error` with what it found, when Stripe asks anything else.
2. Under Settings, Billing, Customer portal, turn the portal on. Let customers update their payment method, see their invoices, and cancel **at the end of the billing period**. Leave changes of plan off.
3. Under Developers, Webhooks, add an endpoint at `<ORIGIN>/api/stripe/events` with these events: `checkout.session.completed`, `checkout.session.expired`, `invoice.paid`, `customer.subscription.updated` and `customer.subscription.deleted`.
4. Set `STRIPE_SECRET_KEY` on the web server and the worker, and the endpoint's signing secret as `STRIPE_WEBHOOK_SECRET` on the web server ([ENVIRONMENT.md](ENVIRONMENT.md#billing)). A restricted key needs to read and write Customers, Checkout Sessions, Customer portal, and to read Prices, Subscriptions and Invoices.

## How a purchase goes

1. The user presses a buy button. The app records the checkout in `checkouts`, then opens it in Stripe, with the record's id as the idempotency key. A workspace has one open checkout for each product: pressing again goes back to it. It can be paid for an hour, by card.
2. The user pays on Stripe's page. Card details never reach ClientSearch: it keeps only Stripe's customer, subscription and checkout ids, how the plan stands, and its dates (`billing_accounts`).
   Before it has Stripe make a workspace's customer, the app queues a `stray-customers` job for two hours later, once Stripe's search has it for certain. The job looks for customers with the workspace's id in their metadata. One a stopped server did not record is recorded then, or removed when its workspace was deleted or has another.
3. The user comes back, Stripe's event arrives, and the worker checks every 10 minutes for checkouts still open 5 minutes after they started. Each looks the checkout up in Stripe and adds what was paid for. They can come in any order and at once: every grant in `credit_entries` names its payment in `source`, which is unique, so a payment adds its credits once.
4. The plan renews in Stripe, whose `invoice.paid` event brings each next month. Once an hour the worker also looks up in Stripe every plan whose month ended two hours ago with no new one, so a lost event, or one that failed every try, costs no one their credits.

## Stripe's events

`/api/stripe/events` checks Stripe's signature, puts what the event is about in the job queue and answers. An event that is not signed, or whose signature is over 5 minutes old, gets 400 and is logged at `warn`. The worker then reads the checkout, invoice or subscription from Stripe and acts on that, never on the event's own contents, which may be late or out of order. An event sent twice is queued once. One that fails is tried 30 times, over about a day.

## Deleted accounts

Deleting an account queues an `end-billing` job in the same transaction. It closes the workspace's open checkouts and deletes its Stripe customer, which cancels the plan at once and removes the email address and card. Stripe keeps the invoices. The job is tried 50 times, over about two days; if it still fails it is marked `failed` and logged at `error` with the customer's id, and the customer must then be deleted in Stripe by hand. A checkout paid in the moments before it was closed is logged at `error`, to be refunded.

## In the logs

| Message | Level | What to do |
| --- | --- | --- |
| `Stripe’s price for a product is missing or is not what the app says it costs` | `error` | Fix the price or its lookup key in Stripe. |
| `A workspace pays for two monthly plans: cancel one in Stripe` | `error` | Cancel and refund the newer one in Stripe. |
| `Checkout complete but not paid` | `error` | Look the checkout up in Stripe. The worker tries it again every 10 minutes. |
| `A deleted workspace paid for a checkout it got nothing for: refund it in Stripe` | `error` | Refund the checkout it names. |
| `Month given late: Stripe’s message of it did not come or was not acted on` | `warn` | If it repeats, check the webhook endpoint in Stripe: its address, its events and its failed deliveries. |
| `Stripe customer found that no server recorded: it is recorded now, or its removal is queued` | `warn` | Nothing: a server stopped while Stripe made the customer. |
| `Stripe event refused: its signature is missing, old or wrong` | `warn` | If it repeats for real events, `STRIPE_WEBHOOK_SECRET` is not this endpoint's. |
