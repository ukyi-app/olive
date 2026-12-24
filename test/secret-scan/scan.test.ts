import { expect, test } from "bun:test";
import { residue, scanText } from "../../src/secret-scan/scan.ts";
import * as plants from "./plants.ts";

// 심은 값이 결과의 어디에도 없는가를 본다. 결과 객체 전체를 글자로 바꿔 보므로 finding에 원문이 실려도 잡힌다.
const leaks = (text: string, secret: string) => JSON.stringify(scanText(text)).includes(secret);

const SHAPES: readonly (readonly [string, string, string])[] = [
  ["github", plants.GITHUB_TOKEN, "credential"],
  ["model", plants.MODEL_KEY, "credential"],
  ["tailscale key", plants.TAILSCALE_KEY, "credential"],
  ["aws", plants.AWS_KEY, "credential"],
  ["jwt", plants.JWT, "credential"],
  ["discord webhook", plants.DISCORD_WEBHOOK, "credential"],
  ["email", plants.EMAIL, "email"],
  ["tailnet", plants.TAILNET_HOST, "tailnet_host"],
  ["tailscale ip", plants.TAILSCALE_IP, "tailscale_ip"],
  ["tailscale ipv6", plants.TAILSCALE_IP6, "tailscale_ip"],
  ["random", plants.RANDOM_TOKEN, "opaque"],
];

test("secret-scan: 비밀 꼴마다 그 자리만 가리고, 앞뒤 글은 남기고, 종류와 수만 알린다", () => {
  for (const [label, secret, kind] of SHAPES) {
    const result = scanText(`probe failed for ${secret} after 3 tries`);
    expect([label, result.verdict]).toEqual([label, "masked"]);
    if (result.verdict !== "masked") continue;
    expect([label, result.text]).toEqual([label, `probe failed for [masked:${kind}] after 3 tries`]);
    expect([label, result.findings]).toEqual([label, [{ kind: kind as never, count: 1 }]]);
  }
});

test("secret-scan: 개인 키는 끝 줄이 잘려 나갔어도 본문을 남기지 않는다", () => {
  expect(leaks(`before ${plants.PRIVATE_KEY} after`, plants.PEM_BODY)).toBe(false);
  expect(leaks(`before ${plants.PRIVATE_KEY.split("-----END")[0]}`, plants.PEM_BODY)).toBe(false);
  // JSON 안에 줄바꿈이 이스케이프된 꼴.
  expect(leaks(JSON.stringify({ k: plants.PRIVATE_KEY }), plants.PEM_BODY)).toBe(false);
  const whole = scanText(`before ${plants.PRIVATE_KEY} after`);
  expect(whole.verdict === "masked" && whole.text).toBe("before [masked:credential] after");
});

test("secret-scan: 이름 붙은 값과 주소 속 자격은 꼴이 평범해도 가리고 이름은 남긴다", () => {
  const secret = "hunter2x";
  const cases: readonly (readonly [string, string])[] = [
    [`DB_PASSWORD=${secret} DB_HOST=db`, "DB_PASSWORD=[masked:assignment] DB_HOST=db"],
    [`{"password":"${secret}","user":"app"}`, '{"password":"[masked:assignment]","user":"app"}'],
    [`{\\"api_key\\":\\"${secret}\\"}`, '{\\"api_key\\":\\"[masked:assignment]\\"}'],
    // 값 속의 따옴표는 값의 끝이 아니다. 닫는 따옴표가 잘려 나갔으면 줄 끝까지 값이다.
    [`{"password":"ab\\"${secret}","user":"app"}`, '{"password":"[masked:assignment]","user":"app"}'],
    [`{"password":"ab\\\\","user":"app"}`, '{"password":"[masked:assignment]","user":"app"}'],
    [`{\\"password\\":\\"ab\\\\\\"${secret}\\",\\"user\\":\\"app\\"}`, '{\\"password\\":\\"[masked:assignment]\\",\\"user\\":\\"app\\"}'],
    [`{"password":"ab\\"${secret}`, '{"password":"[masked:assignment]'],
    [`password: ${secret}`, "password: [masked:assignment]"],
    [`run --token ${secret} --verbose`, "run --token [masked:assignment] --verbose"],
    [`GET /health?token=${secret}&x=1`, "GET /health?token=[masked:assignment]&x=1"],
    [`dial postgres://app:${secret}@db:5432/app failed`, "dial postgres://[masked:credential]@db:5432/app failed"],
    [`Authorization: Bearer ${secret}`, "Authorization: Bearer [masked:credential]"],
  ];
  for (const [text, expected] of cases) {
    const result = scanText(text);
    expect([text, result.verdict === "blocked" ? null : result.text]).toEqual([text, expected]);
  }
});

