import { CODEX_VERSION } from "../../src/reviewer/codex-config.ts";
import { readText } from "../files.ts";

const BUN_TEXT = `images/licenses/bun-${(await readText(".bun-version")).trim()}/LICENSE.md`;
export const CODEX_TEXTS = ["LICENSE", "NOTICE"].map((name) => `images/licenses/codex-${CODEX_VERSION}/${name}`);

// 이미지에 넣으려고 저장소에 둔 라이선스 글과 그 sha256. 공식 저장소의 그 판 태그에 있는 파일과 바이트까지 같다.
// 경로에 지금 쓰는 판이 들어가므로, 판을 올리면 새 태그의 글을 받아 새 폴더에 두고 다시 재기 전까지 test/pins.test.ts가 실패한다.
export const LICENSE_TEXTS: Readonly<Record<string, string>> = {
  [BUN_TEXT]: "362fe32c954ec829240bd7429c53d705eef08c6bfa45ffc2d02005f857cba4dd",
  [CODEX_TEXTS[0]!]: "d17f227e4df5da1600391338865ce0f3055211760a36688f816941d58232d8dc",
  [CODEX_TEXTS[1]!]: "9d71575ecfd9a843fc1677b0efb08053c6ba9fd686a0de1a6f5382fd3c220915",
};

export const BUN_LICENSE_PATH = "/usr/share/doc/bun/LICENSE.md";

// Bun의 글을 옮기는 Containerfile의 한 줄. 모드를 주지 않으면 체크아웃한 기계의 umask를 따라가 비root uid가 읽지 못할 수 있다.
export function bunLicenseCopy(target: string): string {
  return `COPY --chmod=0644 ${BUN_TEXT} ${target}`;
}

// 바깥에서 파일을 받는 줄. 이미지 시험은 이 목록을 통째로 견줘 정한 줄 말고는 받지 못하게 한다.
// 이미지에 없어야 할 도구를 찾는 find의 `-name curl`은 받는 것이 아니라서 빼고 본다.
export function fetching(lines: readonly string[]): string[] {
  return lines.filter((line) => /^ADD\b/i.test(line) || /\b(?:wget|curl)\b|https?:\/\//i.test(line.replace(/ -name (?:wget|curl)(?= )/g, "")));
}

// 그 글과, 그 글이 이름으로만 가리키는 라이선스의 전문이 있고 비지 않은지 보는 빌드의 검사. 순서까지 이대로다.
export function licenseChecks(rootfs: string): string[] {
  const full = ["LGPL-2", "LGPL-2.1", "Apache-2.0"].map((name) => `/usr/share/common-licenses/${name}`);
  return [BUN_LICENSE_PATH, ...full].map((path) => `test -s ${rootfs}${path}`);
}
