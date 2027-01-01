// 배운 문장이 관리자가 직접 한 말에서 나왔는가. 저장하기 직전에 묻는 순수 함수다.
// said는 병합 전에도 쓰일 수 있는 등급이라 막는 쪽으로 기운다: 인용이 섞였거나 물은 말이면 arranged로 낮춘다.
// 표본과 막지 못하는 것(let_through)은 test/fixtures/learn-origin.json에 있다.

export type LearnGrade = "said" | "arranged";

export interface OriginWord {
  readonly requestId: string;
  readonly receivedAt: number;
  // 입력 자료의 request 칸이다. quoted와 record에는 남의 글과 올리브의 답이 있어 넘기지 않는다.
  readonly request: string;
}

export interface OriginInput {
  readonly sentence: string;
  readonly basis: readonly string[];
  // 새것부터 하나에서 셋이고 첫째가 지금 말이다.
  readonly words: readonly OriginWord[];
}

export type OriginVerdict =
  | { readonly grade: LearnGrade; readonly sources: readonly string[]; readonly saidAt: number }
  | { readonly refused: "basis_not_found" };

// 이보다 긴 말은 붙여 넣은 글이나 로그로 본다. 잰 값이 아니라 어림이고, 아래의 글자 수와 절반도 그렇다.
const WORD_CHARS = 600;
const WORD_LINES = 5;
// 맞장구를 뗀 근거가 빈칸을 빼고 이보다 짧으면 알려 준 내용이 없다고 본다.
const GROUND_CHARS = 6;
const HEAD_CHARS = 2;

// 앞 글자에 붙는 문자가 이보다 길게 이어지면 뒤를 버린다. 정규화가 이어진 문자의 차례를 바꾸는 시간이 길이의 제곱으로 는다. 30은 유니코드의 스트림 안전 꼴(UAX #15)이 정한 수다.
// 반각 탁점 둘은 \p{M}이 아니지만 풀면 붙는 문자가 된다.
const STACKED = /([\p{M}\uFF9E\uFF9F]{30})[\p{M}\uFF9E\uFF9F]+/gu;
// 보이지 않는 글자는 정규화보다 먼저 뺀다: 남으면 눈에는 같은 두 글이 어긋나고, 자모 사이에 끼면 한 글자로 합쳐지지 않는다.
const plain = (text: string) => text.replace(/\p{DI}+/gu, "").replace(STACKED, "$1").normalize("NFKC").toLowerCase();

// 견주는 꼴. 모델은 굽은 따옴표를 곧게 펴고 굵게 적은 표시를 떼어 옮기곤 한다. 수 사이의 별표는 둔다: 떼면 "2*3"이 "23"의 근거가 된다.
const BOLD = /(?<![a-z0-9*])\*+|(?<!\*)\*+(?![a-z0-9*])/g;
const level = (typed: string) => typed.replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(BOLD, "").replace(/\s+/g, " ").trim();
const flat = (text: string) => level(plain(text));