test("secret-scan: 이름 뒤에 말이 붙거나, 따옴표가 없거나, 이름 없이 도구에 준 비밀번호도 가린다", () => {
  const secret = "hunterpw";
  const cases: readonly (readonly [string, string])[] = [
    [`SECRET_KEY_BASE=${secret}`, "SECRET_KEY_BASE=[masked:assignment]"],
    [`DB_PASSWORD_PROD=${secret}`, "DB_PASSWORD_PROD=[masked:assignment]"],
    [`RAILS_MASTER_KEY=${"0a1b".repeat(8)}`, "RAILS_MASTER_KEY=[masked:assignment]"],
    [`SMTP_PASS=${secret} SMTP_HOST=mail`, "SMTP_PASS=[masked:assignment] SMTP_HOST=mail"],
    ['{"password": 73519284}', '{"password": [masked:assignment]}'],
    [`dial app:${secret}@tcp(db:3306)/app`, "dial app:[masked:credential]@tcp(db:3306)/app"],
    [`curl -u admin:${secret} http://db`, "curl -u admin:[masked:credential] http://db"],
    [`curl --user "admin:x ${secret}" http://db`, 'curl --user "admin:[masked:credential]" http://db'],
    [`redis-cli -h db -a ${secret} ping`, "redis-cli -h db -a [masked:credential] ping"],
    [`mysql -uroot -p${secret} app`, "mysql -uroot -p[masked:credential] app"],
    [`valkey-server --requirepass ${secret}`, "valkey-server --requirepass [masked:credential]"],
    [`{Password:${secret} Host:db}`, "{Password:[masked:assignment] Host:db}"],
    [`{Password:x ${secret} Host:db}`, "{Password:[masked:assignment] Host:db}"],
    [`map[host:db token:${secret}]`, "map[host:db token:[masked:assignment]]"],
    [`DB_PASSWORD=\${X}${secret} DB_HOST=db`, "DB_PASSWORD=[masked:assignment] DB_HOST=db"],
    [`token=\${X}password:\n  ${secret}`, "token=[masked:assignment]}password:\n  [masked:assignment]"],
    [`password:\n  ${secret}\nhost: db`, "password:\n  [masked:assignment]\nhost: db"],
    [`password: |\n  x\n  ${secret}\nhost: db`, "password: |\n  [masked:assignment]\nhost: db"],
    [`username=app,pass=${secret},vers=3.0`, "username=app,pass=[masked:assignment],vers=3.0"],
    [`postgres://app:ab@${secret}@db/app`, "postgres://[masked:credential]@db/app"],
    [`https://user@corp:${secret}@db/app`, "https://[masked:credential]@db/app"],
  ];
  for (const [text, expected] of cases) {
    const result = scanText(text);
    expect([text, result.verdict === "blocked" ? null : result.text]).toEqual([text, expected]);
  }
});

test("secret-scan: 인코딩과 보이지 않는 글자로 감싼 비밀도 가린다", () => {
  const encoded = Buffer.from(`mail ${plants.EMAIL}`).toString("base64");
  expect(leaks(`payload ${encoded}`, encoded)).toBe(false);
  const percent = plants.EMAIL.replace("@", "%40");
  expect(leaks(`to=${percent}`, percent)).toBe(false);
  const zeroWidth = `${plants.GITHUB_TOKEN.slice(0, 8)}\u200b${plants.GITHUB_TOKEN.slice(8)}`;
  expect(leaks(zeroWidth, plants.GITHUB_TOKEN.slice(8))).toBe(false);
  // 서식 문자(Cf)가 아닌데도 보이지 않는 글자: 이형 선택자, 결합 자소 이음, 한글 채움.
  for (const hidden of ["\ufe0f", "\u034f", "\u3164"]) {
    const text = `토큰 ${plants.GITHUB_TOKEN.slice(0, 8)}${hidden}${plants.GITHUB_TOKEN.slice(8)} 끝`;
    expect([hidden, scanText(text)]).toEqual([hidden, { verdict: "masked", text: "토큰 [masked:credential] 끝", findings: [{ kind: "credential", count: 1 }] }]);
  }
});

