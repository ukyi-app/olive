// 관리자의 말에서 리뷰할 PR 하나를 읽는다. 현관의 봇이 이 파일을 그대로 복사해 쓴다: import를 두지 않고 Bun에만 있는 것을 쓰지 않는다.
// 두 쪽이 다르게 읽으면 끝난 리뷰가 PR에 달리지 않는다. 고치면 표본(test/fixtures/named-pull.json)과 봇의 사본도 함께 바꾼다.
// 받을 꼴만 정하고 나머지는 모두 되묻는다. 막을 글자를 나열하지 않는다: 빠진 것 하나가 다른 PR을 고른다. 꼴의 설명은 src/supervisor/runtime/pull-assign.md에 있다.

// none은 PR을 가리킨 자리가 없는 말, unclear는 있는데 하나로 정하지 못한 말이다. 이름은 적힌 글자 그대로다.
export type NamedPull =
  | { readonly state: "one"; readonly pull: { readonly owner: string; readonly repo: string; readonly number: number } }
  | { readonly state: "none" }
  | { readonly state: "unclear" };

const SITE = "https://github.com";
// 표기의 바로 앞. 밑줄은 강조이지만 이름의 글자이기도 해서, 밑줄 앞의 글자까지 본다.
const START = "(?<=(?:^|[ \\t\\r\\n가-힣(\\[<\"'`*,:;])_*)";
const NAMES = "(?<owner>[A-Za-z0-9][\\w.-]*)/(?<repo>[\\w.-]+)";
// GitHub 이름의 꼴. 계약의 BASE_REPOSITORY와 같아야 한다.
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
// 바로 붙은 영문자는 받지 않는다: "12O3"처럼 숫자로 잘못 적은 글자일 수 있다.
const NUMBER = "(?<digits>[1-9][0-9]{0,9})(?![A-Za-z0-9])";
const SHORT = new RegExp(`${START}${NAMES}#${NUMBER}`, "g");
const LINK = new RegExp(`${START}https://[A-Za-z.]+/${NAMES}/pull/${NUMBER}`, "g");
// 링크에서 번호 뒤에 이어질 수 있는 것: 온전한 화면 구간, 끝의 "/" 하나, 또는 경로가 아닌 글자. 화면 이름 뒤의 부호는 거기서 링크가 끝날 때만 받는다("/files."은 문장의 끝, "/files.txt"는 다른 구간).
// 그 뒤의 질의와 조각은 번호를 바꾸지 못해 내용을 보지 않는다. 그 안에 적힌 다른 PR은 MARK가 센다.
const LINK_REST = /(?:\/(?:files|commits|checks)(?![\w-])(?=[/?#]|\]\(|[!"$-.:->@[-`{-~]*(?:[ \t\r\n가-힣]|$))[!"$->@-~]*|\/(?=[?# \t\r\n가-힣]|$)|(?![/-]))(?:[?#][^ \t\r\n가-힣]*)?/y;
// URL 해석이 다른 경로로 바꿔 읽는 것: "\", 퍼센트 부호, 거듭된 "/", "."과 ".." 구간. 거듭된 "/"는 링크의 맨 앞과, 표시 글도 링크인 마크다운("[링크](https://")의 이음새에서만 받는다.
const REWRITTEN = /[\\%]|(?<!^https:|\]\(https:)\/\/|\/\.{1,2}(?![\w.-])/;
// 번호 뒤에서 글자나 글의 끝이 나올 때까지 올 수 있는 것: ASCII 공백류와 숫자가 아닌 ASCII 부호.
const TAIL = /[ \t\r\n!-/:-@[-`{-~]*(?:[A-Za-z가-힣]|$)/y;
// PR을 가리켰을 수 있는 자리. 읽은 표기보다 많으면 읽지 못한 것이 있다. "#" 뒤에 처음 오는 글자가 영문자나 한글이면 번호가 아니다("C#·F#", 이모지가 든 제목 줄).
// 함정: 한자의 숫자("三")는 유니코드에서 숫자가 아니라 글자다. 그래서 다른 문자 체계의 글자가 처음 와도 번호로 센다.
// 낱자모("C# ㅋㅋ")는 한글이다. NFKC가 첫가끝 자모로 바꾸므로 그 범위도 둔다. 보이지 않는 채움 문자는 두 범위에서 뺀다.
// 브라우저는 "\"를 "/"로 읽으므로 "pull"의 양옆에서 둘을 같게 센다.
// 열(U+1F51F)과 백(U+1F4AF)의 이모지는 숫자를 뜻하는데 유니코드의 숫자(\p{N})가 아니다. 건너뛰면 "말고 #🔟번"을 놓치므로 여기서만 숫자로 센다.
const MARK = /[\\/][Pp][Uu][Ll][Ll][\\/]|[Pp][Uu][Ll][Ll][\\/][\p{N}\u{1f51f}\u{1f4af}]|#(?:[^A-Za-z가-힣#\p{N}]*[\p{N}\u{1f51f}\u{1f4af}]|[^#\p{L}\p{N}]*(?![A-Za-z가-힣ㄱ-ㅣ\u1100-\u1112\u1161-\u1175\u11a8-\u11c2])\p{L})/gu;

// 링크가 여는 PR이 원문에서 읽은 그 PR인가. path는 첫 ASCII 공백이나 질의, 조각의 앞까지 전부다: 더 앞에서 자르면 뒤의 "/../13"을 놓친다.
function opensAsWritten(path: string, repository: string, digits: string): boolean {
  if (!/^[!-~]+(?:[가-힣]|$)/.test(path) || REWRITTEN.test(path) || !URL.canParse(path)) return false;
  const { origin, pathname } = new URL(path);
  const [, owner, repo, , last = ""] = pathname.split("/");
  // 번호의 구간에는 조사나 닫는 괄호가 붙어 있을 수 있어 숫자가 끝나는 데까지를 견준다.
  return origin === SITE && `${owner}/${repo}` === repository && /^[0-9]*/.exec(last)?.[0] === digits;
}

const endOf = (pattern: RegExp, text: string, from: number): number | null => {
  pattern.lastIndex = from;
  return pattern.test(text) ? pattern.lastIndex : null;
};

type Pull = Extract<NamedPull, { state: "one" }>["pull"];

function pullsIn(request: string): Pull[] {
  const read: Pull[] = [];
  for (const pattern of [SHORT, LINK]) {
    for (const { 0: text, index, groups } of request.matchAll(pattern)) {
      const { owner = "", repo = "", digits = "" } = groups ?? {};
      const repository = `${owner}/${repo}`;
      const end = index + text.length;
      if (pattern === LINK && !opensAsWritten(/^[^ \t\r\n?#]*/.exec(request.slice(index))?.[0] ?? "", repository, digits)) continue;
      const from = pattern === LINK ? endOf(LINK_REST, request, end) : end;
      if (REPOSITORY.test(repository) && from !== null && endOf(TAIL, request, from) !== null) read.push({ owner, repo, number: Number(digits) });
    }
  }
  return read;
}

// GitHub는 이름의 대소문자를 가리지 않는다.
export const isSamePull = (one: Pull, other: Pull): boolean =>
  one.number === other.number && one.owner.toLowerCase() === other.owner.toLowerCase() && one.repo.toLowerCase() === other.repo.toLowerCase();

export function readNamedPull(request: string): NamedPull {
  const read = pullsIn(request);
  // 읽지 못한 표기를 빼고 나머지로 정하면 관리자가 말한 것이 아닌 PR을 고를 수 있다. 전각으로 적은 표기는 NFKC로 바꾼 글에서 드러난다.
  if ([request, request.normalize("NFKC")].some((text) => (text.match(MARK) ?? []).length !== read.length)) return { state: "unclear" };
  const [pull] = read;
  if (pull === undefined) return { state: "none" };
  return read.every((each) => isSamePull(each, pull)) ? { state: "one", pull } : { state: "unclear" };
}
