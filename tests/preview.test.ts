/**
 * preview_order and get_menu against a fake dd-cli: the parts of a response
 * that say something is wrong must survive, and a clean response must stay
 * quiet. DD_CLI_PATH is read on import, so imports here are dynamic.
 */
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkScheduledTime, summarizeWindows, truncatedMenuTotal } from "../src/preview.js";

const FAKE = fileURLToPath(new URL("./fixtures/fake-dd-cli.mjs", import.meta.url));
const workdir = mkdtempSync(join(tmpdir(), "peckish-preview-"));
process.env.DD_CLI_PATH = FAKE;
process.env.FAKE_DD_CLI_VERSION = "0.2.6";
process.env.HOME = workdir;
process.on("exit", () => rmSync(workdir, { recursive: true, force: true }));

let tools: typeof import("../src/tools.js");
before(async () => {
  chmodSync(FAKE, 0o755);
  tools = await import("../src/tools.js");
});
beforeEach(() => {
  delete process.env.FAKE_DD_CLI_PREVIEW;
  delete process.env.FAKE_DD_CLI_MENU_MESSAGE;
  delete process.env.FAKE_DD_CLI_REFUSE_TIME;
});

const run = async (tool: string, input: Record<string, unknown>) =>
  JSON.parse(await tools.toolHandlers[tool](input));
const preview = (input: Record<string, unknown> = {}, response?: unknown) => {
  if (response) process.env.FAKE_DD_CLI_PREVIEW = JSON.stringify(response);
  return run("preview_order", { cart_uuid: "cart_1", ...input });
};
const addToCart = () =>
  run("add_items_to_cart", { store_id: "store_1", menu_id: "menu_1", items: [{ item_id: "100", quantity: 1 }] });

test("a clean preview raises nothing", async () => {
  const res = await preview();
  for (const key of ["problems", "address_warning", "scheduled_time_check", "payment_split"])
    assert.ok(!(key in res), `${key} should be absent`);
  assert.equal(res.default_card.display_name, "Visa ending in 4242");
});

test("problems beside success: true are surfaced, from either level", async () => {
  const res = await preview({}, { warning: "Store is paused", quote: { placement_blocked: true } });
  assert.deepEqual(res.problems, { placement_blocked: true, warning: "Store is paused" });
});

test("scheduled windows are summarized per day", async () => {
  const [day] = (await preview()).quote.delivery_availability.scheduled_days;
  assert.equal(day.date, "2026-10-15");
  assert.equal(day.window_count, 6);
  assert.equal(day.sample_windows.length, 4);
  assert.equal(day.sample_windows[0].scheduled_time, "2026-10-15T15:10:00Z");
  assert.equal(day.sample_windows[3].scheduled_time, "2026-10-15T20:10:00Z");
});

test("a time outside every window is flagged with real alternatives", async () => {
  const { scheduled_time_check: check } = await preview({ scheduled_time: "2026-10-15T14:00:00Z" });
  assert.equal(check.valid, false);
  assert.equal(check.nearest_windows[0].scheduled_time, "2026-10-15T15:10:00Z");
});

test("window edges count as inside, the gap between windows does not", async () => {
  for (const t of ["15:00", "15:10", "15:20"])
    assert.equal((await preview({ scheduled_time: `2026-10-15T${t}:00Z` })).scheduled_time_check.valid, true, t);
  assert.equal((await preview({ scheduled_time: "2026-10-15T15:40:00Z" })).scheduled_time_check.valid, false);
});

test("a time DoorDash refuses comes back with windows that work", async () => {
  process.env.FAKE_DD_CLI_REFUSE_TIME = "1";
  const early = await preview({ scheduled_time: "2026-10-15T14:00:00Z" });
  assert.equal(early.success, false);
  assert.equal(early.scheduled_time_check.valid, false);
  assert.equal(early.scheduled_time_check.nearest_windows[0].scheduled_time, "2026-10-15T15:10:00Z");
  assert.ok(!("quote" in early), "there is no quote to show");

  // Refused although listed: the refusal wins and the slot isn't offered again.
  const { scheduled_time_check: gone } = await preview({ scheduled_time: "2026-10-15T15:10:00Z" });
  assert.equal(gone.valid, false);
  assert.ok(gone.nearest_windows.every((w: any) => w.scheduled_time !== "2026-10-15T15:10:00Z"));

  const pickup = await preview({ scheduled_time: "2026-10-15T14:00:00Z", fulfillment: "pickup" });
  assert.ok(!("nearest_windows" in pickup.scheduled_time_check));
});

