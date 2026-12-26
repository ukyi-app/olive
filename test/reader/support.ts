import { createHash } from "node:crypto";
import { type Batch, type CollectedSource, makeBatch } from "../../src/reader/batch.ts";

export const BATCH_ID = "0b9f6f0e-3c1d-4a52-9a77-5d1f2c3b4a59";
export const COMMIT = "a".repeat(40);
export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
export const encode = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));

export const comment = (text: string, more: Partial<CollectedSource> = {}): CollectedSource => ({
  kind: "comment",
  place: { repository: 42, commit: COMMIT },
  sha256: sha256(text),
  fetched_at: 1_766_000_000_000,
  author: "other",
  text,
  ...more,
});

export function batchOf(texts: readonly string[], id = BATCH_ID): Batch {
  const made = makeBatch(id, texts.map((text) => comment(text)));
  if (!made.ok) throw new Error(made.reason);
  return made.batch;
}
