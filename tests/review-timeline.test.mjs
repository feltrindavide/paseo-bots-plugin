import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("reopening a chat retries only its undelivered, latest review row", async (t) => {
  const { createReviewTimeline } = await import("../server/review-timeline.ts");
  const root = await mkdtemp(join(tmpdir(), "bot-review-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const timeline = createReviewTimeline(Promise.resolve(root));
  const sent = [];
  const origin = { id: "origin", timeline: { async append(item) {
    if (item.id === "draft" && sent.length === 0) throw new Error("offline");
    sent.push(item);
  }, async refetch() { return { entries: sent.filter((item) => typeof item === "object").map((item) => ({ item })) }; } } };
  const other = { id: "other", timeline: { async append() { assert.fail("wrong conversation"); } } };
  await timeline.publish(origin, { id: "draft", name: "Revision", state: "pending" });
  await timeline.publish(origin, { id: "draft", name: "Revision", state: "confirmed" });
  await timeline.restore(other);
  assert.deepEqual(sent, []);
  sent.push("ready");
  const restarted = createReviewTimeline(Promise.resolve(root));
  await restarted.restore(origin);
  await restarted.restore(origin);
  assert.deepEqual(sent.slice(1).map(({ id, data }) => ({ id, state: data.state })), [
    { id: "draft", state: "confirmed" },
  ]);
});

test("resolved reviews stay together at the visible queue anchor across reopening", async (t) => {
  const { createReviewTimeline } = await import("../server/review-timeline.ts");
  const root = await mkdtemp(join(tmpdir(), "bot-review-anchor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const timeline = createReviewTimeline(Promise.resolve(root));
  const items = new Map();
  const chat = { id: "origin", timeline: {
    async append(item) { items.set(item.id, item); },
    async refetch() { return { entries: [...items.values()].map((item) => ({ item })) }; },
  } };
  await timeline.publish(chat, { id: "short", name: "Short draft", state: "pending" });
  await timeline.publish(chat, { id: "long", name: "Long draft", state: "pending" });
  await timeline.publish(chat, { id: "revealed", name: "Original", state: "replaced" });
  await timeline.resolve(chat, "revealed", { id: "short", name: "Short draft", state: "confirmed", created: true });
  await timeline.resolve(chat, "revealed", { id: "long", name: "Long draft", state: "discarded" });
  items.delete("revealed");
  await createReviewTimeline(Promise.resolve(root)).restore(chat);
  assert.deepEqual(items.get("revealed").data.receipts, [
    { id: "revealed", name: "Original", state: "replaced" },
    { id: "short", name: "Short draft", state: "confirmed", created: true },
    { id: "long", name: "Long draft", state: "discarded" },
  ]);
  assert.equal(items.get("short").data.anchorId, "revealed");
  assert.equal(items.get("long").data.anchorId, "revealed");
});

test("restore looks past unrelated timeline rows and replaces a stale review", async (t) => {
  const { createReviewTimeline } = await import("../server/review-timeline.ts");
  const root = await mkdtemp(join(tmpdir(), "bot-review-stale-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reviews = createReviewTimeline(Promise.resolve(root));
  const sent = [];
  const chat = { id: "origin", timeline: {
    async append(item) { sent.push(item); },
    async refetch({ direction, cursor }) {
      if (direction === "tail") return { entries: [{ item: { ...sent[0], kind: "other" } }], hasOlder: true, startCursor: "older" };
      assert.equal(cursor, "older");
      return { entries: [{ item: { ...sent[0], data: { ...sent[0].data, state: "pending" } } }, { item: sent[1] }] };
    },
  } };
  await reviews.publish(chat, { id: "a", name: "A", state: "confirmed" });
  await reviews.publish(chat, { id: "b", name: "B", state: "pending" });
  await reviews.restore(chat);
  assert.deepEqual(sent.slice(2), [sent[0]]);
});

test("writes rebuilt receipts when the saved file is corrupt", async (t) => {
  const { createReviewTimeline } = await import("../server/review-timeline.ts");
  const root = await mkdtemp(join(tmpdir(), "bot-review-corrupt-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const timeline = createReviewTimeline(Promise.resolve(root));
  const chat = { id: "origin", timeline: {
    async append() {},
    async refetch() { return { entries: [] }; },
  } };
  const path = join(root, "review-timeline", createHash("sha256").update(chat.id).digest("hex") + ".json");
  await mkdir(join(root, "review-timeline"), { recursive: true });
  await writeFile(path, "{ invalid json");
  await timeline.publish(chat, { id: "draft", name: "Revision", state: "pending" });
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).map(({ id, state }) => ({ id, state })), [
    { id: "draft", state: "pending" },
  ]);
  await writeFile(path, "not json");
  await timeline.resolve(chat, "anchor-1", { id: "draft", name: "Revision", state: "confirmed" });
  const rows = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(rows.map(({ id, state }) => ({ id, state })), [
    { id: "anchor-1", state: "anchor" },
    { id: "draft", state: "confirmed" },
  ]);
  assert.deepEqual(rows[0].receipts, [{ id: "draft", name: "Revision", state: "confirmed" }]);
  assert.equal(rows[1].anchorId, "anchor-1");
});