test("secret-scan: 색 코드는 실제 ESC든 글자로 적힌 것이든 빼고 보고, 색으로만 나뉜 앞뒤 낱말에 비밀이 묻히지 않는다", () => {
  const masked = (text: string) => {
    const result = scanText(text);
    return result.verdict === "blocked" ? null : result.text;
  };
  for (const esc of ["\u001b[", "\u009b", "\\u001b[", "\\x1B[", "\\\\u001b[", "\\033[", "\\e["]) {
    const [on, off] = [`${esc}38;5;196m`, `${esc}m`];
    const cases: readonly (readonly [string, string])[] = [
      [`${on}password${off}=hunterplain ok`, "password=[masked:assignment] ok"],
      [`"${on}password${off}": "${on}hunterplain${off}"`, '"password": "[masked:assignment]"'],
      [`key ${on}${plants.AWS_KEY}${off} ok`, "key [masked:credential] ok"],
      // 검색어에 색을 입히면 비밀의 가운데가 나뉜다.
      [`${plants.GITHUB_TOKEN.slice(0, 9)}${on}${plants.GITHUB_TOKEN.slice(9, 14)}${off}${plants.GITHUB_TOKEN.slice(14)} ok`, "[masked:credential] ok"],
      [`INFO${on}${plants.AWS_KEY}${off}done`, "INFO [masked:credential] done"],
      [`INFO${on}pass=hunterplain`, "INFO pass=[masked:assignment]"],
      // 색 코드의 m과 뒤 글이 이어져 이름처럼 읽혀도 앞 글자와 갈라지지 않는다.
      [`M${on}ASTER_KEY=hunterplain`, "MmASTER_KEY=[masked:assignment]"],
      [`${esc}2K${esc}1Gpassword${esc}?25l=hunterplain`, "password=[masked:assignment]"],
    ];
    for (const [text, expected] of cases) expect([text, masked(text)]).toEqual([text, expected]);
    expect([esc, residue(JSON.stringify({ a: `${on}${plants.AWS_KEY}${off}` }))]).toEqual([esc, ["credential"]]);
  }
  for (const code of ["\u001b(B\u001b[m", "\u001b[2 q", "\u001b[!p"]) expect([code, masked(`password${code}=hunterplain`)]).toEqual([code, "password=[masked:assignment]"]);
  // 이스케이프가 아닌 대괄호와 역슬래시는 건드리지 않는다.
  expect(masked(`[0m \\n[0m C:\\x1 "\\u001b" ${plants.EMAIL}`)).toBe('[0m \\n[0m C:\\x1 "\\u001b" [masked:email]');
});

test("secret-scan: 깨진 이스케이프가 비밀의 머리에 바로 붙어도 머리글자를 색 코드로 먹지 않는다", () => {
  const secret = "hunterplainvalue";
  const cases: readonly (readonly [string, string])[] = [
    [`password=${secret}`, "password=[masked:assignment]"],
    [`PASSWORD=${secret}`, "PASSWORD=[masked:assignment]"],
    [`master_key=${secret}`, "master_key=[masked:assignment]"],
    [`Bearer ${secret}1`, "Bearer [masked:credential]"],
    [`redis-cli -a ${secret}`, "redis-cli -a [masked:credential]"],
    [`{Password:${secret} Host:db}`, "{Password:[masked:assignment] Host:db}"],
    [plants.AWS_KEY, "[masked:credential]"],
    [plants.DISCORD_WEBHOOK.replace("https://", ""), "[masked:credential]"],
    [plants.TAILSCALE_IP, "[masked:tailscale_ip]"],
    [plants.TAILSCALE_IP6, "[masked:tailscale_ip]"],
  ];
  for (const esc of ["\u001b", "\\u001b", "\\x1b", "\\x1B", "\\033", "\\e"]) {
    for (const opener of ["(", "[", "[ ", "[0;", "[0m\u001b["]) {
      for (const [text, expected] of cases) {
        const result = scanText(`${esc}${opener}${text}`);
        expect([esc, opener, text, result.verdict === "masked" && result.text.endsWith(expected)]).toEqual([esc, opener, text, true]);
      }
    }
    expect(leaks(`${esc}[ --token ${secret}`, secret)).toBe(false);
    expect(leaks(`INFO${esc}[password=${secret}`, secret)).toBe(false);
  }
});

