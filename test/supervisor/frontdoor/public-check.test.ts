// 봇이 막을 꼴을 먼저 가리는 자리(public-check.ts)의 시험. 표본 묶음(contracts/fixtures/public-check/samples.json)은 봇 저장소가 사본으로 두고
// 제 scanPublicText로 같은 bot 칸을 대조한다. 여기 bot 칸은 사본(publicRisk)이 아니라 봇의 코드를 돌려 얻은 값이다: 사본에 맞춰 고치지 않는다.
// 표본의 값은 모두 지어낸 것이다. 공용 빌드의 공개 금지 검사가 파일의 글자를 진짜로 보지 않게 어떤 표본은 text를 조각으로 두고 여기서 잇는다.
import { expect, test } from "bun:test";
import { maskForPublic, type PublicRisk, publicRisk } from "../../../src/supervisor/frontdoor/public-check.ts";
import { REPLY_WITHHELD_NOTICE } from "../../../src/supervisor/frontdoor/reply-tool.ts";
import { REPLY_MAX_BYTES } from "../../../src/supervisor/scheduler/result-store.ts";
import { fastest } from "../../fastest.ts";
import { readText } from "../../files.ts";
import * as plants from "../../secret-scan/plants.ts";

interface Sample {
  readonly name: string;
  readonly text: string | readonly string[];
  readonly bot: PublicRisk | null;
}
const SAMPLES = (JSON.parse(await readText("contracts/fixtures/public-check/samples.json")) as Sample[]).map(({ name, text, bot }) => ({ name, text: [text].flat().join(""), bot }));
const sample = (name: string): string => SAMPLES.find((one) => one.name === name)!.text;

test("표본: 이름이 겹치지 않고, 봇이 막는 두 갈래와 통과시키는 글이 모두 있다", () => {
  expect(new Set(SAMPLES.map(({ name }) => name)).size).toBe(SAMPLES.length);
  expect(new Set(SAMPLES.map(({ bot }) => bot))).toEqual(new Set<PublicRisk | null>(["metadata_sensitive", "secret_detected", null]));
});

test("사본의 판정이 표본마다 봇의 판정과 같다", () => {
  expect(SAMPLES.map(({ name, text }) => [name, publicRisk(text)])).toEqual(SAMPLES.map(({ name, bot }) => [name, bot]));
});

test("봇이 막을 표본은 가린 뒤 통과하고, 통과시킬 표본은 한 글자도 바뀌지 않는다", () => {
  for (const { name, text, bot } of SAMPLES) {
    const shown = maskForPublic(text);
    if (bot === null) expect([name, shown]).toEqual([name, text]);
    else expect([name, shown === null || shown === text, publicRisk(shown ?? text)]).toEqual([name, false, null]);
  }
});

test("가린 자리만 바뀌고 무엇을 가렸는지 종류로 남는다", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["파드 web-0 의 주소는 10.0.12.34 이고 🧑‍💻 가 봤어요.", "파드 web-0 의 주소는 [masked:private_ip] 이고 🧑‍💻 가 봤어요."],
    ["http://192.168.0.12:8080/healthz, 172.16.3.4/12", "http://[masked:private_ip]:8080/healthz, [masked:private_ip]/12"],
    ["로그는 /home/fakeuser/logs/app.log 와 /root/.cache/x 에 있어요", "로그는 [masked:home_path]/logs/app.log 와 [masked:home_path]/.cache/x 에 있어요"],
    ["/Users/가짜이름/notes.txt", "[masked:home_path]/notes.txt"],
    ["startedAt 1700000000000000000, 채널 <#123456789012345678>", "startedAt [masked:long_number], 채널 [masked:long_number]"],
    ["문의는 someone@example.com.", "문의는 [masked:email]."],
    ["git clone git@github.com:fake-org/fake-repo.git", "git clone [masked:ssh_user]github.com:fake-org/fake-repo.git"],
    ["typescript@7.0.2 와 user@1000.service", "typescript@[masked:version] 와 user@[masked:unit_instance].service"],
    ["ssh root@10.0.12.34", "ssh root@[masked:private_ip]"],
    [`https://${plants.TAILNET_HOST}:8443/x 와 ${plants.TAILSCALE_IP}`, "https://[masked:tailnet_host]:8443/x 와 [masked:tailscale_ip]"],
    [`키는 ${plants.GITHUB_TOKEN} 이에요`, "키는 [masked:credential] 이에요"],
  ];
  for (const [text, shown] of cases) expect([text, maskForPublic(text)]).toEqual([text, shown]);
});

