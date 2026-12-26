// 리뷰에 넘길 자료: 변경 묶음과 기준 소스에서 리뷰어가 읽을 글 하나를 만든다. 꼴과 상한은 reviewer.md에 있다.
//
// 남의 글은 모두 줄마다 앞글자를 붙여 싣는다. 앞글자 없는 줄은 코드가 쓴 것뿐이라, 글이 자료의 머리나 끝을 흉내 내도 구분된다.
import { createHash } from "node:crypto";
import type { ArchiveFile } from "../author/archive.ts";
import { applyBundle, type BundleEntry, type BundleRejection, readBundle } from "../author/bundle.ts";
import { gitBlobSha } from "../author/git-object.ts";
import { VALUE_FRAME_MAX_BYTES } from "../transport/framing.ts";
import { diffLines, type Hunk, linesOf } from "./diff.ts";
import { INSTRUCTIONS, MATERIAL_END, MATERIAL_START } from "./instructions.ts";

// 역할 프로그램의 stdin으로 가는 값 틀 하나의 상한. 지시문까지 더한 크기다.
export const MATERIAL_MAX_BYTES = VALUE_FRAME_MAX_BYTES;
export const REQUEST_MAX_CHARS = 4_000;
const RULES_FILE = "AGENTS.md";
// 바뀐 줄 하나가 자료에서 차지하는 가장 적은 바이트("+1|"와 줄바꿈).
const CHANGED_LINE_MIN_BYTES = 4;

export interface MaterialInput {
  // 아래 넷은 부른 쪽이 원 요청에서 아는 값이다. 묶음에서 읽어 넘기지 않는다.
  readonly repository: number;
  readonly base_commit: string;
  readonly base_tree: string;
  readonly bundle_digest: string;
  // 부탁한 말의 요약. 고치지 않고 싣는다.
  readonly request: string;
  // 기준 원본의 파일 전부. 작성 모델이 닿지 못한 자리에서 온 것이어야 한다.
  readonly files: readonly ArchiveFile[];
  readonly bundle: Uint8Array;
}

