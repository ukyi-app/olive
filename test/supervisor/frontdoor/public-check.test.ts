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

// 비밀의 머리나 이름을 짚는 꼴과, 조각이라 어디까지인지 알 수 없는 tailnet 이름과 주소.
const WITHHELD = /^(?:github_|sk_|private_key|refresh_token)|^tailnet_.*_split/;

test("비밀 꼴의 표본은 통째로 막고, 그 밖에 봇이 막을 표본은 가린 뒤 통과하며, 통과시킬 표본은 한 글자도 바뀌지 않는다", () => {
  for (const { name, text, bot } of SAMPLES) {
    const shown = maskForPublic(text);
    if (bot === null) expect([name, shown]).toEqual([name, text]);
    else if (WITHHELD.test(name)) expect([name, shown]).toEqual([name, null]);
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
    // 보이지 않는 글자가 든 값도 그 끝까지 가린다. 앞 256자 밖이라 제목으로는 걸리지 않는다.
    [`${"가".repeat(300)} 10.0.0\u200b.1 끝`, `${"가".repeat(300)} [masked:private_ip] 끝`],
    // 앞의 주소를 가리면 글이 밀려 긴 숫자가 제목의 끝에서 잘린다. 한 번 더 가려야 나간다.
    [`10.0.0.1 ${"가".repeat(216)} ${"1234567890".repeat(3)} 끝`, `[masked:private_ip] ${"가".repeat(216)} [masked:long_number] 끝`],
  ];
  for (const [text, shown] of cases) expect([text, maskForPublic(text)]).toEqual([text, shown]);
});

test("비밀 꼴이 하나라도 있으면 함께 적힌 값이 무엇이든 null이다", () => {
  const head = plants.PRIVATE_KEY.split("\n")[0]!;
  const token = plants.GITHUB_TOKEN;
  const cases: Readonly<Record<string, string>> = {
    "여러 줄 객체의 값": '"refresh_token": {\n  "value": "plainfakevalue"\n}',
    "함께 온 access_token": '{"access_token":"plainfakevalue","refresh_token":"plainfakevalue2"}',
    "이름이 접속 정보와 함께 가려질 칸": '{"access_token": "plainfakevalue", "refresh_token":"x@10.0.12.34"}',
    "비밀 검사가 이미 가린 값": '{"refresh_token":"[masked:assignment]"}',
    "점으로 이어진 토큰": `${token}.${plants.RANDOM_TOKEN}.${plants.RANDOM_TOKEN}`,
    "끝줄 없는 개인 키": `# ${head}\n# ${plants.PEM_BODY}`,
    "줄을 바꾼 토큰": `${token.slice(0, 28)}\n${token.slice(28)}`,
    "이어야 보이는 토큰": `"${token.slice(0, 12)}" + "${token.slice(12)}"`,
    "영문 낱말 뒤의 쪼갠 토큰(봇은 주소로만 막는다)": `10.0.12.34 key ${token.slice(0, 8)}\u200b${token.slice(8, 12)}" + "${token.slice(12)}`,
    "보이지 않는 글자가 든 토큰": `${token.slice(0, 12)}\u200b${token.slice(12)}`,
    "앞 256자 밖의 토큰": `${"가".repeat(300)} ${token}`,
    "가릴 주소와 함께 온 토큰": `파드 10.0.12.34 의 키는 ${token}`,
  };
  for (const [name, text] of Object.entries(cases)) expect([name, maskForPublic(text)]).toEqual([name, null]);
  // 봇이 통과시키는 글은 바꾸지 않는다.
  const passed = `key ${token.slice(0, 12)}" + "${token.slice(12)}`;
  expect([publicRisk(passed), maskForPublic(passed)]).toEqual([null, passed]);
});

test("쪼갠 tailnet 이름은 바로 보이는 값을 다 가린 뒤에도 남아 null이다", () => {
  expect(maskForPublic(`파드 10.0.12.34, ${sample("tailnet_host_split")}`)).toBeNull();
});

test("접속 정보는 @ 앞의 사용자와 비밀번호를 통째로 가리고, 어디까지인지 알 수 없으면 null이다", () => {
  const pw = "SuperFake!Pw9x";
  const cases: readonly (readonly [string, string | null])[] = [
    [`postgres://admin:${pw}@10.0.3.7:5432/app`, "postgres://[masked:credential]@[masked:private_ip]:5432/app"],
    [`postgres://admin:${pw}@db.example.com/app`, "postgres://[masked:credential]@db.example.com/app"],
    [`redis://:${pw}@${plants.TAILSCALE_IP}`, "redis://[masked:credential]@[masked:tailscale_ip]"],
    [`redis://:${pw}@${plants.TAILNET_HOST}/0`, "redis://[masked:credential]@[masked:tailnet_host]/0"],
    [`접속은 \`admin:${pw}@db.example.com\` 이에요`, "접속은 `[masked:credential]@db.example.com` 이에요"],
    [`jdbc:postgresql://admin:${pw}@10.0.3.7/app`, "[masked:credential]@[masked:private_ip]/app"],
    // 봇의 꼴에 걸리지 않는 주소의 접속 정보도, 다른 값 때문에 막히던 글이면 함께 가린다.
    [`postgres://admin:${pw}@localhost/app, 파드 10.0.3.7`, "postgres://[masked:credential]@localhost/app, 파드 [masked:private_ip]"],
    [`postgres://${plants.RANDOM_TOKEN}@10.0.3.7`, "postgres://[masked:credential]@[masked:private_ip]"],
    // 비밀 검사가 이미 가린 자리.
    ["postgres://[masked:credential]@10.0.3.7/app", "postgres://[masked:credential]@[masked:private_ip]/app"],
    // 접속 정보를 가린 글이 밀려 긴 숫자가 제목의 끝에서 잘린다. 이미 가린 접속 정보를 다시 가리느라 멈추지 않는다.
    [`postgres://admin:${pw}@10.0.3.7 ${"가".repeat(185)} ${"1234567890".repeat(3)}`, `postgres://[masked:credential]@[masked:private_ip] ${"가".repeat(185)} [masked:long_number]`],
    ["postgres://admin:Super/Fake@10.0.3.7/app", null],
    ["postgres://admin:Super@Fake@10.0.3.7/app", null],
    ["postgres://admin:Super\nFake@10.0.3.7/app", null],
    ['"postgres://admin:Super" + "Fake@10.0.3.7/app"', null],
    // 접속 정보가 아닌 콜론과 @.
    ["ghcr.io/fake/app:1.2@sha256:4f1c9a7b 는 http://10.0.3.7:8080 kim@example.com 에서", "ghcr.io/fake/app:1.2@sha256:4f1c9a7b 는 http://[masked:private_ip]:8080 [masked:email] 에서"],
    ["scp a.txt root@10.0.3.7:/tmp/a", "scp a.txt root@[masked:private_ip]:/tmp/a"],
  ];
  for (const [text, shown] of cases) expect([text, maskForPublic(text)]).toEqual([text, shown]);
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
    [".ts", ".net"].join(""), "10.1.2.3 ", "/home/", "/home/u/x ", `${sample("github_token").slice(0, 28)} `, "가나다 10.0.0.1 는 ", "://a:b", "://a:b ", "a:b@c ", "a:b@c",
  ];
  for (const unit of units) {
    for (const end of ["", " x@y.zz", ' "refresh_token":']) {
      const text = unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE - end.length) + end;
      expect(fastest(100, () => maskForPublic(text)), `${unit}${end}`).toBeLessThan(100);
    }
  }
}, 60_000);