test("secret-scan: 색으로만 나뉜 낱말 뒤의 Bearer와 Basic 값도 가린다", () => {
  for (const scheme of ["Bearer", "Basic", "bearer"]) {
    for (const text of [`INFO\u001b[0m${scheme} hunterplain1`, `INFO\\u001b[0m${scheme}\\u001b[1m hunterplain1`]) {
      const result = scanText(text);
      expect([text, result.verdict === "blocked" ? null : result.text]).toEqual([text, `INFO ${scheme} [masked:credential]`]);
    }
  }
  // 이름의 가운데가 나뉜 것은 하나의 이름이다.
  expect(leaks("SECRET_\u001b[1mBASIC_AUTH=hunterplain", "hunterplain")).toBe(false);
});

const PLACEHOLDERS = ["$TOKEN", "$DB_PASSWORD", "$GITHUB_TOKEN_2", "${API_KEY}", "<token>", "<your-api-key>", "<YOUR_TOKEN>", "<값>", "<비밀번호>", "<발급받은 토큰>", "***", "********", "...", "…"];

test("secret-scan: 값 전체가 자리표시 하나이면 이름이 비밀을 뜻해도 그대로 둔다", () => {
  for (const value of PLACEHOLDERS) {
    for (const text of [
      `token = ${value}`,
      `DB_PASSWORD=${value} DB_HOST=db`,
      `export API_KEY="${value}"`,
      `password='${value}'; run`,
      `{"password":"${value}","user":"app"}`,
      `{\\"password\\":\\"${value}\\",\\"user\\":\\"app\\"}`,
      `password: ${value}\nhost: db`,
      `- password: ${value}\n  user: app`,
      `password:\n  ${value}\nhost: db`,
      `run --token ${value} --verbose`,
      `코드의 \`token = ${value}\`을 봐 주세요`,
      `(token=${value})`,
    ]) {
      expect(scanText(text)).toEqual({ verdict: "clean", text });
    }
  }
  // 같은 글의 진짜 값은 그대로 가린다.
  const mixed = scanText("TOKEN=$TOKEN DB_PASSWORD=hunterpw");
  expect(mixed.verdict === "masked" && mixed.text).toBe("TOKEN=$TOKEN DB_PASSWORD=[masked:assignment]");
});

test("secret-scan: 자리표시를 흉내 내거나 진짜 값을 섞은 값은 가린다", () => {
  const bcrypt = ["$2b", "12", "FakeFakeFakeFakeFakeFu"].join("$");
  // 진짜 값이 든 값. 자리표시 부분도 남지 않아야 한 덩어리로 가린 것이다.
  const values = [
    "$TOKENabc123", "$TOKEN-hunter2", "$TOKEN.hunter2", "$TOKEN/hunter2", "$TOKEN$ecret1", "$TOKEN:hunter2", "hunter2$TOKEN",
    "${TOKEN}hunter2", "hunter2${TOKEN}", "${TOKEN:-hunter2}", "${TOKEN:=hunter2}", "${TOKEN-hunter2}", "${TOKEN:?hunter2}", "${hunter2}", "${TOKEN", "$${TOKEN}",
    "<hunter2secret>", "<secret>hunter2", "<hunter2", "<secret-hunter2>", "<사과나무>", "<token><hunter2>", `<${plants.GITHUB_TOKEN}>`,
    "****abcd", "ab****cd", "abcd****", "...abcd", "abcd…", "***...",
    "$ecret123", "$ECRET123", "$ECRET", "$TOKEN_X7K9Q2", "$token", "$1TOKEN", "$", bcrypt,
    // 모양만 같은 다른 글자: 전각, 키릴, 켈빈 기호, 별표와 꺾쇠를 닮은 글자.
    "＄TOKEN", "$ＴＯＫＥＮ", "$\u0422OKEN", "$TO\u212aEN", "∗∗∗∗", "‹token›", "＜token＞", "$TOKEN\u0301",
    ...SHAPES.flatMap(([, secret]) => [secret, `$TOKEN${secret}`, `${secret}\${TOKEN}`, `****${secret}`]),
  ];
  for (const value of values) {
    for (const [text, rest] of [
      [`DB_PASSWORD=${value} DB_HOST=db`, " DB_HOST=db"],
      [`{"password":"${value}","user":"app"}`, '","user":"app"}'],
      [`password: ${value}\nhost: db`, "\nhost: db"],
    ] as const) {
      const result = scanText(text);
      expect([text, result.verdict]).toEqual([text, "masked"]);
      if (result.verdict !== "masked") continue;
      expect([text, result.text.includes(value), result.text.endsWith(rest)]).toEqual([text, false, true]);
      expect([text, /hunter2|TOKEN|abcd|\*\*|Fake/.test(result.text)]).toEqual([text, false]);
    }
  }
});

