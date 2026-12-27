// 관리자의 말에 적힌 PR 하나를 읽는다. 도구의 인자는 모델이 고른 값이라, 관리자가 말한 PR과 같은지를 여기서 본다.
// 받을 꼴만 정하고 나머지는 모두 되묻는다. 막을 글자를 나열하지 않는다: 빠진 것 하나가 다른 PR을 고른다. 꼴의 설명은 src/supervisor/runtime/pull-assign.md에 있다.
import { BASE_REPOSITORY } from "../../contract/v2/index.ts";

const SITE = "https://github.com";
// 표기의 바로 앞. 밑줄은 강조이지만 이름의 글자이기도 해서, 밑줄 앞의 글자까지 본다.
const START = "(?<=(?:^|[ \\t\\r\\n가-힣(\\[<\"'`*,:;])_*)";
const REPOSITORY = "(?<repository>[A-Za-z0-9][\\w.-]*/[\\w.-]+)";
// 바로 붙은 영문자는 받지 않는다: "12O3"처럼 숫자로 잘못 적은 글자일 수 있다.
const NUMBER = "(?<digits>[1-9][0-9]{0,9})(?![A-Za-z0-9])";
const SHORT = new RegExp(`${START}${REPOSITORY}#${NUMBER}`, "g");
const LINK = new RegExp(`${START}https://[A-Za-z.]+/${REPOSITORY}/pull/${NUMBER}`, "g");
// 링크에서 번호 뒤에 이어지는 화면과 질의. 여기의 숫자는 번호의 일부가 아니다.
const LINK_REST = /(?:\/(?:files|commits|checks)|[?#])[!-~]*/y;
// 번호 뒤에서 글자나 글의 끝이 나올 때까지 올 수 있는 것: ASCII 공백류와 숫자가 아닌 ASCII 부호.
const TAIL = /[ \t\r\n!-/:-@[-`{-~]*(?:[A-Za-z가-힣]|$)/y;
// PR을 가리켰을 수 있는 자리. 읽은 표기보다 많으면 읽지 못한 것이 있다.
const MARK = /\/[Pp][Uu][Ll][Ll]\/|#[^A-Za-z가-힣#\p{N}]*\p{N}/gu;

// GitHub는 이름의 대소문자를 가리지 않는다.
const keyOf = (repository: string, number: number): string => `${repository.toLowerCase()}#${number}`;

// URL 해석은 "tmp/../"를 없애고 "\"를 "/"로 바꾼다. 해석한 경로가 원문의 경로와 다르면 원문에서 읽은 번호가 링크가 여는 PR이 아니다.
function opensAsWritten(link: string): boolean {
  const [, path = ""] = /^https:\/\/[^/]+([\w./%-]*)/.exec(link) ?? [];
  if (!URL.canParse(link) || /%|\/\//.test(path)) return false;
  const { origin, pathname } = new URL(link);
  return origin === SITE && pathname.startsWith(path);
}

const endOf = (pattern: RegExp, text: string, from: number): number | null => {
  pattern.lastIndex = from;
  return pattern.test(text) ? pattern.lastIndex : null;
};

function pullsIn(request: string): string[] {
  const read: string[] = [];
  for (const pattern of [SHORT, LINK]) {
    for (const { 0: text, index, groups } of request.matchAll(pattern)) {
      const { repository = "", digits = "" } = groups ?? {};
      const end = index + text.length;
      if (pattern === LINK && !opensAsWritten(/^[!-~]+/.exec(request.slice(index))?.[0] ?? "")) continue;
      // 질의가 숫자로 시작하면("12?345") 번호와 가를 수 없어, 링크의 나머지를 건너뛰기 전에도 번호 바로 뒤를 본다.
      const isEnded = [end, pattern === LINK ? (endOf(LINK_REST, request, end) ?? end) : end].every((from) => endOf(TAIL, request, from) !== null);
      if (BASE_REPOSITORY.test(repository) && isEnded) read.push(keyOf(repository, Number(digits)));
    }
  }
  return read;
}

// 관리자의 말이 이 PR 하나만 가리키는가. source는 검사를 지난 입력 자료(isInputContent)다. 옮겨 온 글(quoted)과 기록(record)은 보지 않는다: 남이
// 쓴 글의 링크가 리뷰할 PR을 정하게 된다. 저장소 없이 번호만 적은 말은 어느 PR인지 정하지 못한 것이다.
export function namesPull(source: Uint8Array, repository: string, number: number): boolean {
  const { request } = JSON.parse(new TextDecoder().decode(source)) as { readonly request: string };
  const read = pullsIn(request);
  if (read.length === 0 || read.some((named) => named !== keyOf(repository, number))) return false;
  // 읽지 못한 표기를 빼고 나머지로 정하면 관리자가 말한 것이 아닌 PR을 고를 수 있다. 전각으로 적은 표기는 NFKC로 바꾼 글에서 드러난다.
  return [request, request.normalize("NFKC")].every((text) => (text.match(MARK) ?? []).length === read.length);
}
