// 관리자의 지금 말이 변경을 PR로 올려 달라는 부탁인가. 게시 도구(publication-tool.ts)가 새 PR 후보를 내기 직전에 묻는다.
// 받는 꼴만 정하고 나머지는 부탁이 아닌 것으로 본다. 표본은 test/fixtures/asked-publication.json, 막지 못하는 것은 publication-tool.md에 있다.
//
// 함정: 보는 글은 입력 자료의 request뿐이다. quoted와 record에는 옛 부탁이나 남의 글이 있어, 거기의 "PR로 올려 줘"를 세면 부탁한 적 없는 PR이 공개된다.
// 함정: 부정하는 말을 다 알지는 못한다. 아는 부정 꼴이 하나라도 있으면 다른 자리에 부탁이 있어도 거절한다.
import type { AskedPullDeps } from "./pull-request.ts";

// 따옴표와 코드, 취소선 속의 글은 고칠 글이거나 거둔 말이라 부탁으로 세지 않는다.
const QUOTED = /~~[\s\S]*?~~|```[\s\S]*?```|`[^`]*`|"[^"]*"|「[^」]*」|『[^』]*』|(?<![a-z0-9])'[^']*'(?![a-z0-9])/g;
// 짝이 없는 따옴표가 남으면 어디까지가 인용인지 모른다. 영어 낱말 속의 작은따옴표(don't)는 따옴표가 아니다.
const UNPAIRED = /["`「」『』]|(?<![a-z])'|'(?![a-z])/;
// 떼어 낸 자리에 두는 글자. 양옆의 낱말이 이어져 새 부탁이 되지 않게 한다.
const CUT = "¤";

const PULL = String.raw`(?:(?<![a-z0-9_#/.-])(?:pr|pull[\s-]?requests?)(?![a-z0-9_/-]|\.[a-z])|피알|풀\s?리퀘(?:스트)?|끌어오기\s?요청)`;
const PARTICLE = "(?:으?로(?:는|도|만)?|까지(?:는|도|만)?|을|를|은|는|도|만|이|가)?";
// PR과 동사 사이에 올 수 있는 말. 여기 없는 말이 끼면("PR 제목을 올려 줘") PR을 올리라는 말이 아닐 수 있다.
const BETWEEN = String.raw`(?:\s*(?:하나만?|한\s?개만?|1개만?|초안(?:으로|을|도|까지)?|요청을?|새로|바로|지금|먼저|얼른|빨리|좀|꼭|같이|함께|다시|그냥|직접|일단|아직|절대로?|굳이|따로|(?:만들어|작성해|생성해|열어)서|만들어(?=\s*올)|[a-z][\w./-]*에(?:다가?)?)(?=[\s가-힣])){0,3}\s*`;
const NAMED = PULL + PARTICLE + BETWEEN;
const WORK = "(?:생성|게시|작성|등록|요청|오픈|제출|발행)";
const DO = `(?:올려|만들어|열어|보내|날려|띄워|넣어|써|내|${WORK}?\\s*해)`;
// 말이 거기서 끝나야 부탁이다. "올려 줘라고 적힌", "올려 줘서 고마워", "올려 줘 했던", "올려 줘 말고"는 부탁이 아니다.
const SAID = String.raw`(?![가-힣])(?!\s*(?:이?라[고는며]|했|하[던는]|그랬|말고|하지\s?[마말]))`;
// 뒤의 둘은 NFKC가 바꾼 낱자모("ㅎㅎ")와 이모지의 앞 절반이다.
const STOP = String.raw`(?=\s*(?:[.!~,)\u1100-\u11ff\ud83c-\ud83e]|\n|$))`;
// 동사가 없는 말의 끝. 쉼표에서는 말이 이어진다: "PR 요청, 승인 절차를 적어 줘"는 부탁이 아니다.
const END = String.raw`(?=\s*(?:[.!~]|\n|$))`;
const PLEASE = String.raw`\s*(?:줘(?:요|라|봐)?|주(?:세요|십시오|십쇼|라|렴)|줄래요?|주실래요?|주시겠어요|줬으면\s?(?:좋겠|해|합니다)[가-힣]*|(?:줄|주실)\s?수\s?있(?:어요?|을까요?|나요?|니|습니까)|(?:주면|주시면)\s?(?:좋겠|돼|된다|됩니다|될\s?[것거]|고맙|감사)[가-힣]*|놔|둬|라)`;
const ASKED = [
  NAMED + DO + PLEASE + SAID,
  NAMED + DO + STOP,
  // "PR 처리해 줘"는 있는 PR을 다루라는 말일 수 있어 "PR로"일 때만 받는다.
  PULL + String.raw`으?로` + BETWEEN + String.raw`(?:진행|처리|작업|제안)\s?해` + `(?:${PLEASE}${SAID}|${STOP})`,
  NAMED + String.raw`(?:올리|만들|열|보내|내|하)자` + SAID,
  NAMED + String.raw`(?:올렸|만들었|했)으면\s?(?:좋겠|해|합니다)[가-힣]*` + SAID,
  NAMED + `(?:${WORK}\\s*)?부탁(?:해요?|드려요?|드립니다|합니다|할게요?|드릴게요?)` + SAID,
  NAMED + `(?:${WORK}\\s*)?부탁` + STOP,
  NAMED + `(?:올리기|올릴\\s?것|올림|만들기|열기|${WORK})` + END,
  // "고치고 PR까지", "올려 줘, PR로"처럼 동사 없이 끝난 말.
  PULL + String.raw`(?:으?로|까지)` + END,
  // "PR 올리고 링크 알려 줘". 뒤의 부탁이 올린 결과를 묻는 것일 때만이다: "PR 올리고 나서 깨진 시험을 고쳐 줘"는 지난 일이다.
  NAMED + String.raw`(?:(?:올리|만들|열|보내|내)고|(?:올려|만들어|열어|생성해)(?:서|\s?주고)|(?:올린|만든|연)\s?(?:다음|뒤|후)에?)(?!\s*나)[^.!?\n]{0,30}?(?:알려|보여|말해|답해|공유해|링크|주소|번호)(?:를|도|만|좀|\s){0,3}(?:줘|주세요|줄래)` + SAID,
  // "올려"는 버전이나 숫자에도 쓴다. PR이라는 말이 없으면 "초안으로"가 붙었을 때만 받는다.
  String.raw`초안\s?으로` + BETWEEN + String.raw`(?:올려|게시\s?해)` + `(?:${PLEASE}${SAID}|${STOP})`,
].map((form) => new RegExp(form));

