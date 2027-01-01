// 병합된 배운 글(types.ts의 LEARNED_PAGE)의 줄. 꼴의 원본은 지식 저장소의 검사(tools/check.py)이고 봇도 같은 꼴로 짓는다.
const HEAD = ["# 대화에서 배운 것", "", "봇이 아침마다 이 파일에 줄을 더하고 뺍니다. 손으로 고칠 때는 문장만 바꾸고 줄 끝의 번호는 그대로 둡니다.", ""];
const LINE =
  /^- (?<sentence>.{1,200}) \((?:사실|운영 규칙|일하는 방식|추론한 원인), (?:관리자의 말|올리브가 정리한 말), \d{4}-\d{2}-\d{2}(?:, 고칠 글: [^()\n]{1,120})?\) <!-- (?<id>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) -->$/u;

// 번호마다의 문장. 한 줄이라도 어긋나면 null이다: 번호를 읽지 못한 줄이 있으면 어느 번호가 없다고 말할 수 없다.
export function sentencesIn(text: string): ReadonlyMap<string, string> | null {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  // 문장이 하나도 없으면 머리 글의 마지막 빈 줄이 글의 끝과 겹친다.
  if (lines.length === HEAD.length - 1) lines.push("");
  if (HEAD.some((line, at) => lines[at] !== line)) return null;
  const found = new Map<string, string>();
  for (const line of lines.slice(HEAD.length)) {
    const { sentence, id } = LINE.exec(line)?.groups ?? {};
    if (sentence === undefined || id === undefined || found.has(id)) return null;
    found.set(id, sentence);
  }
  return found;
}
