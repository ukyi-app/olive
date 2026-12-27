// 리뷰어에게 넘길 글의 비밀 검사. 자료는 모델을 돌리는 회사로 나가므로 자료를 만들기 전에 본다.
// 묶음에 대한 판정은 작성 역할의 검증(src/author/verify.ts)과 같아야 한다: 거기서 통과한 묶음이 여기서만 걸리면 게시할 길이 없다. 시험이 둘을 견준다.
import type { ArchiveFile } from "../author/archive.ts";
import type { Bundle, BundleHead } from "../author/bundle.ts";
import { type FindingKind, type ScanResult, scanText, withoutInvisible } from "../secret-scan/scan.ts";
import type { ChangeEntry } from "./material.ts";

type SecretKind = FindingKind | "split_credential" | "residual";
export interface OutgoingSecret {
  readonly reason: "secret_in_request" | "secret_in_title" | "secret_in_body" | "secret_in_path" | "secret_in_file";
  readonly code: SecretKind;
  // 묶음의 entries에서 몇 번째 파일인지. 1부터 센다. 이름은 돌려주지 않는다: 모델이 지은 이름에 비밀이 있을 수 있다.
  readonly file: number | null;
}

// 묶음에서 이 검사가 보는 칸.
export interface Outgoing {
  readonly head: Pick<BundleHead, "title" | "body"> & { readonly entries: readonly ChangeEntry[] };
  readonly contents: Bundle["contents"];
}

// 기준에 이미 있던 이름과 줄은 공개된 것이라 새로 나가는 비밀이 아니다. 시험의 가짜 비밀번호나 잠금 파일의 해시가 그렇다.
export function secretGoingOut(request: string, { head, contents }: Outgoing, base: readonly ArchiveFile[]): OutgoingSecret | null {
  for (const [reason, text] of [["secret_in_request", request], ["secret_in_title", head.title], ["secret_in_body", head.body]] as const) {
    const code = kindOf(scanText(text));
    if (code !== null) return { reason, code, file: null };
  }
  for (const [at, { change, path }] of head.entries.entries()) {
    const code = change === "added" ? kindOf(scanText(path)) : null;
    if (code !== null) return { reason: "secret_in_path", code, file: at + 1 };
  }
  const suspects = head.entries.flatMap(({ path }, at) => {
    const content = contents.get(path);
    if (content === undefined) return [];
    const text = Buffer.from(content).toString("utf8");
    const result = scanText(text);
    const code = kindOf(result);
    return code === null ? [] : [{ file: at + 1, code, lines: result.verdict === "masked" ? maskedLines(text, result.text) : null }];
  });
  const fresh = new Set(suspects.flatMap(({ lines }) => lines ?? []));
  if (fresh.size > 0) for (const { content } of base) for (const line of rawLines(content)) fresh.delete(line);
  const found = suspects.find(({ lines }) => lines === null || lines.some((line) => fresh.has(line)));
  return found === undefined ? null : { reason: "secret_in_file", code: found.code, file: found.file };
}

function kindOf(result: ScanResult): SecretKind | null {
  if (result.verdict === "clean") return null;
  return result.findings[0]?.kind ?? (result.verdict === "blocked" ? result.reason : "residual");
}

// 바이트마다 글자 하나인 글의 줄. 기준은 UTF-8이 아닐 수 있고, 글자로 풀면 틀린 바이트가 진짜 U+FFFD와 같아진다.
const rawLines = (bytes: Uint8Array): readonly string[] => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1").split("\n");

// 가려서 바뀐 줄의 원문. 가린 자리가 줄바꿈을 삼켜 줄끼리 견줄 수 없으면 null이다.
function maskedLines(text: string, masked: string): readonly string[] | null {
  // 검사기는 보이지 않는 글자를 뺀 글을 가린다. 원문과 바로 견주면 그 글자만 든 줄도 바뀐 줄로 보인다.
  const [scanned, after] = [withoutInvisible(text).split("\n"), masked.split("\n")];
  if (scanned.length !== after.length) return null;
  return rawLines(Buffer.from(text)).filter((_, at) => scanned[at] !== after[at]);
}
