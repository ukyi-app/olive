// 통과한 변경의 파일 이름과, 작성 모델이 쓴 제목과 설명을 본체의 답에 쓸 글로 바꾼다. 본체에 묶음의 글을 주는 곳은 여기 하나이고 OLIVE_CHANGE_NOTES를 켠
// 감독만 부른다(author-assign.md "고친 내용").
//
// 이름도 설명도 저장소의 글을 읽은 모델이 지은 바깥 글이다. 그래서 두 가지를 지킨다.
// - 비밀 검사와 봇의 공개 검사에 걸린 것은 가리지 않고 통째로 뺀다. 봇은 답에 막을 꼴이 하나라도 있으면 답 전체를 버린다.
// - 본체가 글자 그대로 옮겨 적어도 멘션, 링크, 마크다운이 되지 않는 글만 준다. 글의 뜻(지시를 흉내 낸 말)은 막지 못한다: 그것은 본체의 지시가 막는다.
import type { BundleEntry, BundleHead } from "../../author/bundle.ts";
import { REVIEW_NOTICE } from "../../author/prompt.ts";
import { scanText, withoutInvisible } from "../../secret-scan/scan.ts";
import { publicRisk } from "../frontdoor/public-check.ts";

// 글자 수는 코드 포인트로 센다. 이름의 수는 넣은 백틱 둘을 빼고 센다.
export const NOTES_LIMITS = { files: 10, nameChars: 120, titleChars: 120, descriptionChars: 1_000 } as const;

export interface AuthorNotes {
  // 늘 false다. 설명이 실제 변경과 맞는지 아무도 견주지 않았다.
  readonly verified: false;
  // null이면 뺐거나(left_out에 이름이 있다) 처음부터 없다.
  readonly title: string | null;
  readonly description: string | null;
  // 실은 설명의 뒤가 잘렸다. 설명을 싣지 않았으면 false다.
  readonly description_cut: boolean;
  // name은 백틱으로 감싼 글이다. 긴 이름은 앞을 줄인다.
  readonly files: readonly { readonly name: string; readonly change: BundleEntry["change"] }[];
  // 상한을 넘어 이름을 싣지 않은 파일과, 이름을 보일 수 없는 파일의 수. files와 더하면 changed_files다.
  readonly more_files: number;
  readonly hidden_files: number;
  // 검사에 걸렸거나 보일 수 있는 글자가 남지 않아 뺀 칸.
  readonly left_out: readonly ("title" | "description")[];
}

const isShowable = (text: string): boolean => scanText(text).verdict === "clean" && publicRisk(text) === null;

const cutEnd = (text: string, max: number): string => {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
};
// 파일을 알아보게 하는 것은 경로의 끝이다.
const cutStart = (text: string, max: number): string => {
  const chars = [...text];
  return chars.length <= max ? text : `…${chars.slice(1 - max).join("")}`;
};

