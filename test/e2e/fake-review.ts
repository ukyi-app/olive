// 자체 리뷰 프로그램 대신 도는 고정 프로그램(종단 시험용). stdin의 부탁과 작업 폴더의 묶음을 읽어 그 묶음의 영수증을 낸다. 부탁의 글이 "통과"로 시작하면
// 통과, "다른"으로 시작하면 다른 묶음의 지문을 적은 통과, "한도"로 시작하면 한 시간 뒤에 풀리는 한도, 그 밖에는 지적 하나다. 묶음 파일은 시험의 띄우기가 대리 대신 써 둔다.
// 공개 PR 리뷰의 부탁이면 실제 역할의 차례를 돌린다(fake-pull-review.ts).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readBundle } from "../../src/author/bundle.ts";
import { HOMELAB_SMOKE } from "../../src/author/request.ts";
import { withRoleUsage } from "../../src/claude/role-usage.ts";
import { canonicalJson } from "../../src/contract/v1/index.ts";
import { RECEIPT_FORMAT, RULES_REVISION } from "../../src/reviewer/instructions.ts";
import { REVIEWER } from "../../src/reviewer/model.ts";
import { readPullRequest } from "../../src/reviewer/pull-request.ts";
import { readReviewRequest } from "../../src/reviewer/request.ts";
import { resultOf } from "../../src/reviewer/result.ts";
import { sha256Hex } from "../../src/transport/artifact.ts";
import { pullReview } from "./fake-pull-review.ts";

const input = readFileSync(0);
writeFileSync(join(process.cwd(), "received-request.bin"), input);
writeFileSync(join(process.cwd(), "received-credential.txt"), process.env.OLIVE_REVIEWER_TOKEN ?? "");
if (readPullRequest(input).ok) {
  process.stdout.write(JSON.stringify(await pullReview(input, process.cwd())));
  process.exit(0);
}
const request = readReviewRequest(input);
if (!request.ok) process.exit(3);
const bundle = readFileSync(join(process.cwd(), "input.bin"));
const read = readBundle(bundle, [], HOMELAB_SMOKE, request.card_paths === "on");
if (!read.ok || sha256Hex(bundle) !== request.bundle_digest) process.exit(4);
const { repository, base_commit, result_tree } = read.head;
const other = request.request.startsWith("다른");
const pass = other || request.request.startsWith("통과");
const verdict = pass ? "pass" : "changes_requested";
const receipt = {
  format: RECEIPT_FORMAT, bundle_digest: other ? "f".repeat(64) : request.bundle_digest, repository, base_commit, result_tree, material_digest: "a".repeat(64), rules_revision: RULES_REVISION,
  tool: REVIEWER.tool, tool_version: REVIEWER.version, model: REVIEWER.model, verdict, findings: pass ? 0 : 1, serious: pass ? 0 : 1, omitted: 0, checked: read.head.entries.length, reviewed_at: 1_800_000_000_000,
} as const;
const finding = { path: "README.md", side: "new", from_line: 1, to_line: 1, severity: "P1", title: "인사말이 틀렸다", detail: "DETAIL-TEXT", fix: "FIX-TEXT" } as const;
const result = resultOf(
  request.request.startsWith("한도")
    ? { outcome: "failed", stage: "reviewer", reason: "rate_limit", code: String(Math.floor(Date.now() / 1000) + 3_600) }
    : { outcome: "completed", stage: "output", reason: pass ? null : "changes_requested", reviewed: { receipt, bytes: new Uint8Array(Buffer.from(canonicalJson(receipt))), findings: pass ? [] : [finding], paths: ["README.md"] } },
);
process.stdout.write(JSON.stringify(withRoleUsage(result, { used: 9051, responses: 1, output: 840 })));
