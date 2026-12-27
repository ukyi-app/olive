// 자료를 만드는 동안 늘어난 최고 메모리를 표본마다 새 프로세스에서 잰다. 최고값은 내려가지 않아 한 프로세스에서 두 표본을 재면 뒤의 것이 가려진다.
import { root } from "../files.ts";
import { file, inputOf, materialOf } from "./support.ts";

// 이스케이프하면 여섯 배가 되는 글자.
const HIDDEN_LINE = "\x7f".repeat(1_047_000);
const samples = {
  added: () => inputOf([], [{ path: "x", to: HIDDEN_LINE }]),
  rules: () => inputOf([file("AGENTS.md", HIDDEN_LINE)], [{ path: "x", to: "x\n" }]),
  context: () => inputOf([file("x", `${HIDDEN_LINE}\n끝\n`)], [{ path: "x", to: `${HIDDEN_LINE}\n고침\n` }]),
  deleted: () => inputOf([file("x", "ab\n".repeat(2_500_000))], [{ path: "x", to: null }]),
};

const name = process.argv[2] as keyof typeof samples | undefined;
if (name === undefined) {
  const grown = Object.keys(samples).map((sample) => {
    const child = Bun.spawnSync([process.execPath, import.meta.path, sample], { cwd: root, env: { PATH: process.env.PATH ?? "" } });
    return [sample, JSON.parse(child.stdout.toString())];
  });
  console.log(JSON.stringify(Object.fromEntries(grown)));
} else {
  const input = samples[name]();
  const before = process.resourceUsage().maxRSS;
  const { omitted } = materialOf(input);
  console.log(JSON.stringify({ omitted: omitted.length, kib: process.resourceUsage().maxRSS - before }));
}