test("봇의 꼴이 이름이나 머리뿐인 비밀은 그 값까지 가린다", () => {
  const value = "plainfakevalue";
  for (const text of [
    `{"refresh_token":"${value}","ok":1}`,
    `{"refresh_token": "a\\"${value}", "ok":1}`,
    `{\\"refresh_token\\": \\"${value}\\"}`,
    `{'refresh_token': b'${value}'}`,
    `"refresh_token":\n    "${value}"`,
    `"refresh_token": |\n  ${value}\n끝`,
    `"refresh_token": ["x", "${value}"]`,
    `"refresh_token": ${value}`,
  ]) {
    const shown = maskForPublic(text)!;
    expect([text, shown.includes(value), shown.includes("[masked:refresh_token]")]).toEqual([text, false, true]);
  }
  const lines = Array(4).fill(plants.PEM_BODY).join("\n");
  const head = plants.PRIVATE_KEY.split("\n")[0]!;
  expect(maskForPublic(`앞\n${plants.PRIVATE_KEY}\n뒤`)).toBe("앞\n[masked:credential]\n뒤");
  // 끝줄이 잘린 키.
  expect(maskForPublic(`앞\n${head}\n${lines}\n뒤 글`)).toBe("앞\n[masked:credential]\n뒤 글");
});

test("쪼갠 토큰과 이름은 조각을 이은 자리를 마저 가리고, 앞뒤의 글은 남긴다", () => {
  for (const [joint, size] of [['" + "', 12], ['" +\n  "', 7], ["\n", 10], ["\\n", 10]] as const) {
    const pieces = plants.GITHUB_TOKEN.match(new RegExp(`.{1,${size}}`, "g"))!;
    const shown = maskForPublic(`앞 "${pieces.join(joint)}" 뒤`);
    expect([joint, shown]).toEqual([joint, '앞 "[masked:credential]" 뒤']);
  }
  // 봇의 꼴은 앞 줄만으로 깨진다. 줄이 바뀐 뒤의 나머지가 나가지 않는다.
  expect(maskForPublic(`${sample("github_token").slice(0, 28)}\nq7Xn2Vb9Lk4T\n다음 줄`)).toBe("[masked:credential]\n다음 줄");
  // JSON의 다음 칸은 토큰의 조각이 아니다.
  expect(maskForPublic(`{"a":"${plants.GITHUB_TOKEN}","name":"web"}`)).toBe('{"a":"[masked:credential]","name":"web"}');
  expect(maskForPublic(`첫 줄 the host\n${sample("tailnet_host_split")}\n끝 줄`)).toBe("첫 줄 the host\n[masked:tailnet_host]\n끝 줄");
});

test("되풀이해 가려도 걸리는 글은 null이다", () => {
  // 봇은 앞 256자를 제목으로 따로 본다. 제목의 끝에 걸친 이름을 가리면 글이 당겨져 다음 이름이 같은 자리에 온다. 이것을 열 번 잇는다.
  const suffix = [".ts", ".net"].join("");
  const mark = "[masked:tailnet_host] ".length;
  const text = Array.from({ length: 10 }, (_, at) => `${"a".repeat(256 - suffix.length - at * mark)}${suffix}work `).join("");
  expect(publicRisk(text)).toBe("secret_detected");
  expect(maskForPublic(text)).toBeNull();
});

test("가림 표시와 안내 글은 봇의 판정에 걸리지 않는다", () => {
  expect([sample("marks"), REPLY_WITHHELD_NOTICE].map(publicRisk)).toEqual([null, null]);
});

// 답 글의 상한(src/supervisor/scheduler/result-store.ts의 REPLY_MAX_BYTES)의 두 배다. 상한 길이에서는 제곱으로 느려진 코드도 100ms에 겨우 든다.
test("답 글 상한의 두 배인 글에서 판정과 가리기가 100ms 안에 끝난다", () => {
  const SIZE = 2 * REPLY_MAX_BYTES;
  const units = [
    "a", "a-", "a.", "a%+-", "1", "a@", "a@b.", "a@b.c ", "-----BEGIN A", sample("private_key_head_only"), '"refresh_token" ', '"refresh_token":', "sk-", "sk-a ", "a ", "\u200b",
    [".ts", ".net"].join(""), "10.1.2.3 ", "/home/", "/home/u/x ", `${sample("github_token").slice(0, 28)} `, 'aA1bB2cC3" + "', "가나다 10.0.0.1 는 ",
  ];
  for (const unit of units) {
    for (const end of ["", " x@y.zz", ' "refresh_token":']) {
      const text = unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE - end.length) + end;
      expect(fastest(100, () => maskForPublic(text)), `${unit}${end}`).toBeLessThan(100);
    }
  }
}, 60_000);
