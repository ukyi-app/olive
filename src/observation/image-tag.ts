// 줄인 모드의 이미지 글. 저장소 이름과 digest는 그대로 두고 태그는 판의 꼴일 때만 보인다: 태그는 이미지를 올리는 쪽이 정하는 글이라 문장이 들 수 있다.
import { createHmac, randomBytes } from "node:crypto";

const REPOSITORY = String.raw`(?:[a-z]+(?:-[a-z]+)*:\/\/)?[a-z0-9][a-z0-9.-]*(?::\d{1,5}(?=\/))?(?:\/[a-z0-9][a-z0-9._-]*)*`;
const IMAGE = new RegExp(`^(${REPOSITORY})(?::([^]*?))?(@sha256:[0-9a-f]{64})?$`);
const IMAGE_MAX = 512;

// 판의 뒤에 붙는 배포판과 만듦새의 낱말. 닫힌 목록이다: 길이만 막으면 짧은 낱말을 이은 문장이 지나간다. 여기 없는 낱말이 붙은 판은 표시로 바뀐다.
const FLAVORS = "alpine|slim|distroless|static|libc|glibc|musl|gnu|debian|ubuntu|ubi|bullseye|bookworm|trixie|jammy|noble|standard|minimal|system|rootless|nonroot|fpm|amd64|arm64|oss|lts|k3s|alpha|beta|rc|pre";
const VERSION = new RegExp(String.raw`^(?:distroless-)?v?\d{1,8}(?:\.\d{1,8}){0,3}(?:-(?:(?:${FLAVORS})(?:\.?\d{1,4}(?:\.\d{1,4}){0,2})?|\d{1,8})){0,3}$`);
// 숫자뿐인 것은 받지 않는다: 긴 수에는 글을 옮겨 적을 수 있다.
const COMMIT = /^(?:sha-)?(?=\d*[a-f])(?:[0-9a-f]{7,40}|[0-9a-f]{64})$/;

// 표시의 값은 중계 프로세스가 뜰 때 만든 키로 센다. 키 없는 해시는 짐작한 태그를 넣어 맞혀 볼 수 있다. 키를 어디에도 남기지 않아 다시 뜨면 같은 태그도 값이 달라진다.
const KEY = randomBytes(32);

// 태그만 센다. 같은 이미지가 자리에 따라 저장소 이름을 다르게 적기 때문이다(spec은 redis, status는 docker.io/library/redis).
const markOf = (tag: string, key: Uint8Array): string => `[tag-withheld:${createHmac("sha256", key).update(tag).digest("hex").slice(0, 8)}]`;

// 이미지의 꼴이 아니면 null이다.
export function imageText(text: string, key: Uint8Array = KEY): string | null {
  const [, repository, tag, digest = ""] = (text.length <= IMAGE_MAX ? IMAGE.exec(text) : null) ?? [];
  if (repository === undefined) return null;
  return tag === undefined || VERSION.test(tag) || COMMIT.test(tag) ? text : `${repository}:${markOf(tag, key)}${digest}`;
}