// 인용이 섞인 말인가. 어디까지가 인용인지는 가르지 않는다: 표식이 겹치거나 짝이 없으면 정할 수 없고, 틀리면 남의 글이 said가 된다.
// 줄 첫머리의 >는 사람을 부른 뒤의 것도 인용이고 비교식(>=)은 아니다. 영어 낱말 속의 작은따옴표(don't)도 아니다.
const QUOTES = /^[ \t]*(?:<@[!&]?\d+>[ \t]*)*>(?!=)|[`《》〈〉❛-❞]|(?!['’])\p{QMark}|(?<![a-z0-9])['’]|['’](?![a-z0-9])/mu;
// 물결표 묶음 하나는 늘인 말끝("네~~")이고, 둘부터는 취소선일 수 있다.
const quotes = (text: string) => QUOTES.test(text) || text.split(/~~+/).length > 2;

// 시각과 화자, 시각과 로그 등급으로 시작하는 줄. 옮겨 온 대화나 로그다.
const STAMPED = new RegExp(
  String.raw`^[ \t]*\[?(?:\d{4}[-./]\d{1,2}[-./]\d{1,2}[ t])?\d{1,2}:\d{2}(?::\d{2}(?:[.,]\d{1,9})?)?(?:z|[+-]\d{2}:?\d{2})?\]?[ \t]+` +
    String.raw`(?:\[?(?:trace|debug|info|warn|warning|error|fatal)\]?(?![a-z0-9])|[^\s:\[\]]{1,20}:(?![/\d]))`,
);

const NAMES = /[a-z0-9]+(?:[._/:@-]+[a-z0-9]+)*/g;
const namesIn = (text: string): readonly string[] => text.match(NAMES) ?? [];

interface ReadWord {
  readonly word: OriginWord;
  // 견주는 꼴.
  readonly text: string;
  readonly quoting: boolean;
  readonly pasted: boolean;
  // 수나 이름의 가운데인 자리.
  readonly inName: ReadonlySet<number>;
  // 자리마다 그 앞에 있는 옮겨 온 줄의 글자 수. 두 자리의 값이 다르면 그 사이에 옮겨 온 줄이 있다.
  readonly stamped: readonly number[];
}
function readWord(word: OriginWord): ReadWord {
  const whole = plain(word.request);
  const text = level(whole);
  const inName = new Set<number>();
  for (const { 0: name, index } of text.matchAll(NAMES)) for (let i = index + 1; i < index + name.length; i++) inName.add(i);
  // 줄마다 맞춘 글을 빈칸 하나로 이으면 text와 같다.
  const stamped = [0];
  for (const line of whole.split(/[\n\r\u2028\u2029]/)) {
    const { length } = level(line);
    if (length === 0) continue;
    const step = STAMPED.test(line) ? 1 : 0;
    for (let i = 0; i < length; i++) stamped.push(stamped.at(-1)! + step);
    stamped.push(stamped.at(-1)!);
  }
  return { word, text, quoting: quotes(whole), pasted: [...whole].length > WORD_CHARS || whole.split("\n").length > WORD_LINES, inName, stamped };
}

interface Place {
  readonly end: number;
  readonly broken: boolean;
}
// 말에서 조각이 있는 자리. 잘린 수나 옮겨 온 줄에서 먼저 맞아도 뒤에 직접 한 말이 있으면 그 자리를 쓴다.
function placeOf({ text, inName, stamped }: ReadWord, piece: string): Place | undefined {
  let first: Place | undefined;
  for (let at = text.indexOf(piece); at >= 0; at = text.indexOf(piece, at + 1)) {
    const end = at + piece.length;
    const broken = inName.has(at) || inName.has(end) || stamped[end] !== stamped[at];
    if (!broken) return { end, broken };
    first ??= { end, broken };
  }
  return first;
}

// NFKC는 ㅇ(U+3147)을 첫소리 자모(U+110B)로 바꾼다.
const YES = /^(?:응|네|예|어|그래|맞아|맞습니다|좋아|알겠어|\u110B\u110B|ok|그렇게 해)(?:요)?(?=[\s,.!~]|$)[\s,.!~]*/u;
function withoutYes(piece: string): string {
  for (let text = piece; ; ) {
    const next = text.replace(YES, "");
    if (next === text) return text;
    text = next;
  }
}

// 조각 뒤로 같은 문장이 물음으로 끝나는가. 쉼표는 문장의 끝이 아니다: "일요일에 쉬는 거지, 맞아?". 낱말 속의 점도 아니다: "v1.2로 도는 거야?". 물음표 바로 앞에 띄어 쓴 말줄임표도 아니다: "맞아… ?".
const ASKS_ON = /^(?:[^.!?❓❔‽]|[.!](?! |$))*(?:[.!] )?[?❓❔‽]/u;
const ASKS = /[?❓❔‽]/u;

const wordsIn = (text: string) => text.split(" ").map((word) => word.replace(/[^\p{L}\p{N}]/gu, "")).filter((word) => word !== "");

export function judgeOrigin({ sentence, basis, words }: OriginInput): OriginVerdict {
  const read = words.map(readWord);
  // 인용이 섞이지 않은 말에서 먼저 찾는다: 섞인 말은 조각이 거기에만 있을 때의 근거다.
  const said = [...read.filter((one) => !one.quoting), ...read.filter((one) => one.quoting)];
  // 배운 턴의 말은 조각이 없어도 늘 든다: 그 말을 잊으면 거기서 배운 문장도 사라져야 한다.
  const used = new Set([words[0]!.requestId]);
  const grounds: string[] = [];
  let firm = true;
  for (const piece of new Set(basis.map(flat))) {
    if (piece === "") return { refused: "basis_not_found" };
    let hit: ReadWord | undefined;
    let place: Place | undefined;
    for (hit of said) if ((place = placeOf(hit, piece)) !== undefined) break;
    if (hit === undefined || place === undefined) return { refused: "basis_not_found" };
    used.add(hit.word.requestId);
    if (hit.quoting || hit.pasted) {
      firm = false;
      continue;
    }
    // 수나 이름의 가운데를 자른 조각("15분까지"에서 옮긴 "5분까지")이거나 옮겨 온 대화나 로그의 줄이다.
    if (place.broken) firm = false;
    // 물은 말은 알려 준 말이 아니다: "백업은 언제 해?"의 낱말로 "백업은 언제나 매일이다"를 지을 수 있다.
    if (ASKS.test(piece) || ASKS_ON.test(hit.text.slice(place.end))) firm = false;
    grounds.push(withoutYes(piece));
  }
  // 다른 조각에 든 조각은 세지 않는다. 같은 글을 잘라 되풀이하면 글자 수가 찬다.
  const ground = grounds.filter((one, at) => one !== "" && !grounds.some((other, i) => i !== at && other.includes(one) && (other !== one || i < at))).join(" ");
  if ([...ground.replaceAll(" ", "")].length < GROUND_CHARS) firm = false;

  const claim = flat(sentence);
  const names = new Set(namesIn(ground));
  if (namesIn(claim).some((name) => !names.has(name))) firm = false;
  // 조사와 말끝이 달라지므로 낱말의 앞 글자만 견준다.
  const needed = wordsIn(claim);
  const found = needed.filter((word) => ground.includes([...word].slice(0, HEAD_CHARS).join("")));
  if (found.length * 2 < needed.length) firm = false;

  const sources = words.filter((word) => used.has(word.requestId));
  return { grade: firm ? "said" : "arranged", sources: sources.map((word) => word.requestId), saidAt: Math.min(...sources.map((word) => word.receivedAt)) };
}