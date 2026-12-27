# Billing

The hosted service sells a monthly plan, a lifetime plan and credit packs through Stripe. A self-hosted server sells nothing, and neither does the hosted service until Stripe's settings are there. The code is in `src/lib/server/billing`, the page is Settings, Plan and credits (`src/routes/settings/billing`), and what each product costs and holds is in `src/lib/pricing.ts`. The public page `/pricing` shows it with the credits each engine takes, and is a 404 on a server that sells nothing. Settings, Usage (`src/lib/server/usage.ts`), on every server, sets what a workspace used this calendar month (UTC) beside what its running searches are estimated to take in a whole month. It shows both for each engine and for each search, and what map, Instagram and job searches and website checks took.

## What is sold

| Product | Price | Credits | Lookup key in Stripe |
| --- | --- | --- | --- |
| Monthly plan | $13.99 a month | 2,000 for each paid month | `clientsearch_monthly` |
| Lifetime plan | $72.99 once, 1,000 places | none: it runs on the user's own keys | `clientsearch_lifetime` |
| Pack | $9.99 once | 1,500 | `clientsearch_credits_1500` |
| Pack | $31.99 once | 5,000 | `clientsearch_credits_5000` |
| Pack | $57.99 once | 10,000 | `clientsearch_credits_10000` |

- **Plan credits expire.** Each paid month starts at 2,000: what is left of the month before is taken back when the next month is paid, or a day after the month is over. That day keeps searches going while the payment is on its way. Credits a run holds when its month ends still go to that run.
- **Pack credits never expire**, and stay when the plan ends. Plan credits are spent first, then the oldest pack's.
- **Automatic top-up** is off until the user turns it on. It buys the pack the user picked when fewer credits are left than the user set, at most as many times a calendar month (UTC) as the user set. It works with and without the monthly plan.
- **The lifetime plan** moves the workspace's searches to its own provider keys, and each waits until the keys it needs are saved. It uses no credits, and those left stay unused. The monthly plan ends at once.
- **1,000 lifetime places** (`lifetime_places`). A checkout for the plan holds one while it is open, so no one pays for a place that is not there. The place is free again when the checkout runs out, the payment is refunded or the account is deleted.
- **Free accounts.** The accounts in `FREE_ACCOUNT_EMAILS` get the lifetime plan without paying and without taking a place, once they sign in with their confirmed email (`src/lib/server/billing/free.ts`). A monthly plan or automatic top-up they had ends, as when someone buys the lifetime plan.
- **With no credits left**, a workspace's searches on paid providers wait. Those on the free sources go on while its plan is paid, and wait too when it has neither a paid plan nor credits.

## Set up Stripe

1. Make a product for each plan and one for each pack, each with one price in US dollars: exactly the price above, with its lookup key. The monthly plan's recurs every month; the others are paid once. The app looks each price up when a user buys and before an automatic top-up, and refuses to sell, logged at `error` with what it found, when Stripe asks anything else.
2. Under Settings, Billing, Customer portal, turn the portal on. Let customers update their payment method, see their invoices, and cancel **at the end of the billing period**. Leave changes of plan off.
3. Under Developers, Webhooks, add an endpoint at `<ORIGIN>/api/stripe/events` with these events: `checkout.session.completed`, `checkout.session.expired`, `invoice.paid`, `customer.subscription.updated`, `customer.subscription.deleted`, `charge.refunded` and `charge.dispute.closed`.
4. Set `STRIPE_SECRET_KEY` on the web server and the worker, and the endpoint's signing secret as `STRIPE_WEBHOOK_SECRET` on the web server ([ENVIRONMENT.md](ENVIRONMENT.md#billing)). A restricted key needs to read and write Customers, Checkout Sessions, Customer portal, Subscriptions and Payment Intents, and to read Prices, Invoices, Charges, Disputes and Setup Intents.

## How a purchase goes

1. The user presses a buy button. The app records the checkout in `checkouts`, then opens it in Stripe, with the record's id as the idempotency key. A workspace has one open checkout for each product: pressing again goes back to it. It can be paid for an hour, by card.
2. The user pays on Stripe's page. Card details never reach ClientSearch: it keeps only Stripe's customer, subscription and checkout ids, how the plan stands, and its dates (`billing_accounts`).
   Before it has Stripe make a workspace's customer, the app queues a `stray-customers` job for two hours later, once Stripe's search has it for certain. The job looks for customers with the workspace's id in their metadata. One a stopped server did not record is recorded then, or removed when its workspace was deleted or has another.
3. The user comes back, Stripe's event arrives, and the worker checks every 10 minutes for checkouts still open 5 minutes after they started. Each looks the checkout up in Stripe and adds what was paid for. They can come in any order and at once: every grant in `credit_entries` names its payment in `source`, which is unique, so a payment adds its credits once.
4. The plan renews in Stripe, whose `invoice.paid` event brings each next month. Once an hour the worker also looks up in Stripe every plan whose month ended two hours ago with no new one, so a lost event, or one that failed every try, costs no one their credits.

