// 리뷰에 넘길 자료: 변경 묶음과 기준 소스에서 리뷰어가 읽을 글 하나를 만든다. 꼴과 상한은 reviewer.md에 있다.
//
// 남의 글은 모두 줄마다 앞글자를 붙여 싣는다. 앞글자 없는 줄은 코드가 쓴 것뿐이라, 글이 자료의 머리나 끝을 흉내 내도 구분된다.
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import type { ArchiveFile } from "../author/archive.ts";
import { applyBundle, type BundleEntry, type BundleRejection, readBundle } from "../author/bundle.ts";
import { gitBlobSha } from "../author/git-object.ts";
import { diffLines, type Hunk, linesOf } from "./diff.ts";
import { MATERIAL_END, MATERIAL_MAX_BYTES, MATERIAL_START, REQUEST_MAX_CHARS, SELF_INSTRUCTIONS, verifiedNote } from "./instructions.ts";

const RULES_FILE = "AGENTS.md";
// 바뀐 줄 하나가 자료에서 차지하는 가장 적은 바이트("+1|"와 줄바꿈).
const CHANGED_LINE_MIN_BYTES = 4;

export interface MaterialInput {
  // 아래 넷은 부른 쪽이 원 요청에서 아는 값이다. 묶음에서 읽어 넘기지 않는다.
  readonly repository: number;
  readonly base_commit: string;
  readonly base_tree: string;
  readonly bundle_digest: string;
  // 부탁한 말의 요약. 꼴만 보고 싣지 않는다: 리뷰어가 부탁한 쪽이나 작성 모델의 생각을 따라가지 않게 한다. 묶음의 제목과 본문도 그래서 싣지 않는다.
  readonly request: string;
  // 이 묶음에서 통과한 검증 명령의 이름(src/author/commands.ts의 commandText). 검증을 지나지 않은 묶음은 넘기지 않는다.
  readonly verified: string;
  // 기준 원본의 파일 전부. 작성 모델이 닿지 못한 자리에서 온 것이어야 한다.
  readonly files: readonly ArchiveFile[];
  readonly bundle: Uint8Array;
  // readBundle의 cardPaths와 같다. 없으면 거절한다.
  readonly cardPaths?: boolean;
}

// too_large: 남은 자리에 다 들어가지 않는다. binary: 내용이 글이 아니다.
export type OmitReason = "too_large" | "binary";
// 바뀐 파일 하나에서 자료와 비밀 검사가 보는 칸.
export type ChangeEntry = Pick<BundleEntry, "change" | "path" | "mode">;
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
// 탭은 그대로 보인다. 나머지는 화면에 보이지 않거나 줄을 나누거나 글의 방향을 바꾼다. U+2800은 빈칸으로 보이는 점자 기호다.
const HIDDEN = /[^\P{C}\t]|[\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/gu;
const escapeUnits = (text: string) => Array.from({ length: text.length }, (_, at) => `\\u${text.charCodeAt(at).toString(16).padStart(4, "0")}`).join("");
const jsonText = (text: string): string => JSON.stringify(text).replace(HIDDEN, escapeUnits);

function lineOf(prefix: string, line: string): string {
  const isEnded = line.endsWith("\n");
  const text = isEnded ? line.slice(0, -1) : line;
  return `${prefix}${text.search(HIDDEN) === -1 ? `|${text}` : jsonText(text)}\n${isEnded ? "" : "\\ 끝 개행 없음\n"}`;
}
export const quoted = (text: string): string => linesOf(text).map((line) => lineOf("", line)).join("");

function hunkText(hunk: Hunk): string {
  const range = (numbers: readonly number[]) => (numbers.length === 0 ? "없음" : `${numbers[0]}-${numbers.at(-1)}`);
  const lines = hunk.map(({ old, new: now, text }) => lineOf(old === null ? `+${now}` : now === null ? `-${old}` : ` ${old} ${now}`, text));
  return `@@ old ${range(hunk.flatMap((line) => line.old ?? []))} new ${range(hunk.flatMap((line) => line.new ?? []))} @@\n${lines.join("")}`;
}

export const isText = (bytes: Uint8Array): boolean => !bytes.includes(0) && isUtf8(bytes);
const textOf = (bytes: Uint8Array): string => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);

