import { readText } from "../files.ts";

// 이미지에 넣는 Bun의 저작권 글(공식 저장소의 그 판 태그에 있는 LICENSE.md)의 sha256. Bun의 판을 올리면 새 태그의 글을 받아 다시 잰다.
const SHA256 = "362fe32c954ec829240bd7429c53d705eef08c6bfa45ffc2d02005f857cba4dd";
export const BUN_LICENSE_PATH = "/usr/share/doc/bun/LICENSE.md";

// 그 글을 받는 Containerfile의 한 줄. 받은 파일의 모드는 기본이 0600이라, 모드를 주지 않으면 비root uid가 읽지 못한다.
export async function bunLicenseAdd(target: string): Promise<string> {
  const version = (await readText(".bun-version")).trim();
  return `ADD --checksum=sha256:${SHA256} --chmod=0644 https://raw.githubusercontent.com/oven-sh/bun/bun-v${version}/LICENSE.md ${target}`;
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
