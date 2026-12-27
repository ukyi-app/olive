// 공개 PR 리뷰의 자료: 두 커밋의 파일에서 바뀐 것을 찾아 리뷰어가 읽을 글 하나를 만든다. 지시문, 줄의 꼴, 상한은 자체 리뷰의 것(material.ts)이다.
import type { ArchiveFile } from "../author/archive.ts";
import { limits } from "../contract/v1/index.ts";
import { INSTRUCTIONS, MATERIAL_START, PULL_REQUEST_NOTE } from "./instructions.ts";
import { type ChangeEntry, changeItem, isText, type Material, pack, quoted, ruleItems } from "./material.ts";
import type { Outgoing } from "./outgoing.ts";
import { changeDigest, type PullRequest } from "./pull-request.ts";

// 견줄 새 내용의 합계. 줄을 맞추고 비밀을 찾는 메모리가 내용만큼 늘어, 자체 리뷰의 묶음 하나가 담을 수 있는 크기까지만 받는다.
const CONTENTS_MAX_BYTES = limits.REVIEW_BUNDLE_MAX_BYTES;

export interface PullMaterial extends Pick<Material, "bundle_digest" | "bytes" | "omitted" | "changed"> {
  // 보여 주지 못한 것의 수. binary는 바뀐 이진 파일이고, rules는 기준 커밋의 규칙 파일이다.
  readonly left_out: { readonly binary: number; readonly rules: number };
  // 비밀 검사에 넘길 것. 자료에 싣지 않는 이진 파일의 내용은 없다.
  readonly outgoing: Outgoing;
}
// material_too_large: 바뀐 글 파일을 모두 싣지 못하거나, 견줄 새 내용이 상한을 넘는다.
export type PullMaterialRejection = "nothing_changed" | "material_too_large";

export function makePullMaterial(request: PullRequest, base: readonly ArchiveFile[], head: readonly ArchiveFile[]): { readonly ok: true; readonly material: PullMaterial } | { readonly ok: false; readonly reason: PullMaterialRejection } {
  const [before, after] = [byPath(base), byPath(head)];
  const entries = entriesOf(before, after);
  if (entries.length === 0) return { ok: false, reason: "nothing_changed" };
  const contents = new Map(entries.flatMap(({ change, path }) => {
    const content = change === "added" || change === "modified" ? after.get(path)!.content : null;
    return content !== null && isText(content) ? [[path, content] as const] : [];
  }));
  if (contents.values().reduce((sum, { length }) => sum + length, 0) > CONTENTS_MAX_BYTES) return { ok: false, reason: "material_too_large" };
  const bundle_digest = changeDigest(request);
  // 바뀐 파일이 규칙보다 먼저 자리를 갖는다. 규칙이 긴 저장소에서도 변경은 리뷰할 수 있어야 한다.
  const items = [...entries.map((entry) => changeItem(entry, before.get(entry.path), after.get(entry.path)?.content)), ...ruleItems(base, entries)];
  const packed = pack((omitted) => [
    `${INSTRUCTIONS}\n${MATERIAL_START}\nbundle_digest: ${bundle_digest}\nrepository: ${request.repository_id}\nbase_commit: ${request.base_commit}\nhead_commit: ${request.head_commit}\nresult_tree: ${request.head_tree}\nomitted: ${omitted}\n`,
    `=== 부탁 ===\n${quoted(PULL_REQUEST_NOTE)}=== 목록 ===\n`,
  ].join(""), items);
  if (packed === null || packed.omitted.some(({ reason, isRule }) => reason === "too_large" && !isRule)) return { ok: false, reason: "material_too_large" };
  const { bytes, omitted, changed } = packed;
  const rules = omitted.filter(({ isRule }) => isRule).length;
  return { ok: true, material: { bundle_digest, bytes, omitted, changed, left_out: { binary: omitted.length - rules, rules }, outgoing: { head: { title: "", body: "", entries }, contents } } };
}

type Files = ReadonlyMap<string, ArchiveFile>;
const byPath = (files: readonly ArchiveFile[]): Files => new Map(files.map((file) => [file.path, file]));

// 경로의 바이트 차례다. 옮긴 파일은 지운 것과 더한 것 둘이다.
function entriesOf(before: Files, after: Files): readonly ChangeEntry[] {
  const paths = [...new Set([...before.keys(), ...after.keys()])];
  const entries = paths.flatMap((path): ChangeEntry[] => {
    const [old, now] = [before.get(path), after.get(path)];
    if (old === undefined) return [{ change: "added", path, mode: now!.mode }];
    if (now === undefined) return [{ change: "deleted", path, mode: old.mode }];
    if (Buffer.compare(old.content, now.content) !== 0) return [{ change: "modified", path, mode: now.mode }];
    return old.mode === now.mode ? [] : [{ change: "mode_changed", path, mode: now.mode }];
  });
  return entries.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
}
