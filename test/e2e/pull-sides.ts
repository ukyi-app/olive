// 공개 PR 리뷰의 종단 시험이 보는 PR 하나의 두 커밋. 현관의 답(시험)과 GitHub의 압축본(가짜 역할 프로그램)이 같은 것을 말해야 해 한 곳에 둔다.
import { gitBlobSha, gitTreeSha } from "../../src/author/git-object.ts";
import { file as tarFile, folder, gz, pax, TOP } from "../author/tar.ts";
import { file } from "../reviewer/support.ts";

const RULES = file("AGENTS.md", "규칙\n");
export const SIDES = {
  base: { commit: "b".repeat(40), files: [RULES, file("src/x.ts", "하나\n둘\n셋\n")] },
  head: { commit: "e".repeat(40), files: [RULES, file("src/x.ts", "하나\n둘 고침\n셋\n")] },
} as const;
type Side = (typeof SIDES)["base" | "head"];
export const treeOf = ({ files }: Side) => gitTreeSha(files.map(({ path, mode, content }) => ({ path, mode, blob: gitBlobSha(content) })));
export const archiveOf = ({ commit, files }: Side) => gz([pax("g", ["comment", commit]), { name: `${TOP}/`, type: "5" }, tarFile(files[0].path, files[0].content), folder("src"), tarFile(files[1].path, files[1].content)]);
