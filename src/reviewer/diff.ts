// 두 글의 줄 단위 차이. 바뀐 줄과 그 둘레만 내고, 낸 것과 기준 글로 새 글을 똑같이 다시 만들 수 있다.
export const CONTEXT_LINES = 3;
// 이보다 많이 고친 자리는 줄을 맞춰 보지 않고 통째로 지우고 더한 것으로 낸다. 맞추는 시간과 기억이 이 수의 제곱으로 는다.
const EDITS_MAX = 1_000;

export interface DiffLine {
  // 1부터 센 줄 번호. 더한 줄은 old가, 지운 줄은 new가 null이다.
  readonly old: number | null;
  readonly new: number | null;
  // 줄바꿈(LF)까지 든 글. 파일의 마지막 줄에는 없을 수 있다.
  readonly text: string;
}
export type Hunk = readonly DiffLine[];

export const linesOf = (text: string): readonly string[] => (text === "" ? [] : text.split(/(?<=\n)/));

// 지우고 더한 줄이 maxChanged를 넘으면 줄을 늘어놓기 전에 null을 낸다.
export function diffLines(before: string, after: string, maxChanged: number): readonly Hunk[] | null {
  const [a, b] = [linesOf(before), linesOf(after)];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let [aEnd, bEnd] = [a.length, b.length];
  while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd--;
    bEnd--;
  }
  const [gone, fresh] = [new Uint8Array(a.length), new Uint8Array(b.length)];
  if (!align(a.slice(start, aEnd), b.slice(start, bEnd), gone.subarray(start), fresh.subarray(start))) {
    gone.fill(1, start, aEnd);
    fresh.fill(1, start, bEnd);
  }
  const count = (marks: Uint8Array) => marks.reduce((sum, mark) => sum + mark, 0);
  return count(gone) + count(fresh) > maxChanged ? null : hunksOf(a, b, gone, fresh);
}

function hunksOf(a: readonly string[], b: readonly string[], gone: Uint8Array, fresh: Uint8Array): Hunk[] {
  const hunks: DiffLine[][] = [];
  let hunk: DiffLine[] | null = null;
  let [i, j] = [0, 0];
  while (true) {
    let same = 0;
    while (i + same < a.length && gone[i + same] === 0 && fresh[j + same] !== 1) same++;
    const kept = (from: number, to: number) => a.slice(i + from, i + to).map((text, at) => ({ old: i + from + at + 1, new: j + from + at + 1, text }));
    const isLast = i + same === a.length && j + same === b.length;
    if (hunk !== null && (isLast || same > 2 * CONTEXT_LINES)) {
      hunk.push(...kept(0, Math.min(same, CONTEXT_LINES)));
      hunk = null;
    } else hunk?.push(...kept(0, same));
    if (isLast) return hunks;
    if (hunk === null) hunks.push((hunk = kept(Math.max(0, same - CONTEXT_LINES), same)));
    i += same;
    j += same;
    for (; gone[i] === 1; i++) hunk.push({ old: i + 1, new: null, text: a[i]! });
    for (; fresh[j] === 1; j++) hunk.push({ old: null, new: j + 1, text: b[j]! });
  }
}

// 가장 적게 지우고 더하는 길을 찾아 표시한다(Myers의 O(ND) 방법). EDITS_MAX 안에 없으면 false이고 아무것도 표시하지 않는다.
function align(a: readonly string[], b: readonly string[], gone: Uint8Array, fresh: Uint8Array): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const max = Math.min(a.length + b.length, EDITS_MAX);
  // reach[k + max + 1]: 대각선 k(= x - y)에서 가장 멀리 간 x.
  const reach = new Int32Array(2 * max + 3);
  const rounds: Int32Array[] = [];
  const isDown = (row: Int32Array, k: number, d: number) => k === -d || (k !== d && row[d + k - 1]! < row[d + k + 1]!);
  for (let d = 0; d <= max; d++) {
    // 앞 차례의 -d..d 자리. 되짚을 때 이것만 본다.
    const row = reach.slice(max + 1 - d, max + 2 + d);
    rounds.push(row);
    for (let k = -d; k <= d; k += 2) {
      let x = d === 0 ? 0 : isDown(row, k, d) ? row[d + k + 1]! : row[d + k - 1]! + 1;
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x++;
      reach[max + 1 + k] = x;
      if (x < a.length || x - k < b.length) continue;
      for (let [step, at] = [d, k]; step > 0; step--) {
        const from = rounds[step]!;
        const down = isDown(from, at, step);
        at += down ? 1 : -1;
        const reached = from[step + at]!;
        if (down) fresh[reached - at] = 1;
        else gone[reached] = 1;
      }
      return true;
    }
  }
  return false;
}