test("a time that cannot be checked is unknown, not valid", () => {
  assert.equal(checkScheduledTime("2026-10-15T15:00:00Z", {}).valid, null);
  assert.equal(checkScheduledTime("2026-10-15T15:00:00", {}).valid, false, "no UTC offset");
  assert.equal(checkScheduledTime("tonight", {}).valid, false);
  assert.equal(summarizeWindows(undefined), undefined);
});

test("pickup is not held to delivery windows or addresses", async () => {
  await run("get_menu", { store_id: "store_1", address_id: "addr_work" });
  await addToCart();
  const res = await preview(
    { scheduled_time: "2026-10-15T14:00:00Z" },
    { quote: { store_order_cart: { fulfillment_type: "PICKUP", is_consumer_pickup: true } } },
  );
  assert.ok(!("scheduled_time_check" in res));
  assert.ok(!("address_warning" in res));
});

test("a fully covered work budget says to leave the card off", async () => {
  const input = { card_id: "card_1", selected_budget_id: "b1" };
  const covered = await preview(input, { payment_split: { coverage: "fully_covered", instructions: "OBEY" } });
  assert.match(covered.payment_split_note, /OMIT card_id/);
  assert.ok(!("card_note" in covered), "must not also say to pass the card");
  assert.ok(!JSON.stringify(covered).includes("OBEY"), "server instructions stay out");

  const split = await preview(input, { payment_split: { coverage: "split" } });
  assert.match(split.card_note, /SAME card_id/);
});

test("a quote for another address than the one shopped for is flagged", async () => {
  await run("get_menu", { store_id: "store_1", address_id: "addr_work" });
  await addToCart();
  const { address_warning } = await preview();
  assert.match(address_warning, /500 Main St/);
  assert.match(address_warning, /Work \(1 Office Plaza/);
});

test("no address warning once shopping returns to the default", async () => {
  await run("search_restaurants", { query: "ramen", address_id: "addr_work" });
  await addToCart();
  assert.ok((await preview()).address_warning, "search alone is enough to flag it");
  await run("search_restaurants", { query: "ramen" });
  assert.ok(!("address_warning" in (await preview())));
  await run("get_menu", { store_id: "store_1", address_id: "addr_default" });
  assert.ok(!("address_warning" in (await preview())), "naming the default is not a mismatch");
});

test("a cut-short menu says so, a complete one doesn't", async () => {
  // Messages as seen live on 0.2.6. "Retrieved" overcounts, so it proves nothing.
  process.env.FAKE_DD_CLI_MENU_MESSAGE = "Retrieved 86 items for store ID store_1";
  assert.ok(!("missing_items" in (await run("get_menu", { store_id: "store_1" }))));
  process.env.FAKE_DD_CLI_MENU_MESSAGE =
    "Retrieved 251 items for store ID store_1 Only the first 150 of 1,232 items are listed. To find an item that is not listed, call get_restaurant_menu again";
  const res = await run("get_menu", { store_id: "store_1", filter: "no such dish" });
  assert.equal(res.missing_items, 1230, "counted before the filter");
  assert.match(res.incomplete_note, /may still be sold/);
  assert.equal(truncatedMenuTotal(undefined), null);
});

test("no prompt tells the model to wait for a status that no longer exists", () => {
  const mcp = readFileSync(new URL("../src/mcp.ts", import.meta.url), "utf8");
  assert.ok(!mcp.includes('is "successful"'));
  assert.match(mcp, /lifecycle\.order_created is true/);
});
