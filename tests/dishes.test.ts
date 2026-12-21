/** find_dish: matching, ranking, and never calling an unread menu a "no". */
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { interleave, mapLimit, matchDish, mentions, menuGaps } from "../src/dishes.js";

const FAKE = fileURLToPath(new URL("./fixtures/fake-dd-cli.mjs", import.meta.url));
const workdir = mkdtempSync(join(tmpdir(), "peckish-dish-"));
const LOG = join(workdir, "argv.log");
process.env.DD_CLI_PATH = FAKE;
process.env.FAKE_DD_CLI_LOG = LOG;
process.env.FAKE_DD_CLI_VERSION = "0.2.6";
process.env.HOME = workdir;
process.on("exit", () => rmSync(workdir, { recursive: true, force: true }));

let tools: typeof import("../src/tools.js");
let ddcli: typeof import("../src/ddcli.js");
before(async () => {
  chmodSync(FAKE, 0o755);
  tools = await import("../src/tools.js");
  ddcli = await import("../src/ddcli.js");
});
beforeEach(() => {
  writeFileSync(LOG, "");
  ddcli.invalidateDefaultAddress();
  tools.resetDishCache();
});

const calls = (command: string): string[][] =>
  readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((a) => a.includes(command));
const store = (id: string, extra = {}) => ({ store_id: id, name: `Store ${id}`, ...extra });
const item = (name: string, price: number, extra = {}) => ({ item_id: `i_${name}`, name, price, category_id: "c1", ...extra });
const menu = (items: unknown[], extra = {}) => ({ menu_id: "m", store_is_open: true, items, ...extra });
const find = async (searches: unknown, menus: unknown, input = {}) => {
  process.env.FAKE_DD_CLI_SEARCHES = JSON.stringify(searches);
  process.env.FAKE_DD_CLI_MENUS = JSON.stringify(menus);
  return JSON.parse(await tools.toolHandlers.find_dish({ dish: "shawarma", ...input }));
};

test("matching folds plurals, accents, word order and long-word spellings", () => {
  assert.ok(mentions("Chicken Shwarma Wrap", "shawarma"));
  assert.ok(mentions("Shawerma Plate", "shawarma"));
  assert.ok(mentions("Jalapeño Poppers", "jalapeno popper"));
  assert.ok(mentions("Thai Basil Pad", "pad thai"));
  assert.ok(!mentions("Ramon's Special", "ramen"), "short words must match exactly");
  assert.ok(!mentions("Champagne", "ham"), "never a substring");
  assert.ok(!mentions("Pad See Ew", "pad thai"), "every word is needed");
  assert.ok(!mentions("Anything", "  "), "an empty term matches nothing");
  assert.equal(matchDish({ name: "Mixed Plate", description: "with shawarma" }, ["shawarma"]), "description");
});

test("stores rank by their cheapest named match", async () => {
  const res = await find(
    { shawarma: [store("1"), store("2"), store("3"), store("4")] },
    {
      1: menu([item("Shawarma Plate", 20), item("Shawarma Wrap", 15)]),
      2: menu([item("Shawarma Wrap", 11), item("Cola", 2)]),
      3: menu([item("Combo", 5, { description: "includes shawarma" })]),
      4: menu([item("Shawarma Wrap", 1, { is_orderable: false })]),
    },
  );
  assert.deepEqual(res.stores.map((s: any) => s.store_id), ["2", "1", "3", "4"]);
  assert.deepEqual(res.stores[1].matches.map((m: any) => m.price), [15, 20]);
  assert.equal(res.stores[0].match_count, 1);
  assert.equal(res.stores[2].matches[0].matched_in, "description");
});

test("a store is only ruled out when its whole menu was read", async () => {
  const cut = { truncated: true, total_item_count: 232, categories: [
    { category_id: "c1", category_name: "Subs" },
    { category_id: "c2", category_name: "Dinner" },
  ] };
  const res = await find(
    { shawarma: [store("1"), store("2"), store("3"), store("4")] },
    { 1: menu([item("Falafel", 9)]), 2: menu([item("Sub", 9)], cut), 3: "fail", 4: menu([item("Shawarma", 9)], cut) },
  );
  assert.deepEqual(res.not_on_menu, ["Store 1"]);
  assert.equal(res.could_not_confirm[0].name, "Store 2");
  assert.deepEqual(res.could_not_confirm[0].unlisted_categories, ["Dinner"]);
  assert.deepEqual(res.menu_failed, ["Store 3"]);
  assert.equal(res.menus_checked, 3);
  assert.equal(res.stores[0].menu_incomplete.missing_items, 231);
});

test("extra searches widen the net without duplicates or link-outs", async () => {
  const res = await find(
    { shawarma: [store("1"), store("2")], halal: [store("2"), store("3"), store("9", { is_link_out: true })] },
    { 1: menu([]), 2: menu([]), 3: menu([item("Doner", 8)]) },
    { extra_searches: ["halal", "broken"], also_match: ["doner"] },
  );
  assert.equal(calls("menu").length, 3, "each store read once, the link-out never");
  assert.equal(res.stores[0].store_id, "3");
  assert.equal(res.searches_failed, 1, "one bad search doesn't sink the rest");
  assert.equal(calls("address").length, 1, "the default address is looked up once");
});

