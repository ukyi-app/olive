import { expect, test } from "bun:test";
import { splitLanes } from "./lanes.ts";

test("lanes: 모든 파일이 꼭 한 갈래에 들고, 갈래의 크기는 하나 넘게 차이 나지 않고, 빈 갈래는 없다", () => {
  for (const size of [0, 1, 2, 3, 7, 400]) {
    const files = Array.from({ length: size }, (_, at) => `test/${at}.test.ts`);
    const lanes = splitLanes(files, 2);
    expect([size, lanes.flat().sort()]).toEqual([size, files.toSorted()]);
    expect([size, lanes.length]).toEqual([size, Math.min(size, 2)]);
    const sizes = lanes.map((lane) => lane.length);
    expect([size, size === 0 || Math.max(...sizes) - Math.min(...sizes) <= 1]).toEqual([size, true]);
  }
});