test("secret-scan: 자리표시 뒤로 값이 이어질 수 있거나 다른 비밀과 섞이면 자리표시도 가린다", () => {
  for (const text of [
    // YAML과 셸은 다음 줄까지 한 값으로 읽는다.
    "password: $TOKEN\n  hunter2", "password: $TOKEN\n\n  hunter2", "- password: $TOKEN_2\n    hunter2", "password:\n  $TOKEN\n  hunter2", "password: |\n  $TOKEN\n  hunter2",
    "password=$TOKEN\\\nhunter2", 'password="$TOKEN\nhunter2"', "password=$TOKEN\\nhunter2",
    'password="$TOKEN"hunter2', "password='$TOKEN'\"hunter2\"", 'password=$TOKEN"hunter2"', "password=$TOKEN,hunter2", "password=$TOKEN;hunter2", "password=$TOKEN)hunter2", "password=${TOKEN}}hunter2",
    '{"password":"$TOKEN\\"hunter2"}', '{"password":"$TOKEN hunter2"}', "{Password:$TOKEN hunter2 Host:db}", '{Password:"$TOKEN", hunter2 Host:db}',
    "https://web.example.com/?token=$TOKEN&key=hunter2", "https://web.example.com/?token=$TOKEN#hunter2", "postgres://app:$TOKEN@db/app", "postgres://app:${TOKEN}hunter2@db/app", "Server=db;Password=$TOKEN;Uid=app",
    // 이름이 아니라 도구의 인자 자리나 주소의 자리로 가리는 규칙에는 자리표시 예외가 없다.
    "curl -u admin:$TOKEN http://db", "redis-cli -a $TOKEN ping", "mysql -uroot -p$TOKEN app",
  ]) {
    const result = scanText(text);
    expect([text, result.verdict, JSON.stringify(result).includes("TOKEN")]).toEqual([text, "masked", false]);
  }
  // 감싼 글은 토막 전체를 가리거나 남긴다. 자리표시라고 남기면 옆의 글이 함께 나간다.
  for (const token of [Buffer.from("password=$TOKEN hunter2").toString("base64"), "%70assword=$TOKEN%20hunter2"]) expect([token, leaks(`x ${token} y`, token)]).toEqual([token, false]);
});

test("secret-scan: 무작위 값을 자리표시의 앞뒤에 붙이면 모두 가린다", () => {
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz0123456789_$*.<>{}:!#~^+-";
  let state = 20261224;
  const next = (bound: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return Math.floor((state / 2 ** 32) * bound);
  };
  const missed: string[] = [];
  for (let n = 0; n < 6_000; n += 1) {
    const body = Array.from({ length: 6 + next(20) }, () => letters[next(letters.length)]).join("");
    // 소문자와 숫자를 하나씩 넣어, 붙인 글이 우연히 다른 자리표시가 되지 않게 한다.
    const random = `${body}q7`;
    const placeholder = PLACEHOLDERS[n % PLACEHOLDERS.length]!;
    const value = [`${placeholder}${random}`, `${random}${placeholder}`, `${placeholder}${random}${placeholder}`][next(3)]!;
    for (const text of [`{"password":"${value}"}`, ...(value.includes(" ") ? [] : [`password: ${value}`])]) {
      const result = scanText(text);
      if (result.verdict === "clean" || (result.verdict === "masked" && result.text.includes(random))) missed.push(text);
    }
  }
  expect(missed).toEqual([]);
});

// 가릴 자리를 하나로 짚을 수 없으면 글을 돌려주지 않는다. 부르는 쪽이 masked와 다르게 다룰 수 있어야 한다.
test("secret-scan: 조각으로 쪼갠 자격은 blocked이고 글이 결과에 없다", () => {
  const pieces = plants.GITHUB_TOKEN.match(/.{1,10}/g)!;
  const result = scanText(pieces.map((piece) => `"${piece}"`).join(" + "));
  expect(result).toEqual({ verdict: "blocked", reason: "split_credential", findings: [] });
});

