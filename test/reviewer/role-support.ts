// 역할 프로그램의 시험과 측정이 함께 쓰는 부탁과 답.
import { HOMELAB_SMOKE } from "../../src/author/request.ts";
import type { MaterialInput } from "../../src/reviewer/material.ts";
import { REQUEST_FORMAT } from "../../src/reviewer/request.ts";
import { type Change, file, inputOf } from "./support.ts";

export const BASE = [file("README.md", "hello\n"), file("src/x.ts", "하나\n둘\n셋\n")];
export const CHANGES: readonly Change[] = [{ path: "README.md", to: "hello 2\n" }, { path: "src/x.ts", to: "하나\n둘 고침\n셋\n" }];
export const inputFor = (changes: readonly Change[] = CHANGES, more: { title?: string; body?: string; request?: string } = {}, base = BASE): MaterialInput => inputOf(base, changes, { ...more, repository: HOMELAB_SMOKE });

export const requestOf = ({ base_commit, base_tree, bundle_digest, request }: MaterialInput) => ({ format: REQUEST_FORMAT, kind: "self_review", repository: "ukyi-app/homelab-smoke", base_commit, base_tree, bundle_digest, request });

export const finding = (change: object = {}) => ({ path: "src/x.ts", side: "new", from_line: 2, to_line: 2, severity: "P1", title: "둘째 줄이 틀렸다", detail: "DETAIL-TEXT", fix: "FIX-TEXT", ...change });
// 공개 PR 리뷰의 답.
export const answerOf = (bundle_digest: string, verdict: string, findings: readonly object[] = []) => ({ format: "olive-review-result/v1", bundle_digest, verdict, findings });
// 자체 리뷰의 답. 반례를 적은 글은 역할 밖 어디에도 나오면 안 되므로 알아볼 수 있는 글로 둔다.
export const TRIED = "TRIED-TEXT";
export const checkedOf = (paths: readonly string[], tried: string = TRIED) => paths.map((path) => ({ path, tried }));
export const selfAnswerOf = (bundle_digest: string, verdict: string, findings: readonly object[] = [], paths: readonly string[] = CHANGES.map(({ path }) => path)) => ({ format: "olive-review-result/v2", bundle_digest, checked: checkedOf(paths), verdict, findings });
