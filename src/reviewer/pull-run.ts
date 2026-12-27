// 공개 PR 하나를 두 커밋으로 리뷰한다: 두 압축본에서 자료를 만들고, 비밀 검사를 지나면 리뷰어에게 한 번 보이고, 답을 검사한다.
// 받기와 트리 대조, 리뷰어 부르기는 부른 쪽(run.ts)의 것을 쓴다. 둘은 실패하면 던진다.
import type { ArchiveFile } from "../author/archive.ts";
import { oneOf } from "../reader/strict.ts";
import { SIDES } from "./instructions.ts";
import { secretGoingOut } from "./outgoing.ts";
import { makePullMaterial, type PullMaterial } from "./pull-material.ts";
import type { PullRequest } from "./pull-request.ts";
import type { PullEnding } from "./pull-result.ts";
import type { Ending } from "./result.ts";
import { checkReview, type PlaceReader, type Reviewer } from "./review.ts";

export interface PullParts {
  // 커밋 하나의 파일 전부. 트리가 다르면 던진다.
  readonly source: (commit: string, tree: string) => Promise<readonly ArchiveFile[]>;
  // 리뷰어의 마지막 답. 답이 없으면 던진다.
  readonly ask: (material: Uint8Array) => Promise<{ readonly answer: Uint8Array; readonly reviewer: Reviewer }>;
}

export async function reviewPull(request: PullRequest, { source, ask }: PullParts): Promise<Ending | PullEnding> {
  const material = await materialOf(request, source);
  if ("stage" in material) return material;
  const { answer, reviewer } = await ask(material.bytes);
  // 지적의 수는 답의 바이트 상한이 막는다. 결과에 다 싣지 못한 것은 pull-result.ts가 센다.
  const checked = checkReview(answer, material, { findingsMax: Infinity, placeOf: headPlace });
  if (!checked.ok) return { outcome: "failed", stage: "review", reason: checked.reason, reviewer };
  const { verdict, findings } = checked;
  return {
    outcome: verdict === "cannot_review" ? "failed" : "completed",
    stage: "output",
    reason: verdict === "pass" ? null : verdict,
    reviewer,
    reviewed: { change: material.bundle_digest, verdict, findings, left_out: material.left_out },
  };
}

// 두 원본의 바이트를 이 함수 안에만 둔다: 리뷰어가 도는 동안 메모리에 남지 않는다. 비밀 검사에 넘기는 내용(outgoing)은 머리의 압축본을 푼 버퍼를 가리켜,
// 하나만 쥐고 있어도 버퍼 전체가 남는다. 그래서 돌려주지 않는다.
async function materialOf(request: PullRequest, source: PullParts["source"]): Promise<Omit<PullMaterial, "outgoing"> | Ending> {
  const base = await source(request.base_commit, request.base_tree);
  const head = await source(request.head_commit, request.head_tree);
  const made = makePullMaterial(request, base, head);
  if (!made.ok) return { outcome: "failed", stage: "material", reason: made.reason };
  const { outgoing, ...material } = made.material;
  const secret = secretGoingOut("", outgoing, base);
  return secret === null ? material : { outcome: "failed", stage: "secrets", reason: secret.reason, file: secret.file, code: secret.code };
}

// 줄 댓글은 머리 쪽 차이에 있는 줄에만 달 수 있다. 처음과 끝이 보여 준 덩어리 하나에 있지 않으면 줄을 버리고 파일에 대한 지적으로 둔다.
const headPlace: PlaceReader = (raw, hunks) => {
  const { from_line, to_line } = raw;
  const isHead = oneOf(raw.side, SIDES) === "new";
  if (isHead && typeof from_line === "number" && typeof to_line === "number" && from_line <= to_line && hunks.some((hunk) => [from_line, to_line].every((at) => hunk.some((line) => line.new === at)))) return { side: "new", from_line, to_line };
  return { side: "file", from_line: null, to_line: null };
};