test("max_stores caps the menus read", async () => {
  const ids = Array.from({ length: 30 }, (_, i) => String(i));
  const menus = Object.fromEntries(ids.map((i) => [i, menu([])]));
  await find({ shawarma: ids.map((i) => store(i)) }, menus, { max_stores: 3 });
  assert.equal(calls("menu").length, 3);
  writeFileSync(LOG, "");
  tools.resetDishCache();
  await find({ shawarma: ids.map((i) => store(i)) }, menus, { max_stores: 99 });
  assert.equal(calls("menu").length, 15);
});

test("a rate limit stops the reads, and asking again finishes the job", async (t) => {
  const ids = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"];
  const searches = { shawarma: ids.map((i) => store(i)) };
  const menus: Record<string, unknown> = Object.fromEntries(ids.map((i) => [i, menu([item("Shawarma", 10)])]));
  const partial = await find(searches, { ...menus, 3: "limited" });
  assert.ok(partial.not_checked.includes("Store 3") && partial.not_checked.includes("Store 10"));
  assert.ok(!("menu_failed" in partial));
  assert.match(partial.rate_limited, /about 1 minute,/);
  assert.equal(calls("menu").filter((a) => a.includes("3")).length, 1, "never retried early");
  // The other worker may have one read in flight when the refusal arrives, but
  // every store reported as unchecked really was left alone.
  assert.equal(calls("menu").length, ids.length - partial.not_checked.length + 1);

  // Asking again during the pause answers from memory and sends nothing.
  writeFileSync(LOG, "");
  const during = await find(searches, menus);
  assert.deepEqual(during.not_checked, partial.not_checked);
  assert.equal(calls("menu").length, 0);

  const realNow = Date.now;
  Date.now = () => realNow() + 24_000;
  t.after(() => { Date.now = realNow; });
  const full = await find(searches, menus);
  assert.equal(full.stores.length, 10);
  assert.ok(!("rate_limited" in full));
  assert.equal(calls("menu").length, partial.not_checked.length, "finished menus are not read again");
});

test("retry waits follow what DoorDash asked for", () => {
  const err = (msg: string, code: any) => new ddcli.DdCliError(msg, undefined, code);
  assert.equal(ddcli.retryDelayMs(err("Retry after 4 seconds", "rate_limited")), 5000);
  assert.equal(ddcli.retryDelayMs(err("Retry after 23 seconds", "rate_limited")), null);
  assert.equal(ddcli.retryDelayMs(err("Too many requests", "rate_limited")), null);
  assert.equal(ddcli.retryDelayMs(err("timed out", "timeout")), 1500);
});

test("the dish's own search is not crowded out by cuisine searches", async () => {
  const mk = (p: string) => Array.from({ length: 6 }, (_, i) => store(`${p}${i}`));
  await find({ shawarma: mk("d"), a: mk("a"), b: mk("b"), c: mk("c") }, {}, { extra_searches: ["a", "b", "c"], max_stores: 6 }).catch(() => {});
  assert.equal(calls("menu").filter((a) => /^d\d$/.test(a[a.indexOf("--store-id") + 1])).length, 3);
});

test("total failure is an error, not an empty answer", async () => {
  await assert.rejects(find({}, {}), /search refused/);
  await assert.rejects(find({ shawarma: [store("1")] }, { 1: "fail" }), /menu refused/);
});

test("get_menu names the categories that were left out", async () => {
  process.env.FAKE_DD_CLI_MENUS = JSON.stringify({
    1: menu([item("Sub", 9)], {
      truncated: true,
      total_item_count: 3,
      store_url: "https://www.doordash.com/store/1",
      categories: [{ category_id: "c1", category_name: "Subs" }, { category_id: "c2", category_name: "Pasta" }],
    }),
  });
  const res = JSON.parse(await tools.toolHandlers.get_menu({ store_id: "1" }));
  assert.equal(res.missing_items, 2);
  assert.deepEqual(res.unlisted_categories, ["Pasta"]);
  assert.match(res.store_url, /doordash/);
  assert.equal(menuGaps({ items: [1], total_item_count: 1, truncated: false }), null);
});

test("mapLimit keeps order and its limit; interleave is fair", async () => {
  let live = 0, peak = 0;
  const out = await mapLimit([3, 1, 2], 2, async (n) => {
    peak = Math.max(peak, ++live);
    await new Promise((r) => setTimeout(r, n * 5));
    live--;
    return n;
  });
  assert.deepEqual(out.map((r) => (r as PromiseFulfilledResult<number>).value), [3, 1, 2]);
  assert.equal(peak, 2);
  assert.deepEqual(interleave([["a", "b"], ["x"]]), ["a", "x", "b"]);
});
