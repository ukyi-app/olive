// 관리자의 말에 적힌 PR 하나를 읽는다. 도구의 인자는 모델이 고른 값이라, 관리자가 말한 PR과 같은지를 여기서 본다.
import { BASE_REPOSITORY } from "../../contract/v2/index.ts";

// 링크와 이름에 쓰이지 않는 글자. 한글에서 끊으므로 바로 붙은 조사("#12를")는 번호에 섞이지 않는다.
const BREAK = /[^\x21-\x7e]+|["'`<>()[\]{}|\\^,;]+/;
// 글의 강조와 문장 부호. 링크의 끝에 붙으면 번호로 읽히지 않는다.
const EDGE = /^[*_~:=]+|[*_~:=.!?]+$/g;
const SITE = "https://github.com";
// 숫자, 글자, 그 밖(공백, 부호, 결합 문자)의 덩어리.
const RUNS = /\p{N}+|\p{L}+|[^\p{L}\p{N}]+/gu;
// 이름이나 주소의 바로 앞에 붙은 ASCII 밖의 숫자. BREAK가 끊으면 버려진다.
const NUMBER_BEFORE = /[^\P{N}\d][\x21-\x7e]*(?:#|:\/\/)/u;
const LINK_START = /[a-z][a-z0-9+.-]*:\/\//i;

// 읽을 수 없는 PR 표기가 섞이면 unclear다: 그것을 빼고 나머지로 정하면 관리자가 말한 것이 아닌 PR을 고를 수 있다.
type Named = string | "unclear" | null;

const nameOf = (repository: string, digits: string): Named => {
  const number = Number(digits);
  return BASE_REPOSITORY.test(repository) && Number.isSafeInteger(number) && number > 0 && String(number) === digits ? keyOf(repository, number) : "unclear";
};
// GitHub는 이름의 대소문자를 가리지 않는다.
const keyOf = (repository: string, number: number): string => `${repository.toLowerCase()}#${number}`;

// 번호로 받는 꼴은 하나다: 표지(#, /pull/)에 바로 붙은 ASCII 숫자이고, 글자가 아닌 것을 건너뛴 다음에도 어떤 문자 체계의 숫자가 오지 않는다. BREAK로 나누면
// 뒤의 숫자가 버려져 앞의 번호로 읽히므로("#12 345", "#12３") 나누기 전에 본다. 막을 구분자를 나열하지 않는다: 빠진 것 하나가 다른 PR을 고른다.
function hasUnclearNumber(request: string): boolean {
  // 채움 문자는 보이지 않는데 글자로 분류돼 있다.
  const runs = request.replace(/\p{Default_Ignorable_Code_Point}/gu, " ").match(RUNS) ?? [];
  const isNumber = (at: number) => /^\p{N}/u.test(runs[at] ?? "");
  return runs.some((run, at) => {
    const before = runs[at - 1] ?? "";
    const isLinked = before.startsWith("/") && runs[at - 2]?.toLowerCase() === "pull" && runs[at - 3]?.endsWith("/") === true;
    if (!isNumber(at) || !(isLinked || before.includes("#"))) return false;
    const isAttached = before.endsWith("#") || (isLinked && before === "/");
    return !isAttached || !/^\d+$/.test(run) || (!/^\p{L}/u.test(runs[at + 1] ?? "") && isNumber(at + 2));
  });
}

// 주소 앞에는 "PR:" 같은 말만 올 수 있다. 앞에 다른 PR 표기나 주소가 붙었거나 주소 하나에 PR이 둘 들어 있으면 어느 쪽인지 정하지 못한다.
function linkIn(word: string): Named {
  const at = word.search(LINK_START);
  if (at === -1) return "unclear";
  const text = word.slice(at).replace(EDGE, "");
  if (/[\d/#]/.test(word.slice(0, at)) || text.split(/\/pull\//i).length > 2) return "unclear";
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "unclear";
  }
  const [, owner = "", name = "", kind, digits = ""] = url.pathname.split("/");
  if (url.origin === SITE && url.username === "" && url.password === "" && kind === "pull") return nameOf(`${owner}/${name}`, digits);
  return text.toLowerCase().includes("/pull/") ? "unclear" : null;
}

function shortIn(text: string): Named {
  const at = text.indexOf("#");
  const [repository, digits] = [text.slice(0, Math.max(0, at)), text.slice(at + 1)];
  if (repository.includes("/") && /^\d/.test(digits)) return nameOf(repository, digits);
  return text.toLowerCase().includes("/pull/") ? "unclear" : null;
}

function* pullsIn(request: string): Iterable<Named> {
  if (NUMBER_BEFORE.test(request) || hasUnclearNumber(request)) yield "unclear";
  for (const word of request.split(BREAK)) {
    if (word.includes("://")) yield linkIn(word);
    else for (const part of word.split(/[:=]/)) yield shortIn(part.replace(EDGE, ""));
  }
}

// 관리자의 말이 이 PR 하나만 가리키는가. source는 검사를 지난 입력 자료(isInputContent)다. 옮겨 온 글(quoted)과 기록(record)은 보지 않는다: 남이
// 쓴 글의 링크가 리뷰할 PR을 정하게 된다. 저장소 없이 번호만 적은 말은 어느 PR인지 정하지 못한 것이다.
export function namesPull(source: Uint8Array, repository: string, number: number): boolean {
  const { request } = JSON.parse(new TextDecoder().decode(source)) as { readonly request: string };
  const named = new Set(pullsIn(request));
  named.delete(null);
  return named.size === 1 && named.has(keyOf(repository, number));
}