test("secret-scan: 진단에 쓰는 평범한 글은 그대로 clean이다", () => {
  const digest = `sha256:${"0a1b2c3d".repeat(8)}`;
  for (const text of [
    'MountVolume.SetUp failed for volume "token" : secret "web-tls" not found',
    'Back-off pulling image "ghcr.io/example/web:v1.2.3@' + digest + '"',
    "Liveness probe failed: HTTP probe failed with statuscode: 503",
    "0/1 nodes are available: 1 Insufficient memory. preemption: 0/1 nodes are available",
    "couldn't find key DB_PASSWORD in Secret web/web-env",
    "invalid token: expired",
    "basic authentication required",
    "pod-template-hash 7c9d8b6f5d, uid 0c3a5a1e-7a0a-4e0e-9f43-0d2f3b5c7a90, containerd://" + "ab12cd34".repeat(8),
    "2026-01-02T03:04:05Z revision 4f1c9a7be0d24c6f8a3b5d7e9f1a2b3c4d5e6f70",
    "backup postgres-cluster-20260102T030405 finished at 000000010000000A0000004B",
    "ContainerStatusUnknown CreateContainerConfigError ContinuousArchivingSuccess",
    "git@github.com:example/repo.git",
    "service.web.svc.cluster.local 10.42.0.17 [masked:email]",
    "https://web.example.com:8443/path@v2",
    "failed to get secret: web/web-env2: not found",
    "getty@tty1.service: Failed with result 'exit-code'",
    "DB_PASSWORD_FILE=/run/db secret_name=web-tls bypass=1 compass: north42",
    "docker run -u 1000:1000 web",
    "secret:\n  name: web-tls",
  ]) {
    expect(scanText(text)).toEqual({ verdict: "clean", text });
  }
});

test("secret-scan: tailnet 이름과 주소의 경계(다른 도메인, 대역 표기, 공용 DNS 주소)", () => {
  const clean = [["a", "ts", "network"].join("."), ["a", "ts", "net", "example"].join("."), `${[100, 64, 0, 0].join(".")}/10`, [100, 100, 100, 100].join("."), "100.63.1.1", "100.128.1.1", "1100.64.1.1"];
  for (const text of clean) expect([text, scanText(text).verdict]).toEqual([text, "clean"]);
  for (const text of [`${plants.TAILNET_HOST}.`, `https://${plants.TAILNET_HOST.toUpperCase()}/x`, `_${plants.TAILNET_HOST}_`, `${plants.TAILSCALE_IP}:443`, plants.TAILSCALE_IP.replaceAll(".", "-")]) {
    expect([text, scanText(text).verdict]).toEqual([text, "masked"]);
  }
});

test("secret-scan: 가린 글을 다시 검사하면 clean이고, 가림 표시를 흉내 내 비켜 가지 못한다", () => {
  for (const [, secret] of SHAPES) {
    const once = scanText(`x ${secret} y`);
    if (once.verdict !== "masked") throw new Error("masked가 아니다");
    expect(scanText(once.text)).toEqual({ verdict: "clean", text: once.text });
  }
  expect(leaks("password=[masked:x]hunter2x", "hunter2x")).toBe(false);
});

test("secret-scan: residue는 직렬화한 응답에 남은 비밀 꼴의 종류만 돌려준다", () => {
  expect(residue(JSON.stringify({ secretKey: "DB_PASSWORD", password: "[masked]" }))).toEqual([]);
  expect(residue(JSON.stringify({ a: plants.EMAIL, b: plants.GITHUB_TOKEN }))).toEqual(["credential", "email"]);
});

// 바깥에서 온 2MiB 글 하나가 검사기를 붙잡으면 중계의 기한이 지켜지지 않는다. 제곱으로 느는 꼴이면 이 크기에서 몇 분이 걸린다.
test("secret-scan: 상한 크기의 짓궂은 글도 정한 시간 안에 끝난다", () => {
  const size = 2 * 1024 * 1024;
  for (const unit of ["a", "a.", "a://b:", "eyJ", "%41", "-----BEGIN ", "password", "100.64.", "aB3", `${["fd7a", "115c", "a1e0"].join(":")}:`, "a:", "a://", "-u a", "redis-cli ", "mysql -p", "{password:a", "[token:", "password:\n ", "secret_", "--pass", "\u001b[", "\u001b[0", "\u001b[0m", "a\u001b[0meyJ", "\\", "\\u001b", 'password="', 'password=\\"\\\\', 'token="\\', "\u001b[password", "\u001b[eyJ", "token=$TOKEN ", "token=$TOKEN\n", "token=$TOKEN\n\n ", "token=$A_", "token=${A_", "token=<your-", "token=<값 ", "token=***", 'token="$TOKEN",', "$TOKEN_"]) {
    const started = performance.now();
    scanText(unit.repeat(Math.ceil(size / unit.length)));
    expect(performance.now() - started, unit).toBeLessThan(4_000);
  }
}, 60_000);