## Automatic top-up

1. Turning it on sends the user to Stripe's page to save a card, in a checkout of its own (`checkouts.product` is `card`). The app makes that card the customer's default in Stripe and turns top-up on. A customer whose default card was not refused needs no second visit. The user can also change the default card in Stripe's customer portal.
2. Every 5 minutes the `top-ups` job looks for workspaces with top-up on and too few credits. It records the purchase in `top_ups`, then has Stripe charge the default card, marked with the record's id as `clientsearch_top_up`, and adds the credits. Stripe emails the user a receipt.
3. When Stripe's answer is lost, the next run finds the charge by its mark, so a card is charged once. Right before it charges, the worker checks again that top-up is on, credits are low and the month's most is not reached. A top-up still open when its month ends is dropped. One still being paid when the workspace gets the lifetime plan is ended.
4. A card that is refused, needs its user there, or is gone turns top-up off, and the page asks for another card. So does a refund of any payment for credits, with no new card needed, and buying the lifetime plan.

## Stripe's events

`/api/stripe/events` checks Stripe's signature, puts what the event is about in the job queue and answers. An event that is not signed, or whose signature is over 5 minutes old, gets 400 and is logged at `warn`. The worker then reads the checkout, invoice or subscription from Stripe and acts on that, never on the event's own contents, which may be late or out of order. An event sent twice is queued once. One that fails is tried 30 times, over about a day.

## Refunds

Refund a payment in full in Stripe, an automatic top-up's too, and the app takes back what it bought, once: what is left of the pack's or the month's credits (packs are used oldest first, and one never makes up for another), or the lifetime plan, whose searches go back to the app's keys and to credits. To end the monthly plan too, cancel its subscription in Stripe. A refund in part takes nothing back. While a run or reply idea holds some of the workspace's credits, the refund waits and is tried again. A payment the buyer's bank returns counts as refunded once its dispute is lost.

## Deleted accounts

Deleting an account queues an `end-billing` job in the same transaction. It closes the workspace's open checkouts, ends a top-up's charge that is not paid yet and deletes its Stripe customer, which cancels the plan at once and removes the email address and card. Stripe keeps the invoices. The job is tried 50 times, over about two days; if it still fails it is marked `failed` and logged at `error` with the customer's id, and the customer must then be deleted in Stripe by hand. A checkout or top-up paid in the moments before it was closed is logged at `error`, to be refunded.

## In the logs

| Message | Level | What to do |
| --- | --- | --- |
| `Stripe’s price for a product is missing or is not what the app says it costs` | `error` | Fix the price or its lookup key in Stripe. |
| `A workspace pays for two monthly plans: cancel one in Stripe` | `error` | Cancel and refund the newer one in Stripe. |
| `Checkout complete but not paid` | `error` | Look the checkout up in Stripe. The worker tries it again every 10 minutes. |
| `A checkout was paid before it could be closed: refund it in Stripe` | `error` | Its account was deleted, or its workspace got the lifetime plan, moments before. Refund the checkout it names. |
| `A workspace on the lifetime plan paid for credits it has no use for: refund it in Stripe` | `error` | Refund the checkout or invoice its `source` names. |
| `A top-up was paid but its credits could not be added: refund it in Stripe` | `error` | Its account was deleted meanwhile. Refund the payment it names. |
| `A top-up was charged more than once: refund its extra payments in Stripe` | `error` | Refund every payment it names under `extra`. The one under `paymentId` gave the credits, so refunding that takes them back. |
| `The charge of a top-up cannot be read, so how it went is not known` | `error` | Look the payment up in Stripe by its `clientsearch_top_up` mark. The worker tries again every 5 minutes and does not charge the card. |
| `Payments of a customer skipped: they cannot be read` | `warn` | Nothing, unless it repeats: Stripe's answers may have changed. |
| `Top-up charged without a receipt: Stripe has no email address of its customer` | `warn` | Add the address to the customer in Stripe. |
| `Top-up not paid: the card was refused or there is none` | `warn` | Nothing: the page asks the user for another card. |
| `Refund in part: what the payment bought stays` | `warn` | Refund the rest in Stripe if it should not. |
| `Month given late: Stripe’s message of it did not come or was not acted on` | `warn` | If it repeats, check the webhook endpoint in Stripe: its address, its events and its failed deliveries. |
| `Stripe customer found that no server recorded: it is recorded now, or its removal is queued` | `warn` | Nothing: a server stopped while Stripe made the customer. |
| `Stripe event refused: its signature is missing, old or wrong` | `warn` | If it repeats for real events, `STRIPE_WEBHOOK_SECRET` is not this endpoint's. |
| `Stripe event refused: the Stripe settings are missing or wrong` | `error` | Set them as `/admin/settings` says. Stripe sends the event again. |
| `Queued jobs of a kind no worker handles; they will not run` | `error` | At startup and every hour. For `stripe-event`, `stray-customers` or `end-billing`, give the worker its `STRIPE_SECRET_KEY`. |
