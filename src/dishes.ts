/**
 * Finding one dish across several menus. Pure functions.
 *
 * DoorDash's restaurant search matches cuisine and store names, not menus: a
 * search for "shawarma" returns places that don't sell it. So find_dish reads
 * the menus and matches items itself.
 */
import { truncatedMenuTotal } from "./preview.js";

type Obj = Record<string, any>;

/** Lowercase words, accents and punctuation dropped, plurals folded. */
function words(text: unknown): string[] {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w));
}

/** True when one insertion, deletion or substitution turns `a` into `b`. */
function oneEditApart(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const [ra, rb] = [a.slice(i), b.slice(i)];
  return ra.slice(1) === rb.slice(1) || ra.slice(1) === rb || ra === rb.slice(1);
}

/**
 * Long words tolerate one typo, because menus spell borrowed words freely
 * (shawarma, shwarma, shawerma). Short ones don't: "ramen" is not "ramon".
 */
const sameWord = (a: string, b: string): boolean =>
  a === b || (a.length >= 7 && b.length >= 7 && oneEditApart(a, b));

/** Every word of the term appears in the text, in any order. */
export function mentions(text: unknown, term: string): boolean {
  const have = words(text);
  const want = words(term);
  return want.length > 0 && want.every((w) => have.some((h) => sameWord(w, h)));
}

export type DishMatch = "name" | "description";

/** Where an item mentions any of the terms; the name is the stronger signal. */
export function matchDish(item: Obj, terms: string[]): DishMatch | null {
  if (terms.some((t) => mentions(item.name, t))) return "name";
  if (terms.some((t) => mentions(item.description, t))) return "description";
  return null;
}

/**
 * What a menu response left out, or null when it is complete.
 *
 * DoorDash sends at most 150 items, and dd-cli 0.2.6 has no way to ask for the
 * rest. The category list still arrives whole, so the categories with no items
 * at all can be named.
 */
export function menuGaps(menu: Obj): { missing_items: number; unlisted_categories: string[] } | null {
  const listed = Array.isArray(menu.items) ? menu.items : [];
  // `truncated` / `total_item_count` as seen live 2026-12-21; the message text
  // is the fallback for responses without them.
  const total =
    typeof menu.total_item_count === "number"
      ? menu.total_item_count
      : truncatedMenuTotal(menu.message);
  const missing = total != null && total > listed.length ? total - listed.length : 0;
  if (!missing && menu.truncated !== true) return null;
  const seen = new Set(listed.map((it: Obj) => String(it.category_id ?? it.category_name)));
  const names = (Array.isArray(menu.categories) ? menu.categories : [])
    .filter((c: Obj) => c?.category_name && !seen.has(String(c.category_id ?? c.category_name)))
    .map((c: Obj) => String(c.category_name));
  return { missing_items: missing, unlisted_categories: [...new Set<string>(names)] };
}

/** Run `fn` over `items`, at most `limit` at a time, keeping order. */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const out: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        out[i] = { status: "fulfilled", value: await fn(items[i]) };
      } catch (reason) {
        out[i] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** First of each list, then second of each, … so no one search crowds the rest out. */
export function interleave<T>(lists: T[][]): T[] {
  const out: T[] = [];
  for (let i = 0; i < Math.max(0, ...lists.map((l) => l.length)); i++)
    for (const l of lists) if (i < l.length) out.push(l[i]);
  return out;
}