// 주소는 뜻까지 뺀다: 글자만 바꾸면 본체가 고쳐 적어 다시 링크가 된다. 앞의 것은 [글](주소)의 주소 쪽이다.
// 되풀이의 상한은 긴 글에서 느려지지 않게 하는 것이다. 앞이 상한보다 길어도 뒤쪽에서 다시 맞는다.
const LINK_TARGET = /\]\([^)\n]{0,2048}\)/g;
const LINK = /<?(?:[a-z0-9+.-]{0,32}:\/\/|www\.|discord(?:app)?\.(?:gg|com)\/)\S*/gi;
const NO_LINK = "(링크 뺌)";
// Discord가 멘션과 마크다운으로 읽는 글자와, 눈으로는 같은 뜻으로 읽히는 글자. _는 식별자 안에서는 서식이 되지 않아 낱말의 끝에 있을 때만 바꾼다.
const LOOKALIKES: Readonly<Record<string, string>> = { "@": "＠", "<": "‹", ">": "›", "#": "＃", "*": "＊", "`": "'", "|": "｜", "\\": "＼", "~": "～", "[": "［", "]": "］", _: "＿" };
const LIVE = /[@<>#*`|\\~[\]]|(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g;

// 제목과 목록은 줄의 처음에 있을 때만 서식이 된다. 본체가 글을 여러 줄로 나눠 적을 수 있어 원문의 줄마다 알아볼 수 있는 표시로 바꾼다.
// 차례를 바꾸지 않는다: 앞의 글자나 제목 표시를 뺀 뒤에야 줄의 처음에 오는 목록이 있다.
function lineOf(line: string): string {
  const text = line.replace(/[\p{C}\s]+/gu, " ").trim();
  const said = text.replace(/^(?:#{1,6} )+/, "");
  const inert = said.replace(/^[-*+](?= |$)/, "·").replace(/^(\d+)\.(?= |$)/, "$1)");
  return said === text ? inert : `${inert}:`;
}

// 바깥 글을 서식이 없는 한 줄로 바꾼다. 보이지 않는 글자를 먼저 뺀다: 그 글자로 끊어 둔 주소나 멘션이 뒤에서 다시 이어지지 않는다.
export function inertLine(text: string): string {
  return withoutInvisible(text)
    .replace(LINK_TARGET, `] ${NO_LINK}`)
    .replace(LINK, NO_LINK)
    .split(/[\r\n\u2028\u2029]/)
    .map(lineOf)
    .filter((line) => line !== "")
    .join(" ")
    .replace(LIVE, (char) => LOOKALIKES[char]!);
}

// 백틱은 감싼 자리를 닫고, 나머지는 눈에 보이는 이름과 실제 이름을 다르게 만든다. 묶음의 경로 규칙이 거의 다 막지만 백틱은 막지 않는다.
const UNQUOTABLE = /[`\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

export function authorNotes({ title, body, entries }: Pick<BundleHead, "title" | "body" | "entries">): AuthorNotes {
  // 답에는 이 글들이 함께 실린다. 따로는 걸리지 않아도 이으면 걸리는 글(나눠 적은 토큰)은 뒤의 것을 뺀다.
  const shown: string[] = [];
  // 바꾼 글만 보면 @를 바꾼 이메일을 놓치고, 원래의 글만 보면 줄이면서 생긴 긴 숫자를 놓친다.
  const admit = (raw: string, text: string): boolean => {
    if (!isShowable(raw) || !isShowable(text) || !isShowable([...shown, text].join("\n"))) return false;
    shown.push(text);
    return true;
  };

  const files: { name: string; change: BundleEntry["change"] }[] = [];
  let [more_files, hidden_files] = [0, 0];
  for (const { path, change } of entries) {
    const name = `\`${cutStart(path, NOTES_LIMITS.nameChars)}\``;
    if (UNQUOTABLE.test(path) || !isShowable(path)) hidden_files += 1;
    else if (files.length === NOTES_LIMITS.files) more_files += 1;
    else if (admit(path, name)) files.push({ name, change });
    else hidden_files += 1;
  }

  const left_out: ("title" | "description")[] = [];
  const written = (field: "title" | "description", raw: string, text: string): string | null => {
    if (raw.trim() === "") return null;
    if (text !== "" && admit(raw, text)) return text;
    left_out.push(field);
    return null;
  };
  // 고정 안내는 리뷰를 거친 PR을 읽는 사람에게 하는 말이라, 리뷰하지 않은 변경의 설명에 있으면 틀린 말이다.
  const said = body.startsWith(REVIEW_NOTICE) ? body.slice(REVIEW_NOTICE.length) : body;
  const line = inertLine(said);
  const heading = written("title", title, cutEnd(inertLine(title), NOTES_LIMITS.titleChars));
  const description = written("description", said, cutEnd(line, NOTES_LIMITS.descriptionChars));
  return {
    verified: false,
    title: heading,
    description,
    description_cut: description !== null && description !== line,
    files,
    more_files,
    hidden_files,
    left_out,
  };
}
