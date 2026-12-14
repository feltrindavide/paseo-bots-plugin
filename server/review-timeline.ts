import { createHash } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { PaseoAgentTimelineHandle } from "@getpaseo/client";
import { z } from "zod";
import { REVIEW_KIND, reviewRow, type ReviewReceipt, type ReviewRow } from "../shared/bots.ts";
import { createSerialQueue } from "./serial-queue.ts";
import { missingTimelineItems } from "./timeline.ts";
import { readJson, writeJson } from "./json-file.ts";

type Chat = { id: string; timeline: Pick<PaseoAgentTimelineHandle, "append" | "refetch"> };
const receipts = z.array(reviewRow);

export function createReviewTimeline(root: Promise<string>) {
  const serialize = createSerialQueue();

  async function file(agentId: string) {
    const id = createHash("sha256").update(agentId).digest("hex");
    return join(await root, "review-timeline", id + ".json");
  }

  const read = async (path: string) => receipts.parse(await readJson<unknown>(path, []));

  function append(chat: Chat, data: ReviewRow) {
    return chat.timeline.append({ type: "plugin", id: data.id, kind: REVIEW_KIND, version: 1, data });
  }

  async function write(chat: Chat, update: (rows: Map<string, ReviewRow>) => ReviewRow[]) {
    const path = await file(chat.id);
    const saved = await read(path).catch((error) => {
      console.warn("Could not read saved review receipts", error);
      return undefined;
    });
    const rows = new Map(saved?.map((row) => [row.id, row]));
    const changes = update(rows);
    for (const row of changes) rows.set(row.id, row);
    try {
      if (saved || changes.length > 0) await writeJson(path, [...rows.values()]);
    } catch (error) {
      console.warn("Could not save review receipt", error);
    }
    for (const row of changes) {
      try {
        await append(chat, row);
      } catch {
        await delay(250);
        await append(chat, row).catch((error) => console.warn("Review timeline update failed", error));
      }
    }
  }

  return {
    publish: (chat: Chat, data: ReviewRow) => serialize(() => write(chat, () => [data])),
    resolve: (chat: Chat, anchorId: string, receipt: ReviewReceipt) => serialize(async () => {
      let anchor!: ReviewRow;
      await write(chat, (rows) => {
        const saved = rows.get(anchorId);
        const previous = saved?.receipts ?? [];
        if (saved && !saved.anchorId && saved.state !== "anchor" && saved.state !== "pending") {
          previous.push({ id: saved.id, name: saved.name, state: saved.state,
            ...(saved.mcp && { mcp: saved.mcp }), ...(saved.created && { created: true }), ...(saved.hubAction && { hubAction: saved.hubAction }), ...(saved.eventTask && { eventTask: saved.eventTask }) });
        }
        anchor = { id: anchorId, name: "", state: "anchor",
          receipts: [...previous.filter(({ id }) => id !== receipt.id), receipt] };
        return receipt.id === anchorId ? [anchor] : [anchor, { ...receipt, anchorId }];
      });
      return anchor;
    }),
    restore: (chat: Chat) => serialize(async () => {
      const missing = await missingTimelineItems(chat.timeline, REVIEW_KIND, await read(await file(chat.id)), (saved, data) =>
        isDeepStrictEqual(saved, reviewRow.safeParse(data).data));
      for (const data of missing) await append(chat, data);
    }).catch((error) => console.warn("Could not restore review timeline", chat.id, error)),
  };
}