const NOT = String.raw`(?:지(?:는|도|를)?|진|질)\s*(?:마|말|않|못)`;
const REFUSED = [
  NAMED + `(?:올리|만들|열|보내|날리|띄우|넣|쓰|내|(?:${WORK}|부탁)?\\s*하|${DO}\\s*주)${NOT}`,
  NAMED + String.raw`(?:말(?:고|구|아|라)|마(?![가-힣])|없이|빼(?:고|\s?줘)|제외|대신|아니|금지|나중|취소|보류|싫|안\s*(?:올|만들|열|보내|해|하|할|함|내|돼|되)|(?:(?:올릴|만들|열|할|낼)\s*)?필요\s*(?:는|도|가|까지)?\s*없)`,
  // 무엇을 올리지 말라는지 적지 않은 말도 거절 쪽이다. "main에 바로 올리지 말고 PR로 올려 줘"만 가른다: PR로 올려 달라는 흔한 말이다.
  String.raw`(?<!(?<![\w-])(?:main|master|메인|마스터)\s?(?:브랜치)?에(?:는|다가?)?\s*(?:바로|직접|그냥|곧장)?\s*)(?:올리|게시\s*하)` + NOT,
].map((form) => new RegExp(form));

export function asksForPull(request: string): boolean {
  const text = request.normalize("NFKC").toLowerCase().replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(QUOTED, CUT).replace(/https?:\/\/\S+/g, CUT);
  if (UNPAIRED.test(text)) return false;
  // 굵게 적은 표시는 글자가 아니다. 빈칸을 하나로 줄여야 위의 꼴이 긴 빈칸을 되풀이해 읽지 않는다.
  const said = text.replace(/\*+|__+/g, "").replace(/[^\S\n]+/g, " ").replace(/ ?\n[ \n]*/g, "\n");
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
