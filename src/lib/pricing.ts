/** Credits the monthly plan holds each month. The terms state them and the price: change either and LEGAL_VERSION changes too. */
export const PLAN_CREDITS = 2_000;
/** What the monthly plan costs each month. */
export const PLAN_CENTS = 1_399;

/** What the lifetime plan costs, once, and how many workspaces can have it. The terms state them too. */
export const LIFETIME_CENTS = 7_299;
export const LIFETIME_PLACES = 1_000;

/** What a workspace is told of the lifetime places: how many are left, and that its open checkout holds one. */
export function placesText(places: number, holdsPlace: boolean): string {
  const count = (value: number) => value.toLocaleString('en');
  const left = `${count(places)} of ${count(LIFETIME_PLACES)} places left.`;
  if (holdsPlace) return `Your open checkout holds a place for you. ${places > 0 ? left : 'All other places are taken.'}`;
  return places > 0 ? left : `All ${count(LIFETIME_PLACES)} places are taken.`;
}

export interface CreditPack {
  credits: number;
  cents: number;
}

/** The credit packs, smallest first. */
export const PACKS = [
  { credits: 1_500, cents: 999 },
  { credits: 5_000, cents: 3_199 },
  { credits: 10_000, cents: 5_799 }
] as const satisfies readonly CreditPack[];

const [SMALL, MEDIUM, LARGE] = PACKS;

/** The packs that hold at least the given credits for the least money, how many of each, and what they cost together. */
export function packsFor(credits: number): { packs: { pack: CreditPack; count: number }[]; cents: number } {
  const fewest = Math.floor(credits / LARGE.credits);
  // As many large packs as fit, or one more, each with up to two medium ones and small ones for what is left.
  const choices = [fewest, fewest + 1].flatMap(large =>
    [0, 1, 2].map(medium => {
      const left = Math.max(0, credits - large * LARGE.credits - medium * MEDIUM.credits);
      const counts = [Math.ceil(left / SMALL.credits), medium, large];
      return { packs: PACKS.map((pack, at) => ({ pack, count: counts[at]! })).filter(each => each.count > 0), cents: PACKS.reduce((sum, pack, at) => sum + pack.cents * counts[at]!, 0) };
    })
  );
  return choices.toSorted((one, other) => one.cents - other.cents)[0]!;
}

/** What a month of `credits` takes beyond the monthly plan: the credits over it or left in it, and the packs that cover what is over. */
export function monthlyBill(credits: number) {
  const total = Math.round(credits);
  const over = Math.max(0, total - PLAN_CREDITS);
  return { total, over, left: Math.max(0, PLAN_CREDITS - total), ...packsFor(over) };
}
