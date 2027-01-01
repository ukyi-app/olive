import { expect, test } from "bun:test";
import { residue, scanField, scanSpans, scanText } from "../../src/secret-scan/scan.ts";
import { fastest } from "../fastest.ts";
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

test("secret-scan: 바뀐 자리는 받은 글의 자리이고, 보이지 않는 글자를 뺀 자리도 함께 준다", () => {
  const [credential, assignment, email] = ["[masked:credential]", "[masked:assignment]", "[masked:email]"];
  const { GITHUB_TOKEN: token, AWS_KEY: key, EMAIL: mail } = plants;
  const hidden = `${token.slice(0, 8)}\u200b${token.slice(8)}`;
  // 받은 글, 바뀐 자리마다 거기 있던 글과 넣은 글.
  const cases: readonly (readonly [string, readonly (readonly [string, string])[]])[] = [
    [`${mail} 뒤 ${token} 끝`, [[mail, email], [token, credential]]],
    [`pass\u200bword=hunter2x\ufe0f 뒤 ${mail}`, [["\u200b", ""], ["hunter2x", assignment], ["\ufe0f", ""], [mail, email]]],
    [`앞 ${hidden} 뒤 ${token}`, [[hidden, credential], [token, credential]]],
    [`INFO\u001b[0m${key}\u001b[1m\u001b[0mdone`, [["\u001b[0m", " "], [key, credential], ["\u001b[1m\u001b[0m", " "]]],
    // 이스케이프의 끝 글자로 읽힌 p는 이름의 것이라 뺀 자리에 들지 않는다.
    ["\u001b[password=hunter2x", [["\u001b[", ""], ["hunter2x", assignment]]],
    // 뒤의 규칙이 앞서 가린 자리를 넓힌 것은 한 자리다.
    [`password="앞 ${hidden} 뒤" 끝`, [[`앞 ${hidden} 뒤`, assignment]]],
    // 가리지 않은 글은 받은 그대로 나가므로 뺀 자리도 없다.
    ["색\u001b[0m 없는\u200b 글", []],
    [token.match(/.{1,12}/g)!.join("\n"), []],
  ];
  for (const [text, expected] of cases) {
    const { result, spans } = scanSpans(text);
    expect([text, result]).toEqual([text, scanText(text)]);
    expect([text, spans.map(({ start, end, mark }) => [text.slice(start, end), mark])]).toEqual([text, expected.map((each) => [...each])]);
  }
  // 넓힌 자리의 사례는 두 규칙이 차례로 가린 것이어야 한다. 한 규칙이 값 전체를 먼저 가리면 넓히는 일이 없다.
  expect(scanSpans(`password="앞 ${hidden} 뒤" 끝`).result).toMatchObject({ findings: [{ kind: "credential", count: 1 }, { kind: "assignment", count: 1 }] });
  // 보이지 않는 글자가 어디에 끼어도 받은 글에서 그 자리만 바꾸면 가린 글이 된다.
  for (const [, secret] of SHAPES) {
    const text = `a ${secret} b password=hunter2x\n${secret}`;
    for (const cut of ["\u200b", "\u001b[31m", "\\u001b[0m\ufe0f"]) {
      for (let at = 0; at <= text.length; at += 1) {
        const input = text.slice(0, at) + cut + text.slice(at);
        const { result, spans } = scanSpans(input);
        let [out, from] = ["", 0];
        for (const { start, end, mark } of spans) {
          expect([input, start >= from]).toEqual([input, true]);
          out += input.slice(from, start) + mark;
          from = end;
        }
        expect([input, out + input.slice(from)]).toEqual([input, result.verdict === "blocked" ? input : result.text]);
      }
    }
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
    // 중계의 칸에서는 같은 값의 뒷부분까지 사라진다. 주소의 key=는 다른 칸이다.
    const field = scanField(text).result;
    expect([text, field.verdict, JSON.stringify(field).includes("hunter2")]).toEqual([text, "masked", text.includes("&key=hunter2")]);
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

const maskedText = (text: string) => {
  const result = scanText(text);
  return result.verdict === "blocked" ? null : result.text;
};

test("secret-scan: 쿠키 머리글은 적힌 꼴마다 값 전부를 가리고, 이름과 닫는 표시와 다음 칸은 남긴다", () => {
  const secret = "hunterplain";
  const m = "[masked:assignment]";
  const cases: readonly (readonly [string, string])[] = [
    // 줄 글. 값 하나가 아니라 줄 끝까지다.
    [`GET / Cookie: session=${secret}; theme=${secret}`, `GET / Cookie: ${m}`],
    [`Set-Cookie: sid=${secret}; HttpOnly; Path=/\nHost: web`, `Set-Cookie: ${m}\nHost: web`],
    [`Cookie: a=hello ${secret}`, `Cookie: ${m}`],
    [`Cookie: a=b"c; d=${secret}`, `Cookie: ${m}`],
    [`:path: /x cookie: a=${secret}`, `:path: /x cookie: ${m}`],
    [`> Cookie: a=${secret}\n> Host: web`, `> Cookie: ${m}\n> Host: web`],
    // 접힌 줄은 이어지고, 같은 깊이의 다음 머리글은 아니다.
    [`Cookie: a=b;\r\n c=${secret}\r\nHost: web`, `Cookie: ${m}\r\nHost: web`],
    [`Cookie: a=b\n\tc=${secret}`, `Cookie: ${m}`],
    [`Cookie:\n  a=${secret}`, `Cookie:\n  ${m}`],
    [`  Cookie: a=${secret}\n  Host: web`, `  Cookie: ${m}\n  Host: web`],
    // curl의 인자.
    [`curl -H 'Cookie: a=${secret}; b=c' http://web`, `curl -H 'Cookie: ${m}' http://web`],
    [`curl -sb "a=${secret}; b=c" http://web`, `curl -sb "${m}" http://web`],
    [`curl http://web \\\n  -b a=${secret}`, `curl http://web \\\n  -b ${m}`],
    [`http --cookie='a=${secret}' web`, `http --cookie='${m}' web`],
    [`curl -H 'Cookie: a=${secret}`, `curl -H 'Cookie: ${m}`],
    // 문장 속 코드는 닫는 백틱까지다.
    [`로그에 \`Cookie: a=${secret}\`이 보인다`, `로그에 \`Cookie: ${m}\`이 보인다`],
    // JSON: 글자, 배열, 묶음, 한 번 더 담긴 것, 잘린 것.
    [`{"headers":{"cookie":"a=\\"1\\"; b=${secret}"},"status":500}`, `{"headers":{"cookie":"${m}"},"status":500}`],
    [`{"Cookie":["a=${secret}","b=${secret}"],"status":500}`, `{"Cookie":["${m}"],"status":500}`],
    [`{"cookies":{"sid":"${secret}","path":"/"},"status":500}`, `{"cookies":{${m}},"status":500}`],
    [`{"m":"{\\"cookie\\":\\"a=${secret}\\",\\"x\\":1}"}`, `{"m":"{\\"cookie\\":\\"${m}\\",\\"x\\":1}"}`],
    [`{"m":"{\\"cookie\\":[\\"a=${secret}\\"]}"}`, `{"m":"{\\"cookie\\":[\\"${m}\\"]}"}`],
    [`{"msg":"GET / Cookie: a=${secret}; b=c","status":500}`, `{"msg":"GET / Cookie: ${m}","status":500}`],
    [`{"msg":"Cookie: a=${secret}\\r\\nHost: web"}`, `{"msg":"Cookie: ${m}\\r\\nHost: web"}`],
    [`{"rawHeaders":["Host","web","Cookie","a=${secret}"]}`, `{"rawHeaders":["Host","web","Cookie","${m}"]}`],
    [`{"cookie":"a=${secret}`, `{"cookie":"${m}`],
    // Go가 찍은 꼴.
    [`map[Accept:[*/*] Cookie:[a=${secret}; b=c] Host:[web]]`, `map[Accept:[*/*] Cookie:[${m}] Host:[web]]`],
    [`map[cookie:a=${secret}; b=c host:web]`, `map[cookie:${m} host:web]`],
    [`http.Header{"Cookie":[]string{"a=${secret}"}}`, `http.Header{"Cookie":[]string{"${m}"}}`],
    // logfmt와 접근 로그의 칸.
    [`cookie=JSESSIONID=${secret} status=500`, `cookie=${m} status=500`],
    [`request_Cookie="a=${secret}; b=c" status=500`, `request_Cookie="${m}" status=500`],
    [`cookie=a=${secret}; b=${secret} status=500`, `cookie=${m} status=500`],
    [`set_cookie=a=b; Expires=Wed, 21 Oct 2026 07:28:00 GMT, sid=${secret} status=500`, `set_cookie=${m} status=500`],
    [`{"downstream_Set-Cookie":"a=${secret}"}`, `{"downstream_Set-Cookie":"${m}"}`],
    [`http.request.header.cookie=["a=${secret}"]`, `http.request.header.cookie=["${m}"]`],
    // 빈 칸 뒤의 다른 비밀은 제 이름으로 가린다.
    [`cookie= token: ${secret}7`, `cookie= token: ${m}`],
    [`session_id= token: ${secret}7`, `session_id= ${m} ${m}`],
    // 색 코드가 이름의 머리글자를 먹거나 가운데에 낀 꼴.
    [`\u001b[Cookie: a=${secret}`, `Cookie: ${m}`],
    [`\\u001b[33mCookie\\u001b[0m: a=${secret}`, `Cookie: ${m}`],
    // 가린 표시가 앞에 있어도 뒤의 쿠키를 놓치지 않는다. 자리표시가 섞여도 같다.
    [`Cookie: [masked]; a=${secret}`, `Cookie: ${m}`],
    [`Cookie: a=$TOKEN; b=${secret}`, `Cookie: ${m}`],
    [`cookie: true; a=${secret}`, `cookie: ${m}`],
  ];
  for (const [text, expected] of cases) {
    expect([text, maskedText(text)]).toEqual([text, expected]);
    expect([text, scanText(expected).verdict]).toEqual([text, "clean"]);
  }
});

test("secret-scan: Authorization 류는 방식을 몰라도, 방식 없이 값만 있어도 값 전부를 가린다", () => {
  const secret = "hunterplain";
  const m = "[masked:assignment]";
  const cases: readonly (readonly [string, string])[] = [
    [`Authorization: Digest username="app", realm="web", response="${secret}"`, `Authorization: Digest ${m}`],
    [`Authorization: Token token="${secret}", nonce="${secret}"`, `Authorization: Token ${m}`],
    [`Authorization: ApiKey ${secret}`, `Authorization: ApiKey ${m}`],
    [`Authorization: AWS4-HMAC-SHA256 Credential=x/y, SignedHeaders=host, Signature=${secret}`, `Authorization: AWS4-HMAC-SHA256 ${m}`],
    [`Authorization: Negotiate ${secret} status=401`, `Authorization: Negotiate ${m} status=401`],
    // 소문자뿐이라 Bearer 규칙이 토큰으로 보지 않는 값.
    [`Authorization: Bearer ${secret} status=401`, `Authorization: Bearer ${m} status=401`],
    [`Authorization: Unheard ${secret} more`, `Authorization: ${m}`],
    [`proxy-authorization: ${secret}`, `proxy-authorization: ${m}`],
    [`Authorization: Bearer:${secret}`, `Authorization: ${m}`],
    [`bad authorization header: ${secret}`, `bad authorization header: ${m}`],
    [`{"Authorization":["Digest username=\\"app\\", response=\\"${secret}\\""],"x":1}`, `{"Authorization":["Digest ${m}"],"x":1}`],
    [`map[Authorization:[Token ${secret} x] Host:[web]]`, `map[Authorization:[Token ${m}] Host:[web]]`],
    [`authorization="Token ${secret}" status=401`, `authorization="Token ${m}" status=401`],
    [`HTTP_AUTHORIZATION=${secret} HOST=web`, `HTTP_AUTHORIZATION=${m} HOST=web`],
    [`curl -H "Authorization: Basic $(echo -n app:${secret} | base64)" web`, `curl -H "Authorization: Basic ${m}" web`],
    [`Authorization: Bearer $TOKEN${secret}`, `Authorization: Bearer ${m}`],
    [`X-Auth-Token: ${secret} status=401`, `X-Auth-Token: ${m} status=401`],
    [`GET / x-api-key: ${secret} status=401`, `GET / x-api-key: ${m} status=401`],
  ];
  for (const [text, expected] of cases) {
    expect([text, maskedText(text)]).toEqual([text, expected]);
    expect([text, scanText(expected).verdict]).toEqual([text, "clean"]);
  }
});

test("secret-scan: 로그인 세션의 이름과 주소 속 인가 코드는 가리고, 넓은 이름은 쿠키를 짚을 때만 가린다", () => {
  const secret = "hunterplain";
  const m = "[masked:assignment]";
  for (const name of ["sessionid", "session_id", "JSESSIONID", "PHPSESSID", "ASP.NET_SessionId", "connect.sid", "csrftoken", "_csrf", "XSRF-TOKEN", "grafana_session", "code_verifier", "cookies.sid", "cookie_session", "CF_Authorization"]) {
    expect([name, maskedText(`${name}=${secret} status=500`)]).toEqual([name, `${name}=${m} status=500`]);
    expect([name, maskedText(`{"${name}":"${secret}"}`)]).toEqual([name, `{"${name}":"${m}"}`]);
  }
  const uuid = "0c3a5a1e-7a0a-4e0e-9f43-0d2f3b5c7a90";
  expect(maskedText(`session_id=${uuid} run=${uuid}`)).toBe(`session_id=${m} run=${uuid}`);
  expect(maskedText(`GET /cb?state=x&code=${secret}&scope=a`)).toBe(`GET /cb?state=x&code=${m}&scope=a`);
  expect(maskedText(`"/cb?code=${secret}\\u0026code_verifier=${secret}"`)).toBe(`"/cb?code=${m}\\u0026code_verifier=${m}"`);
  expect(maskedText('cookies["sid"] = "hunterplain"')).toBe(`cookies["sid"] = "${m}"`);
});

test("secret-scan: 쿠키나 인증을 말하는 문장, 설정, 올리브와 클러스터의 흔한 로그는 그대로 clean이다", () => {
  const uuid = "0c3a5a1e-7a0a-4e0e-9f43-0d2f3b5c7a90";
  for (const text of [
    "쿠키를 지워 보세요", "invalid cookie name", "http: named cookie not present", "cookie: not found", "error parsing cookie: unexpected EOF", "authorization: denied", "authorization failed: user not allowed", "Cookie: 값이 비어 있다",
    "Vary: Accept-Encoding, Cookie\nHost: web", '{"allowedHeaders":["Authorization","Content-Type","Cookie","X-Api-Key"]}', 'WWW-Authenticate: Digest realm="web", nonce="abc"', '{"request_Cookie":"-","cookie":null,"authorization":""}',
    "cookie: { secure: true, httpOnly: true, sameSite: 'lax', maxAge: 1000 * 60 }", '{"sticky":{"cookie":{"name":"lvl1","secure":true}}}', "cookie:\n  secure: true\n  name: sid", "authorization:\n  mode: Webhook", "authorization: { mode: Webhook }", "cookie.name=sid cookie.secure=true", "at cookie.js:120:5",
    "--authorization-mode=Node,RBAC", 'clusterroles.rbac.authorization.k8s.io "web" is forbidden', "curl -b jar.txt --cookie-jar jar.txt http://web", "sort -b a=b", "GET /x?code=404 exit code=137",
    // 자리표시.
    "Authorization: Bearer $TOKEN", "curl -H 'Authorization: Bearer $TOKEN' http://web", "Authorization: Bearer <token>",
    // 올리브. 세션 이름과 실행 ID는 로그인 자격이 아니다.
    "olive supervisor: session_beat kind=idle reason=session_live", "olive supervisor: session_beat kind=stopped stops=unknown_running:stop_sent settles=", `session=session-5 sid=${uuid} runId=${uuid}`, "refused: session_id_used",
    // Argo CD, CNPG, Traefik.
    'time="2026-01-02T03:04:05Z" level=info msg="Comparing app state (cluster: https://kubernetes.default.svc, namespace: web)" application=argocd/web',
    '{"level":"info","logger":"postgres","msg":"record","record":{"process_id":"33","session_id":"","session_line_num":"1","session_start_time":"2026-01-02 03:04:05 UTC","message":"checkpoint starting: time"}}',
    '10.42.0.1 - - [02/Jan/2026:03:04:05 +0000] "GET /cookie/policy HTTP/2.0" 200 1234 "-" "-" 12 "web@kubernetes" "http://10.42.0.17:8080" 3ms',
  ]) {
    expect(scanText(text)).toEqual({ verdict: "clean", text });
  }
});

test("secret-scan: 아주 긴 쿠키도 끝까지 가린다", () => {
  const secret = "hunterplain";
  const pairs = Array.from({ length: 1_500 }, (_, i) => [`c${i}`, `${secret}${i}`] as const);
  const line = pairs.map(([name, value]) => `${name}=${value}`).join("; ");
  for (const text of [`Cookie: ${line}`, JSON.stringify({ cookie: line }), JSON.stringify({ cookie: pairs.map(([name, value]) => `${name}=${value}`) }), JSON.stringify({ cookies: Object.fromEntries(pairs) }), JSON.stringify({ cookies: Object.fromEntries(pairs) }, null, 2), `map[Cookie:[${line}]]`, `curl -b '${line}' http://web`, `cookie=${line}`]) {
    const result = scanText(text);
    expect([text.slice(0, 40), result.verdict, JSON.stringify(result).includes(secret)]).toEqual([text.slice(0, 40), "masked", false]);
  }
});

test("secret-scan: 무작위 쿠키 값은 어떤 꼴에 담아도 남지 않는다", () => {
  // RFC 6265가 값에 허용하는 글자에서 고른다.
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz0123456789!#$%&'()*+-./:<=>?@[]^_`{|}~";
  let state = 20261225;
  const next = (bound: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return Math.floor((state / 2 ** 32) * bound);
  };
  const shapes: readonly ((value: string) => string)[] = [
    (value) => `GET / Cookie: theme=dark; app=${value}; x=1`,
    (value) => `Set-Cookie: app=${value}; Path=/\r\nHost: web`,
    (value) => `Authorization: Unheard ${value}`,
    (value) => JSON.stringify({ headers: { cookie: `app=${value}; x=1` }, status: 500 }),
    (value) => JSON.stringify({ headers: { Cookie: ["x=1", `app=${value}`] }, status: 500 }),
    (value) => JSON.stringify({ log: JSON.stringify({ cookie: `app=${value}` }) }),
    (value) => `cookie="x=1; app=${value}" status=500`,
    (value) => `cookie=x=1; app=${value} status=500`,
    (value) => `map[Accept:[*/*] Cookie:[app=${value}; x=1] Host:[web]]`,
    (value) => `map[cookie:app=${value} host:web]`,
  ];
  const missed: string[] = [];
  for (let n = 0; n < 8_000; n += 1) {
    // 값 안에 따로 떼어도 알아볼 표식을 앞뒤로 둔다. 일부만 남은 것도 샌 것이다.
    const value = `Kq7${Array.from({ length: 4 + next(20) }, () => letters[next(letters.length)]).join("")}Zw9`;
    const text = shapes[n % shapes.length]!(value);
    const result = scanText(text);
    if (result.verdict === "clean" || (result.verdict === "masked" && /Kq7|Zw9/.test(result.text))) missed.push(text);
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

// 규칙마다 값의 끝으로 보는 글자가 다르다. 그 글자가 표시 뒤에 남아도 검사기가 제 표시를 새 값으로 읽어 글 전체를 막으면 안 된다.
test("secret-scan: 가린 표시 뒤에 어떤 글자가 이어져도 글을 막지 않고, 다시 검사하면 clean이다", () => {
  const secret = "hunterA1x";
  const shapes = [
    `password=${secret}`, `password=\${X}${secret}`, "password=${X}", `password: ${secret}`, `password:\n  ${secret}`, `password="${secret}"`, `{\\"password\\":\\"${secret}\\"}`, '{"password": 73519284', `{Password:${secret}`, `--token ${secret}`,
    `/x?token=${secret}`, `/x?code=${secret}`, `session_id=${secret}`, `Cookie: a=${secret}`, `cookie=a=${secret}`, `cookies: {a:'${secret}'}`, `Authorization: Token ${secret}`, `Authorization: Bearer ${secret}`, `X-Api-Key: ${secret}`, `'Cookie', 'a=${secret}'`,
    `curl -b a=${secret}`, `curl -u a:${secret}`, `redis-cli -a ${secret}`, `mysql -p${secret}`, `requirepass ${secret}`, `postgres://a:${secret}@db`, `a:${secret}@tcp(db)`, `Added cookie a="${secret}" for domain web`, ...SHAPES.map(([, value]) => value),
  ];
  const after = [...Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)), "\n", "가", "…", "secret", "-secret", "_token", "#_=_", "]]", "**", "://"];
  const bad: string[] = [];
  for (const shape of shapes)
    for (const next of after)
      for (const tail of ["", "b", "7Zq c"]) {
        const text = shape + next + tail;
        const once = scanText(text);
        if (once.verdict === "blocked" || scanText(once.text).verdict !== "clean") bad.push(text);
      }
  expect(bad).toEqual([]);
});

test("secret-scan: 주소와 셸 변수 뒤에 글이 붙어도 그 값만 가리고 나머지 글을 남긴다", () => {
  const m = "[masked:assignment]";
  const cases: readonly (readonly [string, string])[] = [
    ["문서 <https://web.example.com/cb?code=hunterplain> 참고", `문서 <https://web.example.com/cb?code=${m}> 참고`],
    ["https://web.example.com/cb?code=hunterplain#_=_", `https://web.example.com/cb?code=${m}#_=_`],
    ["existingSecret=${RELEASE}-secret 확인", `existingSecret=${m} 확인`],
    ["TOKEN_SECRET=${NAME}-token", `TOKEN_SECRET=${m}`],
    ["token=${A}_token", `token=${m}`],
    ["PASSWORD=${PREFIX}${DB_PASSWORD}", `PASSWORD=${m}`],
    // 값이 붙은 다음 이름은 삼키지 않는다.
    ["token=${X}password=hunterplain", `token=${m}}password=${m}`],
    ['{token=${X}password":"hunterplain"}', `{token=${m}}password":"${m}"}`],
    // 가린 값 바로 뒤에 다음 이름이 남아 표시와 함께 다시 읽힌다.
    ["password=${X}hunterplainpassword=x", `password=${m}`],
    // 표시를 흉내 낸 글에 붙은 값.
    ["token=[masked:assignment]hunterplain", `token=${m}`],
    ["/x?code=[masked:assignment]hunterplain", `/x?code=${m}`],
    ["Cookie: [masked:assignment]hunterplain", `Cookie: ${m}`],
    ["Cookie: [masked:assignment] hunterplain", `Cookie: ${m}`],
    ["Cookie: [masked:assignment]한글 값", `Cookie: ${m}`],
  ];
  for (const [text, expected] of cases) expect([text, maskedText(text)]).toEqual([text, expected]);
  // 가린 뒤에 표시와 상관없는 새 값이 드러나면 글을 내주지 않는다.
  expect(scanText("redis-cli -a redis-cli -a hunterplain")).toEqual({ verdict: "blocked", reason: "residual", findings: [{ kind: "credential", count: 1 }] });
});

test("secret-scan: 이웃한 글자나 여러 줄로 찍은 머리글과 쿠키 묶음도 가리고, 이름의 목록은 남긴다", () => {
  const secret = "hunterplain";
  const m = "[masked:assignment]";
  const cases: readonly (readonly [string, string])[] = [
    // Node의 util.inspect가 찍은 rawHeaders와 원형 없는 쿠키 객체.
    [`[\n  'Cookie',\n  'session=${secret}; theme=dark',\n  'Authorization',\n  'Token ${secret}',\n  'X-Api-Key',\n  '${secret}',\n  'Host',\n  'web'\n]`, `[\n  'Cookie',\n  '${m}',\n  'Authorization',\n  'Token ${m}',\n  'X-Api-Key',\n  '${m}',\n  'Host',\n  'web'\n]`],
    [`{"m":"[\\n  'Cookie',\\n  'a=${secret}'\\n]"}`, `{"m":"[\\n  'Cookie',\\n  '${m}'\\n]"}`],
    [`cookies: [Object: null prototype] { session: '${secret}', theme: 'dark' } 끝`, `cookies: [Object: null prototype] {${m}} 끝`],
    [`req.cookies [Object: null prototype] { session: '${secret}' } 끝`, `req.cookies [Object: null prototype] {${m}} 끝`],
    // Python의 튜플과 바이트, Envoy의 디버그 로그, JSON의 두 칸 배열.
    [`[('Authorization', '${secret}'), ('X-Api-Key', '${secret}')]`, `[('Authorization', '${m}'), ('X-Api-Key', '${m}')]`],
    [`(b'cookie', b'a=${secret}'), (b'authorization', b'Token ${secret}')`, `(b'cookie', b'${m}'), (b'authorization', b'Token ${m}')`],
    [`'x-api-key', '${secret}'\n':path', '/x'`, `'x-api-key', '${m}'\n':path', '/x'`],
    [`{"headers":[["authorization","${secret}"],["host","web"]]}`, `{"headers":[["authorization","${m}"],["host","web"]]}`],
    [`{"cookies":[["session","${secret}"]],"status":500}`, `{"cookies":[${m}],"status":500}`],
    [`{"cookies":[{"name":"a","value":"b"},{"name":"c","value":"${secret}"}],"status":500}`, `{"cookies":[${m}],"status":500}`],
    // Java의 Map.
    [`{host=web, cookie=a=b, authorization=ApiKey ${secret}`, `{host=web, cookie=${m}, authorization=ApiKey ${m}`],
    [`{cookie=a=b; c=${secret}, x-api-key=${secret}, host=web}`, `{cookie=${m}, x-api-key=${m}, host=web}`],
    // curl -v.
    [`* Added cookie session="${secret}" for domain web, path /, expire 0`, `* Added cookie session="${m}" for domain web, path /, expire 0`],
    [`* Replaced cookie a="b"c${secret}" for domain web, path /, expire 0`, `* Replaced cookie a="${m}" for domain web, path /, expire 0`],
    // 마크다운의 굵은 이름.
    [`**Cookie:** a=${secret}`, `**Cookie:** ${m}`],
    [`**Cookie**: a=${secret}`, `**Cookie**: ${m}`],
  ];
  for (const [text, expected] of cases) {
    expect([text, maskedText(text)]).toEqual([text, expected]);
    expect([text, scanText(expected).verdict]).toEqual([text, "clean"]);
  }
  for (const text of [
    "[\n  'Authorization',\n  'Cookie',\n  'X-Api-Key',\n  'Host'\n]", '["X-Api-Key","X-Request-Id"]', "headers.set('Authorization', 'Bearer ' + token)", "headers: [Object: null prototype] { host: 'web' }", '{"cookies":[{"secure":true,"path":"/"}]}',
    "**Cookie:** 세션을 담습니다. 원인은 Path 입니다.", "**Authorization**: 토큰이 만료됐습니다", "Added cookie support for web",
    "<https://web.example.com/errors?code=INVALID_ARGUMENT>", "(https://web.example.com/errors?code=NOT_FOUND).", "Cookie: [masked:assignment] 결론은 Path 설정이 틀렸다는 것이다.",
  ]) {
    expect(scanText(text)).toEqual({ verdict: "clean", text });
  }
  // 오류의 이름으로 보는 것은 값 전체가 대문자와 밑줄일 때뿐이다.
  expect(maskedText("/cb?code=hunterplain=ABC")).toBe(`/cb?code=${m}`);
  // 가린 값 뒤의 설명을 지나도 그 뒤의 머리글을 놓치지 않는다.
  expect(maskedText(`Cookie: [masked:assignment] 결론은 Authorization: Unheard ${secret}`)).toBe(`Cookie: ${m} 결론은 Authorization: ${m}`);
});

test("secret-scan: residue는 직렬화한 응답에 남은 비밀 꼴의 종류만 돌려준다", () => {
  expect(residue(JSON.stringify({ secretKey: "DB_PASSWORD", password: "[masked]" }))).toEqual([]);
  expect(residue(JSON.stringify({ a: plants.EMAIL, b: plants.GITHUB_TOKEN }))).toEqual(["credential", "email"]);
});

const fieldText = (text: string) => {
  const { result } = scanField(text);
  return result.verdict === "blocked" ? null : result.text;
};

test("secret-scan: 긴 옵션 뒤에 공백을 두고 따옴표로 감싼 값도 가리고, 자리표시와 뒤의 글은 남긴다", () => {
  const m = "[masked:assignment]";
  const cases: readonly (readonly [string, string])[] = [
    ['worker --token "correct horse" --fast', `worker --token "${m}" --fast`],
    ["worker --db-password 'correct horse' --fast", `worker --db-password '${m}' --fast`],
    ['worker --token "correct\\" horse" --fast', `worker --token "${m}" --fast`],
    ['{"cmd":"worker --token \\"correct horse\\" --fast"}', `{"cmd":"worker --token \\"${m}\\" --fast"}`],
    ["worker --token \\'correct horse\\' --fast", `worker --token \\'${m}\\' --fast`],
    ['worker --token "correct horse', `worker --token "${m}`],
    ["worker --session-id 'correct horse' --fast", `worker --session-id '${m}' --fast`],
  ];
  for (const [text, expected] of cases) expect([text, maskedText(text), fieldText(text)]).toEqual([text, expected, expected]);
  for (const text of ['worker --token "$TOKEN" --fast', "worker --token '<토큰>'", 'worker --token-file "/run/token"', 'worker --tokens "3"']) expect([text, maskedText(text), fieldText(text)]).toEqual([text, text, text]);
});

test("secret-scan: 목록으로 찍은 인자에서 옵션 다음 원소를 가리고, 값 없는 옵션 뒤의 옵션과 비밀이 아닌 옵션의 값은 남긴다", () => {
  const m = "[masked:assignment]";
  const cases: readonly (readonly [string, string])[] = [
    ["  spawnargs: [ '--token', 'plain horse', '--port', '80' ],", `  spawnargs: [ '--token', '${m}', '--port', '80' ],`],
    ["Command '['mytool', '--db-password', 'plainhorse']' returned", `Command '['mytool', '--db-password', '${m}']' returned`],
    ["Command ['mytool', '--db_password', \"plain'horse\"] failed", `Command ['mytool', '--db_password', "${m}"] failed`],
    ['args ["--token" "plainhorse" "--port" "80"]', `args ["--token" "${m}" "--port" "80"]`],
    ['args []string{"-api-key", "plainhorse"}', `args []string{"-api-key", "${m}"}`],
    ["[\n    '--token',\n    'plainhorse',\n    '--port'\n  ]", `[\n    '--token',\n    '${m}',\n    '--port'\n  ]`],
    ['INFO start {"argv":["--token","plain\\"horse"]}', `INFO start {"argv":["--token","${m}"]}`],
    ['err="{\\"argv\\":[\\"--token\\",\\"plainhorse\\"]}"', `err="{\\"argv\\":[\\"--token\\",\\"${m}\\"]}"`],
    ["['--session-id', 'plainhorse']", `['--session-id', '${m}']`],
    // -로 시작하는 무작위 값은 옵션이 아니다.
    ["['--token', '-plainhorse7']", `['--token', '${m}']`],
    ["['--token', '--plainhorse7']", `['--token', '${m}']`],
  ];
  for (const [text, expected] of cases) expect([text, maskedText(text), fieldText(text)]).toEqual([text, expected, expected]);
  for (const text of ["['--token', '--port', '80']", "['--token', '-v']", "['--preserve-credentials', '--', '/bin/true']", '["--token-file","/run/token"]', '["--tokens","3"]', "['--token', '$TOKEN']", '"token", "string"'])
    expect([text, maskedText(text), fieldText(text)]).toEqual([text, text, text]);
});

test("secret-scan: PostgreSQL이 찍는 PASSWORD '값'과 제약 오류의 값을 가리고, 문장의 나머지와 비밀이 아닌 칸은 남긴다", () => {
  const m = "[masked:assignment]";
  const cases: readonly (readonly [string, string])[] = [
    ["STATEMENT:  ALTER ROLE app WITH PASSWORD 'plain horse' VALID UNTIL 'infinity'", `STATEMENT:  ALTER ROLE app WITH PASSWORD '${m}' VALID UNTIL 'infinity'`],
    ["create role app login password 'plain''horse'; select 'a'", `create role app login password '${m}'; select 'a'`],
    ["CREATE ROLE app PASSWORD 'plainhorse", `CREATE ROLE app PASSWORD '${m}`],
    ["'ALTER ROLE app PASSWORD \\'plainhorse\\' LOGIN'", `'ALTER ROLE app PASSWORD \\'${m}\\' LOGIN'`],
    ["DETAIL:  Key (token)=(plainhorse) already exists.", `DETAIL:  Key (token)=(${m}) already exists.`],
    ["DETAIL:  Key (id, api_key)=(3, plain) horse) is not present in table \"keys\".", `DETAIL:  Key (id, api_key)=(${m}) is not present in table "keys".`],
    ['DETAIL:  Key (lower("apiToken"::text))=(plainhorse) already exists.', `DETAIL:  Key (lower("apiToken"::text))=(${m}) already exists.`],
    ["Key (token)=(plainhorse) conflicts with existing key (token)=(plaincow).", `Key (token)=(${m}) conflicts with existing key (token)=(${m}).`],
    ['err {"detail":"Key (token)=(plainhorse) already exists.","table":"s"}', `err {"detail":"Key (token)=(${m}) already exists.","table":"s"}`],
    ["DETAIL:  Key (token)=(plainhorse", `DETAIL:  Key (token)=(${m}`],
  ];
  for (const [text, expected] of cases) expect([text, maskedText(text), fieldText(text)]).toEqual([text, expected, expected]);
  for (const text of [
    "Key (id, name)=(3, web) already exists.", "Key (token_type)=(a) already exists.", "Key (idempotency_key)=(run-1) already exists.", "Key (id)=(3) already exists. Key 이름은 (token)이다",
    "ALTER ROLE app PASSWORD NULL", "PASSWORD '' 는 빈 비밀번호다", "PASSWORD 절에는 '값'을 적는다", "ALTER ROLE app PASSWORD '<비밀번호>'",
  ])
    expect([text, maskedText(text), fieldText(text)]).toEqual([text, text, text]);
});

test("secret-scan: Go 구조체의 값은 첫 낱말에 숫자가 있어도 다음 칸까지 가린다", () => {
  expect(maskedText("{Host:db Password:horse7 battery Key:<nil>}")).toBe("{Host:db Password:[masked:assignment] Key:<nil>}");
  expect(maskedText("map[db:web token:horse7 battery]")).toBe("map[db:web token:[masked:assignment]]");
});

// 가린 뒤의 답을 JSON으로 적으면 따옴표에 역슬래시가 붙는다. residue가 그것을 새 값으로 읽으면 중계가 답 전체를 막는다.
test("secret-scan: Valkey 설정의 비밀번호는 따옴표가 이스케이프돼도 가리고, 가린 글을 JSON으로 적어도 남은 것으로 보지 않는다", () => {
  for (const name of ["requirepass", "primaryauth", "masterauth"]) {
    for (const [open, close] of [["", ""], ['"', '"'], ['\\"', '\\"']] as const) {
      const text = `>>> 'CONFIG SET ${name} ${open}plainhorse${close} extra'`;
      const expected = `>>> 'CONFIG SET ${name} ${open}[masked:credential]${close} extra'`;
      expect([text, maskedText(text), residue(JSON.stringify({ text: expected }))]).toEqual([text, expected, []]);
    }
  }
});

test("secret-scan: 주소의 자격은 따옴표가 들어 있어도 마지막 @까지 가리고, 주소를 감싼 따옴표에서는 멈춘다", () => {
  const m = "[masked:credential]";
  const cases: readonly (readonly [string, string])[] = [
    ["dial postgres://app:correct'horse@db/app failed", `dial postgres://${m}@db/app failed`],
    ["dial 'postgres://app:correct'horse@db/app' failed", `dial 'postgres://${m}@db/app' failed`],
    ["dial \"postgres://app:correct'horse@db/app\" failed", `dial "postgres://${m}@db/app" failed`],
    ['dial postgres://app:correct"horse@db/app failed', `dial postgres://${m}@db/app failed`],
    ['{"url":"postgres://app:correct\\"horse@db/app"}', `{"url":"postgres://${m}@db/app"}`],
    ["dial postgres://app:cor@rect'horse@db/app failed", `dial postgres://${m}@db/app failed`],
    ["dial postgres://a'pp:correct'horse@db/app failed", `dial postgres://${m}@db/app failed`],
    ["dial postgres://app:correct',horse@db/app failed", `dial postgres://${m}@db/app failed`],
  ];
  // 규칙이 읽는 가장 긴 자격(이름 256자, 비밀번호 511자) 바로 뒤의 @까지 닿는다.
  const longest = `${"n".repeat(256)}:${"p".repeat(511)}`;
  expect(maskedText(`dial postgres://${longest}@db/app failed`)).toBe(`dial postgres://${m}@db/app failed`);
  for (const [text, expected] of cases) expect([text, maskedText(text), fieldText(text)]).toEqual([text, expected, expected]);
  for (const text of ["['http://web:8080', 'a@b']", "['http://web:8080','a@b']", '{"url":"http://web:8080","user":"a@b"}', '{\\"url\\":\\"http://web:8080\\",\\"user\\":\\"a@b\\"}', '<a href="http://web">a@b</a>', "http://web:8080/app@sha256:0a1b"]) expect([text, maskedText(text)]).toEqual([text, text]);
});

test("secret-scan: 중계의 칸에서는 끝이 분명하지 않은 값을 이어지는 줄과 붙은 글까지 가리고, 끝이 분명하면 뒤의 글을 남긴다", () => {
  const m = "[masked:assignment]";
  const cases: readonly (readonly [string, string])[] = [
    // YAML은 더 들여 쓴 줄을 잇는다. 같은 깊이의 줄은 다음 칸이다.
    ["password: correct\n  horse\n  battery\nhost: db", `password: ${m}\nhost: db`],
    ["password: correct\n\n  horse\nhost: db", `password: ${m}\nhost: db`],
    ["  password: correct\r\n    horse\r\n  host: db", `  password: ${m}\r\n  host: db`],
    ["- password: correct\n    horse\n  host: db", `- password: ${m}\n  host: db`],
    ["password:\n  correct\n\n  horse\nhost: db", `password:\n  ${m}\nhost: db`],
    ["password: 'correct\n  horse'\nhost: db", `password: '${m}'\nhost: db`],
    ["password: correct1 horse\nhost: db", `password: ${m}\nhost: db`],
    // 앞의 규칙이 꼴로 먼저 가린 값도 끝은 따로 본다.
    [`password: ${plants.AWS_KEY}\n  horse\nhost: db`, `password: ${m}\nhost: db`],
    [`password="${plants.AWS_KEY} horse" host=db`, `password="${m}" host=db`],
    // 셸은 닫는 따옴표에 붙은 글을 잇는다.
    ['run password="correct"horse next', `run password=${m} next`],
    ["run password='correct'\"horse battery\" next", `run password=${m} next`],
    ['run --token "correct"horse next', `run --token ${m} next`],
    ["run password=correct\\\nhorse next", `run password=${m} next`],
    ['run password="correct\nhorse" next', `run password="${m}" next`],
    // 닫는 따옴표가 없으면 어디까지인지 알 수 없어 칸의 끝까지다.
    ['run password="correct\nhorse battery', `run password=${m}`],
    // JSON으로 적힌 줄바꿈. 어디까지인지 알 수 없어 줄 끝까지다.
    ['sent {"m":"password: correct1\\n  horse"} ok', `sent {"m":"password: ${m}`],
  ];
  for (const [text, expected] of cases) {
    expect([text, fieldText(text)]).toEqual([text, expected]);
    expect([text, fieldText(expected)]).toEqual([text, expected]);
  }
  for (const [text, expected] of [
    ['{"password":"correct","user":"app"}', `{"password":"${m}","user":"app"}`],
    ["user=app,password=correct,host=db", `user=app,password=${m},host=db`],
    ["GET /x?token=correct&page=2 200", `GET /x?token=${m}&page=2 200`],
    ['curl "http://web/x?token=correct" -v', `curl "http://web/x?token=${m}" -v`],
    ["{Password:correct Host:db}", `{Password:${m} Host:db}`],
    ["f(password='correct').\nnext line", `f(password='${m}').\nnext line`],
    ["password=correct\n  at main.js:3", `password=${m}\n  at main.js:3`],
  ] as const) expect([text, fieldText(text)]).toEqual([text, expected]);
});

// 다음 줄까지 지우는 규칙이 사람에게 가는 답과 결과 검사에 섞이면, 칸을 이어 견주는 결과 검사가 결과 전체를 막는다.
test("secret-scan: 중계 밖의 검사는 다음 줄과 글머리를 지우지 않는다", () => {
  const m = "[masked:assignment]";
  expect(maskedText("token: abc12345\n  - 만료는 한 시간 뒤예요")).toBe(`token: ${m}\n  - 만료는 한 시간 뒤예요`);
  expect(maskedText("- token: 만료됨\n- password: 바꿈")).toBe("- token: 만료됨\n- password: 바꿈");
});

// 밖에서 받은 자리로 글을 먼저 자르고 검사하면 "--token"만 잘린 글에서 값의 이름이 사라지고, 검사한 글에서 자르면 자리가 밀린다.
test("secret-scan: 밖에서 받은 자리가 이름, 값, 앞뒤의 어디를 덮어도 비밀의 어느 조각도 남지 않는다", () => {
  const secret = "WXYZJQKV";
  const texts = [`argv: --token ${secret} end`, `a password="${secret}" b`, `dial postgres://app:${secret}@db/app`, `x-auth: ${secret}\nHost: web`, `password: ${secret}\nhost: db`];
  for (const text of texts) {
    for (let start = 0; start < text.length; start += 1) {
      for (let end = start + 1; end <= text.length; end += 1) {
        const { result, cuts } = scanField(text, { ranges: () => [[start, end]], mark: "[masked]" });
        const shown = result.verdict === "blocked" ? "" : result.text;
        expect([text, start, end, /[WXYZJQKV]/.test(shown), cuts <= 1]).toEqual([text, start, end, false, true]);
      }
    }
  }
  // 겹치지 않는 둘은 저마다의 표시로, 겹친 둘은 앞에서 시작한 표시 하나로 나간다.
  const [text] = texts as [string];
  expect(scanField(text, { ranges: () => [[6, 13]], mark: "[masked]" })).toEqual({ result: { verdict: "masked", text: "argv: [masked] [masked:assignment] end", findings: [{ kind: "assignment", count: 1 }] }, cuts: 1 });
  expect(scanField(text, { ranges: () => [[6, 16]], mark: "[masked]" })).toEqual({ result: { verdict: "masked", text: "argv: [masked] end", findings: [] }, cuts: 1 });
  expect(scanField(text, { ranges: () => [[16, 22]], mark: "[masked]" })).toEqual({ result: { verdict: "masked", text: "argv: --token [masked:assignment] end", findings: [{ kind: "assignment", count: 1 }] }, cuts: 0 });
});

// 바깥에서 온 2MiB 글 하나가 검사기를 붙잡으면 중계의 기한이 지켜지지 않는다. 제곱으로 느는 꼴이면 이 크기에서 몇 분이 걸린다.
test("secret-scan: 상한 크기의 짓궂은 글도 정한 시간 안에 끝난다", () => {
  const units = ["a", "a.", "a://b:", "eyJ", "%41", "-----BEGIN ", "password", "100.64.", "aB3", `${["fd7a", "115c", "a1e0"].join(":")}:`, "a:", "a://", "-u a", "redis-cli ", "mysql -p", "{password:a", "[token:", "password:\n ", "secret_", "--pass", "\u001b[", "\u001b[0", "\u001b[0m", "a\u001b[0meyJ", "\\", "\\u001b", 'password="', 'password=\\"\\\\', 'token="\\', "\u001b[password", "\u001b[eyJ", "token=$TOKEN ", "token=$TOKEN\n", "token=$TOKEN\n\n ", "token=$A_", "token=${A_", "token=<your-", "token=<값 ", "token=***", 'token="$TOKEN",', "$TOKEN_",
    "Cookie: ", "Cookie: a=b;\n ", "Cookie:\n  ", "cookie: not ", "cookie=a; ", "cookie:{", "cookie:{\n", "cookie:{secure:1,", '"cookie":["a=b",', "'Cookie: a", '"cookie: a=\\"', "Cookie: a=b\\n", "Cookie: \\", "Cookie:a b:", "Authorization: Digest a=\"", "authorization: token ", "x-a-", "curl -b 'a", "-b ", "cookies.a", "cookie.a-", "?code=", "&code=abcdef", "sessionid=",
    "token=${X}-token", "'Cookie',\n  ", "'x-api-key', 'a', ", "cookies: [Object: null prototype] {", "cookies:[[", "cookie=a, authorization=", 'Added cookie a="', "**Cookie:** ", "Cookie: [masked:assignment] 가 "];
  // 머리글 하나 뒤로 길게 이어지는 글. 값의 끝을 찾는 쪽이 같은 자리를 되풀이해 훑으면 드러난다.
  const after = ["\\", " ", "\n", "]", "'", "`", '"', "a=b; ", "{", "a.b-c_"].map((unit) => ["Cookie: a=b", unit] as const);
  for (const [size, limit] of [[256 * 1024, 1_000], [2 * 1024 * 1024, 4_000]] as const) {
    for (const [head, unit] of [...units.map((unit) => ["", unit] as const), ...after]) {
      const text = head + unit.repeat(Math.ceil(size / unit.length));
      expect(fastest(limit, () => scanText(text)), `${size} ${head}${unit}`).toBeLessThan(limit);
    }
  }
}, 120_000);

test("secret-scan: 값의 끝을 넓혀 보는 규칙과 밖에서 받은 자리도 상한 크기의 짓궂은 글에서 제곱으로 느려지지 않는다", () => {
  const units = ['password="', "password='a'b ", "password: a\n", "password: a\n  b\n", "password: [masked]", 'password="[masked]', "password=[masked]\\", 'password=[masked]"', "password: [masked]\n\n", "- password: a1\n", "- ", "--token \"", "--token \\\"", "'--token', ", "\\\"--token\\\", ", "'--token', 'a", "'-", "Key (", "Key ((a)", "Key (token)=(", "Key (a)=(", "PASSWORD '", "PASSWORD ''", "{token:a1 ", '{Password:"a", ', "a://b:'", "a://'\"", "a://b:c'@", "a://b:',", "a://x'@", `${"a://'\"".repeat(100)}', @ `, "[masked]", "x_a_", "token.key_"];
  // 자격의 끝인 @가 글의 맨 뒤에만 있는 글.
  const far = ["a://", "a://'\""].map((unit) => [unit, "@"] as const);
  const size = 1024 * 1024;
  for (const [unit, tail] of [...units.map((unit) => [unit, ""] as const), ...far]) {
    const text = unit.repeat(Math.ceil(size / unit.length)) + tail;
    const ranges = Array.from({ length: 20_000 }, (_, i) => [i * 40, i * 40 + 3] as const);
    expect(fastest(3_000, () => scanField(text, { ranges: () => ranges, mark: "[masked]" })), unit + tail).toBeLessThan(3_000);
  }
}, 120_000);
