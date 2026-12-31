// 관리자의 지금 말이 변경을 PR로 올려 달라는 부탁인가. 게시 도구(publication-tool.ts)가 새 PR 후보를 내기 직전에 묻는다.
// 받는 꼴만 정하고 나머지는 부탁이 아닌 것으로 본다. 표본은 test/fixtures/asked-publication.json, 막지 못하는 것은 publication-tool.md에 있다.
//
// 함정: 보는 글은 입력 자료의 request뿐이다. quoted와 record에는 옛 부탁이나 남의 글이 있어, 거기의 "PR로 올려 줘"를 세면 부탁한 적 없는 PR이 공개된다.
// 함정: 부정하는 말을 다 알지는 못한다. 아는 부정 꼴이 하나라도 있으면 다른 자리에 부탁이 있어도 거절한다.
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

// 아래의 꼴은 빈칸과 줄바꿈을 모두 빈칸 하나로 줄인 글에 댄다. 줄바꿈을 말의 끝으로 보면 "PR로(줄바꿈)올리면 안 돼"가 "PR로"에서 끝난 부탁이 된다.
const PULL = String.raw`(?:(?<![a-z0-9_#/.-])(?:pr|pull[ -]?requests?)(?![a-z0-9_/-]|\.[a-z])|피알|풀 ?리퀘(?:스트)?)`;
// PR과 동사 사이에 올 수 있는 말. 여기 없는 말이 끼면("PR 제목을 올려 줘") PR을 올리라는 말이 아닐 수 있다.
const NAMED = PULL + String.raw`(?:으?로[는도만]?|까지[는도만]?|[을를은는도만이가])?(?: ?(?:하나만?|한 ?개만?|초안(?:으로|도)?|새로|바로|지금|먼저|빨리|얼른|좀|꼭|같이|함께|다시|그냥|직접|따로|일단|아직|절대로?|요청을?|만들어서?|[a-z][\w./-]{0,60}에)(?=[ 가-힣])){0,3} ?`;
const WORK = "(?:생성|게시|작성|등록|요청|오픈|제출)";
const DO = `(?:올려|만들어|열어|보내|날려|넣어|내|(?:${WORK} ?)?해)`;
const STEM = `(?:올리|만들|열|보내|날리|넣|내|(?:${WORK} ?)?하)`;
// 말이 거기서 끝나야 부탁이다. "올려 줘라고 적힌", "올려 줘서 고마워", "올려 줘 했던", "올려 줘 말고"는 부탁이 아니다.
const SAID = "(?![가-힣])(?! ?(?:이?라[고는며]|했|하[던는]|그랬|말고|하지 ?[마말]))";
// 줘 없이 끝난 말의 끝. 쉼표와 물음표는 끝이 아니다: "PR 요청, 승인 절차를 적어 줘". \u1100-\u11ff는 NFKC가 바꾼 낱자모("ㅎㅎ")다.
// 이모지는 아는 것만 받는다: "PR 올리기 ❌"는 하지 말라는 말이다. ✅는 글의 맨 끝에서만 받는다: 할 일 목록에서는 이미 한 일의 표시다.
const END = String.raw`(?= ?(?:[.!~\u1100-\u11ff🙏🙇👍👌🙌💪🙂😊😀😄😁😅🤗🚀❤☺]|[✅✔\ufe0f]*$))`;
const PLEASE = `(?: ?(?:줘[요라]?|주(?:세요|십시오|라|실래요?|시겠(?:어요|습니까))|줄래요?|(?:줄|주실) ?수 ?있(?:어요?|을까요?|나요?|니|습니까)|(?:주|줬으|주시|주셨으)면 ?(?:좋겠|고맙|감사|돼|됩니다|될 ?[것거])[가-힣]*|놔|둬|라)${SAID}|${END})`;
const ASKED = [
  // "PR 처리해 줘"는 있는 PR을 다루라는 말일 수 있어 "PR로"일 때만, "올려 줘"는 버전에도 쓰는 말이라 PR이 없으면 "초안으로"일 때만 받는다.
  `(?:${NAMED}${DO}|${PULL}으?로 ?(?:진행|처리) ?해|초안 ?으로 ?(?:올려|게시 ?해))${PLEASE}`,
  `${NAMED}(?:${STEM}자|(?:올렸|만들었|했)으면 ?좋겠[가-힣]*|(?:${WORK} ?)?부탁(?:해요?|드려요?|드립니다|합니다|할게요?))${SAID}`,
  `(?:${NAMED}(?:${STEM}기|올림|${WORK}|(?:${WORK} ?)?부탁)|${PULL}(?:으?로|까지))${END}`,
  // 올린 결과를 바로 이어 청하는 말. 사이에 다른 말이 끼거나 "올린 뒤에"면 지난 PR을 묻는 말일 수 있어 받지 않는다.
  `${NAMED}(?:${STEM}고|${DO}(?:서| ?주고| ?주시고)) ?(?:(?:끝?나면|나서) ?)?(?:알려|(?:링크|주소|번호)[를도만]? ?(?:알려|보내|공유해)?)${PLEASE}`,
].map((form) => new RegExp(form, "u"));

const NOT = "(?:지[는도를]? ?[마말않못]|면 ?안|기 ?전)";
const REFUSED = [
  `${NAMED}(?:(?:${STEM}|${DO} ?주)${NOT}|말[고구아]|마(?![가-힣])|없이|빼|대신|아니|금지|나중|취소|보류|전에|안[ 만올해하할돼되]|(?:(?:올릴|만들|할) ?)?필요[는도가]? ?없)`,
  // 무엇을 올리지 말라는지 적지 않은 말도 거절 쪽이다. "main에 바로 올리지 말고 PR로 올려 줘"만 가른다: PR로 올려 달라는 흔한 말이다.
  `(?<!(?:main|master|메인|마스터) ?(?:브랜치)?에(?:는|다가?)? ?(?:바로|직접|그냥)? ?)(?:올리|올려 ?주|게시 ?하)${NOT}|(?<![가-힣])안 ?올`,
].map((form) => new RegExp(form, "u"));

export function asksForPull(request: string): boolean {
  // 디스코드의 인용 줄은 옮겨 온 글이다. >>> 는 그 뒤의 모든 글을 인용한다.
  const own = request.normalize("NFKC").toLowerCase().replace(/^[ \t]*>>>.*/ms, CUT).replace(/^[ \t]*>.*$/gm, CUT);
  const text = outside(own);
  if (text === null) return false;
  // 취소선은 거둔 말이고, 굵게 적은 표시는 글자가 아니다.
  const said = text.replace(/~~.*?~~|https?:\/\/\S+/gs, CUT).replace(/\*+|__+/g, "").replace(/\s+/g, " ");
  return !REFUSED.some((form) => form.test(said)) && ASKED.some((form) => form.test(said));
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