// too_large: 남은 자리에 다 들어가지 않는다. binary: 기준의 내용이 글이 아니다.
export type OmitReason = "too_large" | "binary";
export interface Material {
  readonly bundle_digest: string;
  readonly repository: number;
  readonly base_commit: string;
  readonly result_tree: string;
  // 지시문과 자료. 리뷰어에게 이 바이트만 준다.
  readonly bytes: Uint8Array;
  readonly digest: string;
  readonly omitted: readonly { readonly path: string; readonly reason: OmitReason }[];
  // 바뀐 파일 전부와 보여 준 덩어리.
  readonly changed: ReadonlyMap<string, readonly Hunk[]>;
}
// material_too_large: 파일의 내용을 모두 빼도 상한을 넘는다.
export type MaterialRejection = BundleRejection | "bundle_digest_mismatch" | "base_commit_mismatch" | "request_invalid" | "material_too_large";

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
// 탭은 그대로 보인다. 나머지는 화면에 보이지 않거나 줄을 나누거나 글의 방향을 바꾼다.
const HIDDEN = /[^\P{C}\t]|[\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
const escapeUnits = (text: string) => Array.from({ length: text.length }, (_, at) => `\\u${text.charCodeAt(at).toString(16).padStart(4, "0")}`).join("");
const jsonText = (text: string): string => JSON.stringify(text).replace(HIDDEN, escapeUnits);

function lineOf(prefix: string, line: string): string {
  const text = line.endsWith("\n") ? line.slice(0, -1) : line;
  return `${prefix}${text.search(HIDDEN) === -1 ? `|${text}` : jsonText(text)}\n`;
}
const quoted = (text: string): string => linesOf(text).map((line) => lineOf("", line)).join("");

function hunkText(hunk: Hunk): string {
  const range = (numbers: readonly number[]) => (numbers.length === 0 ? "없음" : `${numbers[0]}-${numbers.at(-1)}`);
  const lines = hunk.map(({ old, new: now, text }) => `${lineOf(old === null ? `+${now}` : now === null ? `-${old}` : ` ${old} ${now}`, text)}${text.endsWith("\n") ? "" : "\\ 끝 개행 없음\n"}`);
  return `@@ old ${range(hunk.flatMap((line) => line.old ?? []))} new ${range(hunk.flatMap((line) => line.new ?? []))} @@\n${lines.join("")}`;
}

function textOf(bytes: Uint8Array): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

interface Item {
  readonly path: string;
  readonly label: string;
  // 남은 바이트를 받아 본문을 낸다. 다 실을 수 없으면 까닭을 낸다.
  readonly show: (left: number) => { readonly text: string; readonly hunks: readonly Hunk[] } | OmitReason;
}

export function makeMaterial(input: MaterialInput, protect: readonly string[]): { readonly ok: true; readonly material: Material } | { readonly ok: false; readonly reason: MaterialRejection } {
  const refuse = (reason: MaterialRejection) => ({ ok: false, reason }) as const;
  const { repository, base_commit, request, files } = input;
  if (!request.isWellFormed() || request.trim() === "" || request.length > REQUEST_MAX_CHARS) return refuse("request_invalid");
  const bundle_digest = sha256(input.bundle);
  if (bundle_digest !== input.bundle_digest) return refuse("bundle_digest_mismatch");
  const read = readBundle(input.bundle, protect, repository);
  if (!read.ok) return refuse(read.reason);
  const { head, contents } = read;
  if (head.base_commit !== base_commit) return refuse("base_commit_mismatch");
  if (head.base_tree !== input.base_tree) return refuse("base_tree_mismatch");
  const applied = applyBundle(read, files.map(({ path, mode, content }) => ({ path, mode, blob: gitBlobSha(content) })));
  if (!applied.ok) return refuse(applied.reason);

  const base = new Map(files.map((file) => [file.path, file]));
  const rules = files.filter(({ path }) => isRulesFor(path, head.entries)).map(({ path, content }): Item => {
    const text = textOf(content);
    return { path, label: "rules", show: () => (text === null ? "binary" : { text: quoted(text), hunks: [] }) };
  });
  const items = [...rules, ...head.entries.map((entry) => changeItem(entry, base.get(entry.path), contents.get(entry.path)))];

  const render = (states: readonly (OmitReason | "shown")[], texts: readonly string[]): string => {
    const omitted = states.filter((state) => state !== "shown").length;
    const rows = items.map(({ label, path }, at) => `${at + 1} ${label} ${states[at] === "shown" ? "shown" : `omitted:${states[at]}`} ${jsonText(path)}\n`);
    return [
      `${INSTRUCTIONS}\n${MATERIAL_START}\nbundle_digest: ${bundle_digest}\nrepository: ${repository}\nbase_commit: ${base_commit}\nresult_tree: ${head.result_tree}\nomitted: ${omitted}\n`,
      `=== 부탁 ===\n${quoted(request)}=== PR 제목 ===\n${quoted(head.title)}=== PR 본문 ===\n${quoted(head.body)}=== 목록 ===\n`,
      ...rows, ...texts, `${MATERIAL_END}\n`,
    ].join("");
  };
  // 모두 뺀 자료가 목록의 줄이 가장 긴 자료다. 여기서 남은 자리만 본문에 쓰므로 합이 상한을 넘지 않는다.
  let left = MATERIAL_MAX_BYTES - Buffer.byteLength(render(items.map(() => "too_large"), []));
  if (left < 0) return refuse("material_too_large");

  const states: (OmitReason | "shown")[] = [];
  const texts: string[] = [];
  const changed = new Map<string, readonly Hunk[]>(head.entries.map(({ path }) => [path, []]));
  for (const [at, { path, label, show }] of items.entries()) {
    const shown = show(left);
    const text = typeof shown === "string" ? "" : `=== ${at + 1} ${label} ${jsonText(path)} ===\n${shown.text}`;
    const bytes = Buffer.byteLength(text);
    if (typeof shown === "string" || bytes > left) {
      states.push(typeof shown === "string" ? shown : "too_large");
      continue;
    }
    left -= bytes;
    states.push("shown");
    texts.push(text);
    if (changed.has(path)) changed.set(path, shown.hunks);
  }
  const bytes = new Uint8Array(Buffer.from(render(states, texts)));
  const omitted = items.flatMap(({ path }, at) => (states[at] === "shown" ? [] : [{ path, reason: states[at] as OmitReason }]));
  return { ok: true, material: { bundle_digest, repository, base_commit, result_tree: head.result_tree, bytes, digest: sha256(bytes), omitted, changed } };
}

// 규칙은 바뀐 파일이 든 폴더와 그 위의 것만 걸린다.
function isRulesFor(path: string, entries: readonly BundleEntry[]): boolean {
  if (path !== RULES_FILE && !path.endsWith(`/${RULES_FILE}`)) return false;
  const folder = path.slice(0, -RULES_FILE.length);
  return entries.some((entry) => entry.path.startsWith(folder));
}

function changeItem({ change, path, mode }: BundleEntry, before: ArchiveFile | undefined, after: Uint8Array | undefined): Item {
  const label = `${change} ${before === undefined || before.mode === mode ? mode : `${before.mode}->${mode}`}`;
  if (change === "mode_changed") return { path, label, show: () => ({ text: "내용은 그대로다.\n", hunks: [] }) };
  return {
    path,
    label,
    show(left) {
      const [old, now] = [before === undefined ? "" : textOf(before.content), after === undefined ? "" : textOf(after)];
      if (old === null || now === null) return "binary";
      const hunks = diffLines(old, now, Math.floor(left / CHANGED_LINE_MIN_BYTES));
      if (hunks === null) return "too_large";
      return { text: hunks.length === 0 ? "빈 파일이다.\n" : hunks.map(hunkText).join(""), hunks };
    },
  };
}
