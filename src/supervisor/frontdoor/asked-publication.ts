// 관리자의 지금 말이 변경을 PR로 올려 달라는 부탁인가. 게시 도구(publication-tool.ts)가 새 PR 후보를 내기 직전에 묻는다.
// 본체도 부탁으로 읽어야 여기까지 오므로 마지막 안전장치다. 받는 쪽은 넓게, 거두는 말만 좁게 본다. 표본은 test/fixtures/asked-publication.json, 막지 못하는 것은 publication-tool.md에 있다.
//
// 함정: 보는 글은 입력 자료의 request뿐이다. quoted와 record에는 옛 부탁이나 남의 글이 있어, 거기의 "PR로 올려 줘"를 세면 부탁한 적 없는 PR이 공개된다.
import type { AskedPullDeps } from "./pull-request.ts";

// 떼어 낸 자리에 두는 글자. 양옆의 낱말이 이어져 새 부탁이 되지 않게 한다.
const CUT = "¤";
// 영어 낱말 속의 작은따옴표(don't)는 따옴표가 아니다.
const MARK = /`+|["“”‘「」『』]|(?<![a-z0-9])['’]|['’](?![a-z0-9])/g;
const PAIRS = "“”‘’「」『』";

// 따옴표와 코드 속의 글은 고칠 글이라 부탁으로 세지 않는다. 여는 표식과 종류도 수도 같은 표식에서만 닫고, 코드 속의 따옴표는 글자로 본다.
// 어디까지가 인용인지 모르면 null이다: 짝이 없거나, 엇갈리거나, 여닫는 꼴이 같은 표식이 낱말에 붙어 열리거나 빈칸 뒤에서 닫힌다("예시 "이것" 끝").
function outside(text: string): string | null {
  const open: string[] = [];
  let kept = "";
  let from = 0;
  for (const { 0: mark, index } of text.matchAll(MARK)) {
    const top = open.at(-1);
    const before = text[index - 1] ?? " ";
    const pair = PAIRS.indexOf(mark);
    if (mark === top) {
      if (before === "\\" || (pair < 0 && mark.length < 3 && /\s/.test(before))) return null;
      open.pop();
      if (open.length === 0) from = index + mark.length;
    } else if (top?.[0] !== "`") {
      const close = pair < 0 ? mark : PAIRS[pair + 1]!;
      if (pair % 2 === 1 || open.includes(close) || (pair < 0 && !/[\s([{<>:,=/|*_"'`“‘「『-]/.test(before))) return null;
      if (open.length === 0) kept += text.slice(from, index) + CUT;
      open.push(close);
    }
  }
  return open.length === 0 ? kept + text.slice(from) : null;
}

// PR이라는 말. 번호나 주소(#으로 바꿔 둔다)가 붙으면 있는 PR을 다루는 말이라 부탁으로 세지 않는다. "PR 1개만"의 수는 번호가 아니다.
const PULL = String.raw`(?:(?<![a-z0-9_#/.-])(?:pr|pull[ -]?requests?)(?![a-z0-9_/-]|\.[a-z])|피알|풀 ?리퀘(?:스트)?|초안 ?으로)`;
const NEW_PULL = String.raw`(?<!\d번 ?)${PULL}(?![ (:]*(?:#|\d+(?!\d| ?[개건])))`;
// 올리라는 말의 실마리. 말의 끝은 보지 않는다. "올린", "올렸"처럼 지난 일의 꼴은 넣지 않는다.
// 다른 낱말 속의 글자는 뺀다: "끌어올려", "끝내고", "찾아내 줘", "반올림", "작성자", "오픈소스". 조사를 붙여 쓴 "PR을올려줘"는 받는다.
const VERB = "(?<!끌어 ?)올(?:려|리[고자])|(?:만들|열|날리|넣)[고자]|만들어|열어|보내|날려|넣어|띄워|(?<![가-힣])내(?:[고자]| ?[줘주])|해 ?[줘주]| 하[고자]| 해(?![가-힣])|좋겠|부탁";
const CUE = VERB + "|(?<!끌어 ?)올리기|(?<![가-힣])올림|(?:만들|열|날리|넣|(?<![가-힣])내| 하)기|(?:생성|작성|등록|요청|게시|제출)(?!자)|오픈(?! ?소스)";
const PAST = "(?! ?(?:올린|올라[간갔]|만든|열린|보낸|보냈|(?:올렸|만들었)(?!으면)))";
const ASKED = new RegExp(String.raw`${NEW_PULL}(?:(?:으?로|까지)${PAST}|(?:(?![.!?] ).){0,60}?(?:${CUE}))`, "u");

const NOUN = "(?:올리기|만들기|열기|생성|작성|등록|요청|게시|제출|오픈)";
// 새로 올리라는 분명한 말. 거둔 말은 이것만 푼다. PR 바로 뒤에서 시키는 꼴로 끝나야 한다: 올려도 되는지 묻거나, 하는 중인 일이거나, 옮긴 말("PR 올려 줘라고 할 때까지")이면 아니다.
const DO = `(?:올려|만들어|열어|보내|날려|넣어|띄워|내|(?:${NOUN}|진행)? ?해)`;
const DOING = `(?:올리|만들|열|보내|날리|넣|내|(?:${NOUN}|진행)? ?하)`;
const STOP = " ?(?:[.!,~]|$)";
const CLEAR = new RegExp(
  NEW_PULL +
    "(?=(?:으?로|까지|[을를은는이도만])?(?: ?(?:하나|한 ?개|1 ?개|더|새로|다시|바로|지금|이제|그냥|좀)[를만로]?){0,2} ?" +
    `(?:${DO}(?: ?(?:줘|주[세시십라]|줄래)(?!서|야| ?라[고는]| ?고 ?[할하])|${STOP})|${DOING}(?:고(?! ?있)|자(?![가-힣]))|올(?:렸|려 ?줬|려 ?주셨)으면 ?(?:좋겠(?!다[고는])|[해합])|(?:${NOUN}|진행)?(?: ?부탁|${STOP})))`,
  "gu",
);
const REFUSED = new RegExp([
  // 올리는 일을 거두는 말. 바로 앞에 다른 대상이 있으면 그것만 막는 말이다: "병합은 하지 마", "새 파일은 만들지 마".
  "(?<!(?:(?:다른 [가-힣]{1,20}|병합|머지|merge|배포)[은는도을를]?|(?:파일|버전|브랜치|main|메인|이슈|링크)(?:에[는도]?|으?로[는도]?|[은는도을를])) ?(?:(?:바로|아직|절대|직접|새로) ?)?)" +
    `(?:(?:올리|올려 ?주|만들|만드시|열|여시|보내|(?<![가-힣])하|(?:${NOUN}|진행) ?하)시?(?:[지진질][는도]? ?[마말않]|(?<!주시?)면 ?안|기 ?전)|(?<![가-힣])안 ?올(?:려|리[시셔])|올려(?:서는|선) ?안|올려(?: ?(?:줘|주세요))?,? ?말[고아]|올(?:릴|리실) ?필요[는도가]? ?없)`,
  // PR 바로 뒤에서 거두는 말. "PR 안에 링크도 넣어 줘"는 아니다.
  `${PULL}(?:으?로[는도만]?|까지[는도만]?|[은는이가을를도만])? ?(?:(?:지금|아직|오늘|일단|굳이|그냥|따로)은? ?)?(?:(?:${NOUN}[은는을를도]?|올릴|올려 ?줄|만들|열|할) ?)?` +
    "(?:말[고구]|없이|빼(?!먹)|제외|금지|취소|생략|나중|다음에 ?하|보류|대신|아니|전에|안 ?(?:올[려리릴]|만들|열|보내|[해하할돼됩됨])|필요[는도가]? ?없)",
].join("|"), "u");

export function asksForPull(request: string): boolean {
  // 디스코드의 인용 줄은 옮겨 온 글이다. >>> 는 그 뒤의 모든 글을 인용한다.
  const own = request.normalize("NFKC").toLowerCase().replace(/^[ \t]*>>>.*/ms, CUT).replace(/^[ \t]*>.*$/gm, CUT);
  const text = outside(own);
  if (text === null) return false;
  // 체크한 줄은 이미 한 일이고, 취소선은 거둔 말이고, 굵게 적은 표시는 글자가 아니다.
  const said = text.replace(/^.*(?:[✅✔☑]|\[x\]).*$|~~[^]*?~~/gm, CUT).replace(/https?:\/\/\S+/g, "#").replace(/\*+|__+/g, "").replace(/\s+/g, " ");
  // 거둔 말은 그 뒤의 분명한 말만 푼다: "사진은 올리지 말고 PR로 올려 줘"는 받고, "PR 올리지 말고 PR 제목만 작성해 줘"는 받지 않는다.
  const clear = [...said.matchAll(CLEAR)].at(-1);
  return ASKED.test(said) && !REFUSED.test(said.slice(clear?.index ?? 0));
}

// unknown은 원문을 읽지 못한 것이다. 부탁이 없었다는 뜻이 아니므로 not_asked와 섞지 않는다.
export type PublicationAsk = "asked" | "not_asked" | "unknown";

// 요청기는 입력 자료의 꼴(isInputContent)까지 본 바이트만 complete로 준다. 바이트는 견준 뒤 바로 지우고, 글을 답이나 오류에 싣지 않는다.
export async function readPublicationAsk(source: AskedPullDeps["source"], inputJobId: string, waitMs: number): Promise<PublicationAsk> {
  const read = await source.read(inputJobId, { deadlineMs: waitMs });
  if (read.kind !== "complete") return "unknown";
  try {
    const { request } = JSON.parse(new TextDecoder().decode(read.bytes)) as { readonly request: string };
    return asksForPull(request) ? "asked" : "not_asked";
  } finally {
    read.bytes.fill(0);
  }
}