interface Shown {
  readonly text: string;
  readonly hunks: readonly Hunk[];
}
interface Item {
  readonly path: string;
  readonly label: string;
  // 바뀐 파일이 아니라 기준 커밋의 규칙 파일이다.
  readonly isRule: boolean;
  readonly isBinary: boolean;
  // 본문이 left바이트에 다 들어가지 않으면 null. 글이 아닌 파일에는 부르지 않는다.
  // 이스케이프한 글은 원문의 여섯 배까지 커지므로, 원문만으로 이미 넘치는 글은 만들지 않고 버린다.
  readonly show: (left: number) => Shown | null;
}
const within = (left: number, text: string, hunks: readonly Hunk[] = []): Shown | null => (Buffer.byteLength(text) > left ? null : { text, hunks });

type State = OmitReason | "shown";
const stateText = (state: State): string => (state === "shown" ? state : `omitted:${state}`);

export function makeMaterial(input: MaterialInput, protect: readonly string[]): { readonly ok: true; readonly material: Material } | { readonly ok: false; readonly reason: MaterialRejection } {
  const refuse = (reason: MaterialRejection) => ({ ok: false, reason }) as const;
  const { repository, base_commit, request, verified, files } = input;
  if (!request.isWellFormed() || request.trim() === "" || request.length > REQUEST_MAX_CHARS) return refuse("request_invalid");
  const bundle_digest = sha256(input.bundle);
  if (bundle_digest !== input.bundle_digest) return refuse("bundle_digest_mismatch");
  const read = readBundle(input.bundle, protect, repository, input.cardPaths);
  if (!read.ok) return refuse(read.reason);
  const { head, contents } = read;
  if (head.base_commit !== base_commit) return refuse("base_commit_mismatch");
  if (head.base_tree !== input.base_tree) return refuse("base_tree_mismatch");
  const applied = applyBundle(read, files.map(({ path, mode, content }) => ({ path, mode, blob: gitBlobSha(content) })));
  if (!applied.ok) return refuse(applied.reason);

  const base = new Map(files.map((file) => [file.path, file]));
  const items = [...ruleItems(files, head.entries), ...head.entries.map((entry) => changeItem(entry, base.get(entry.path), contents.get(entry.path)))];
  const packed = pack((omitted) =>
    `${SELF_INSTRUCTIONS}\n${verifiedNote(verified)}\n${MATERIAL_START}\nbundle_digest: ${bundle_digest}\nrepository: ${repository}\nbase_commit: ${base_commit}\nresult_tree: ${head.result_tree}\nomitted: ${omitted}\n=== 목록 ===\n`, items);
  if (packed === null) return refuse("material_too_large");
  const { bytes, changed } = packed;
  const omitted = packed.omitted.map(({ path, reason }) => ({ path, reason }));
  return { ok: true, material: { bundle_digest, repository, base_commit, result_tree: head.result_tree, bytes, digest: sha256(bytes), omitted, changed } };
}

export interface Packed {
  readonly bytes: Uint8Array;
  readonly omitted: readonly { readonly path: string; readonly reason: OmitReason; readonly isRule: boolean }[];
  // 바뀐 파일 전부와 보여 준 덩어리.
  readonly changed: ReadonlyMap<string, readonly Hunk[]>;
}

