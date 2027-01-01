// 병합된 배운 글(types.ts의 LEARNED_PAGE)의 줄을 읽고 뺀다. 꼴의 원본은 지식 저장소의 tools/check.py이고 봇도 같은 꼴로 짓는다. 셋이 함께 지키는 표본은
// test/fixtures/learned-page.txt다.
const TOP = "# 대화에서 배운 것\n\n봇이 아침마다 이 파일에 줄을 더하고 뺍니다. 손으로 고칠 때는 문장만 바꾸고 줄 끝의 번호는 그대로 둡니다.\n\n";
const LINE =
  /^- (?<sentence>.{1,200}) \((?:사실|운영 규칙|일하는 방식|추론한 원인), (?:관리자의 말|올리브가 정리한 말), (?<day>\d{4}-\d{2}-\d{2})(?:, 고칠 글: [^()\n]{1,120})?\) <!-- (?<id>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) -->$/u;
// 정규식의 점이 받는 것 가운데 문장에 있으면 안 되는 것. 주석 표시가 있으면 두 줄이 붙은 것일 수 있다: 그대로 읽으면 앞 문장의 번호를 잃어 가리지 못한다.
const UNFIT = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]|<!--|-->/;

// Date는 2월 30일을 3월로 넘긴다. 다시 적어 견준다.
const onCalendar = (day: string): boolean => {
  const at = Date.parse(`${day}T00:00:00Z`);
  return !Number.isNaN(at) && new Date(at).toISOString().startsWith(day);
};

// 번호마다의 문장. 한 줄이라도 어긋나면 null이다: 번호를 읽지 못한 줄이 있으면 그 줄을 가릴 수도, 어느 번호가 없다고 말할 수도 없다.
export function sentencesIn(text: string): ReadonlyMap<string, string> | null {
  // 문장이 없으면 머리 글의 마지막 빈 줄이 글의 끝과 겹쳐 지워질 수 있다.
  if (text.trimEnd() === TOP.trimEnd()) return new Map();
  if (!text.startsWith(TOP)) return null;
  const lines = text.slice(TOP.length).split("\n");
  // 마지막 줄의 줄바꿈이 없으면 봇이 더하는 줄이 거기에 붙는다.
  if (lines.pop() !== "") return null;
  const found = new Map<string, string>();
  for (const line of lines) {
    const { sentence, day, id } = LINE.exec(line)?.groups ?? {};
    if (sentence === undefined || day === undefined || id === undefined || UNFIT.test(sentence) || !onCalendar(day) || found.has(id)) return null;
    found.set(id, sentence);
  }
  return found;
}

// 그 번호의 줄을 뺀 글. sentencesIn이 읽은 글에만 쓴다: 꼴이 틀린 줄은 번호를 몰라 남는다.
export const withoutLines = (text: string, noteIds: ReadonlySet<string>): string =>
  text
    .split("\n")
    .filter((line) => !noteIds.has(LINE.exec(line)?.groups?.id ?? ""))
    .join("\n");