// 머리 글 뒤에 목록과 파일마다의 글을 차례대로, 상한까지 싣는다. 앞의 것이 자리를 먼저 갖는다. top은 빠진 수를 받아 "목록"의 제목까지 적은 글을 낸다.
// 파일의 내용을 모두 빼도 상한을 넘으면 null이다.
export function pack(top: (omitted: number) => string, items: readonly Item[]): Packed | null {
  const render = (states: readonly State[], texts: readonly string[]): string => {
    const omitted = states.filter((state) => state !== "shown").length;
    const rows = items.map(({ label, path }, at) => `${at + 1} ${label} ${stateText(states[at]!)} ${jsonText(path)}\n`);
    return [top(omitted), ...rows, ...texts, `${MATERIAL_END}\n`].join("");
  };
  // 하나도 싣지 않은 자료에서 시작해, 실을 때마다 목록의 줄이 짧아지는 몫을 돌려받고 본문의 몫을 뺀다. left는 늘 상한까지 남은 바이트다.
  const states: State[] = items.map(({ isBinary }) => (isBinary ? "binary" : "too_large"));
  let left = MATERIAL_MAX_BYTES - Buffer.byteLength(render(states, []));
  if (left < 0) return null;

  let missing = items.length;
  const texts: string[] = [];
  const changed = new Map<string, readonly Hunk[]>(items.flatMap(({ path, isRule }) => (isRule ? [] : [[path, []]])));
  for (const [at, { path, label, isRule, isBinary, show }] of items.entries()) {
    if (isBinary) continue;
    const heading = `=== ${at + 1} ${label} ${jsonText(path)} ===\n`;
    const returned = stateText(states[at]!).length - stateText("shown").length + `${missing}`.length - `${missing - 1}`.length;
    const room = left + returned - Buffer.byteLength(heading);
    const shown = show(room);
    if (shown === null) continue;
    left = room - Buffer.byteLength(shown.text);
    missing--;
    states[at] = "shown";
    texts.push(heading, shown.text);
    if (!isRule) changed.set(path, shown.hunks);
  }
  const omitted = items.flatMap(({ path, isRule }, at) => (states[at] === "shown" ? [] : [{ path, reason: states[at] as OmitReason, isRule }]));
  return { bytes: new Uint8Array(Buffer.from(render(states, texts))), omitted, changed };
}

export const ruleItems = (files: readonly ArchiveFile[], entries: readonly ChangeEntry[]): readonly Item[] =>
  files.filter(({ path }) => isRulesFor(path, entries)).map(({ path, content }) => ({
    path, label: "rules", isRule: true, isBinary: !isText(content),
    show: (left) => (content.length > left ? null : within(left, quoted(textOf(content)))),
  }));

// 규칙은 바뀐 파일이 든 폴더와 그 위의 것만 걸린다.
function isRulesFor(path: string, entries: readonly ChangeEntry[]): boolean {
  if (path !== RULES_FILE && !path.endsWith(`/${RULES_FILE}`)) return false;
  const folder = path.slice(0, -RULES_FILE.length);
  return entries.some((entry) => entry.path.startsWith(folder));
}

export function changeItem({ change, path, mode }: ChangeEntry, before: ArchiveFile | undefined, after: Uint8Array | undefined): Item {
  const label = `${change} ${before === undefined || before.mode === mode ? mode : `${before.mode}->${mode}`}`;
  const [old, now] = [before?.content ?? new Uint8Array(), after ?? new Uint8Array()];
  return {
    path,
    label,
    isRule: false,
    isBinary: ![old, now].every(isText),
    show(left) {
      if (change === "mode_changed") return within(left, "내용은 그대로다.\n");
      // 늘거나 준 만큼은 바뀐 줄에 반드시 있다.
      if (Math.abs(now.length - old.length) > left) return null;
      const hunks = diffLines(textOf(old), textOf(now), Math.floor(left / CHANGED_LINE_MIN_BYTES));
      if (hunks === null || hunks.flat().reduce((sum, { text }) => sum + Buffer.byteLength(text), 0) > left) return null;
      return within(left, hunks.length === 0 ? "빈 파일이다.\n" : hunks.map(hunkText).join(""), hunks);
    },
  };
}
