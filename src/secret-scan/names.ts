// 값이 비밀임을 뜻하는 이름의 표와 판정. 칸 이름과 이름·값 쌍(redact.ts), HTTP 머리글(headers.ts), 글 속의 "이름=값"(scan.ts)이 모두 이것을 쓴다.
// 자리마다 표를 따로 두면 한 자리에서 가리는 이름이 다른 자리에서 샌다. 이름을 더할 때는 여기에만 더한다.

// 구분자를 뺀 칸 이름에도 그대로 듣도록 구분자는 모두 있어도 없어도 되는 꼴로 적는다.
export const COOKIE_NAME = "cookies?2?(?:[ _-]?(?:value|header|string|raw))?";
export const AUTHORIZATION_NAME = "authorization(?:[ _-]?(?:value|header))?";
// 로그인 세션과 위조 방지 값의 이름. session, sid처럼 넓은 이름은 앱의 실행이나 연결도 뜻해 쿠키 안에서만 가린다.
const SESSION_NAME =
  "(?:sess(?:ion)?[_-]?id(?!_used)|connect\\.?sid|(?:grafana|laravel|rails|django|flask|ci|auth|user|login|web|app)_?session|[cx]srf|code_?verifier)(?![A-Za-z])";
// 쿠키의 설정이지 값이 아닌 이름.
const ATTRIBUTES = "name|path|domain|secure|http_?only|same_?-?site|(?:original_?)?max_?-?age|_?expires|signed|partitioned|priority|enabled|policy|count|size|prefix|jar|file|consent";
// 쿠키 묶음에서 하나를 짚은 이름(cookies.sid, cookies["sid"], cookie_session). 소스 파일 이름(cookie.ts:12)은 아니다.
const COOKIE_MEMBER =
  "cookies?(?:_(?:session|sid|sess|auth|jwt|user|id)(?![A-Za-z0-9])|(?:\\.|\\[\\\\{0,3}[\"']?)" +
  `(?!(?:[\\w.-]{0,32}[._-])?(?:${ATTRIBUTES}|[jt]sx?|[cm]js|go|py|rb|rs|php|java)(?![A-Za-z0-9]))[\\w.-]{1,32}(?:\\\\{0,3}["']?\\])?)`;
const ATTRIBUTE = new RegExp(`^(?:${ATTRIBUTES})$`, "i");
export const isCookieAttribute = (name: string): boolean => ATTRIBUTE.test(name);
export const LOGIN_NAME = `(?:${SESSION_NAME}|${COOKIE_MEMBER})`;

// 값이 공백 없는 낱말 하나인 머리글. 지표의 label과 접근 로그의 칸에는 -가 _로 바뀌어 온다.
export const TOKEN_HEADER =
  "(?<![A-Za-z0-9])(?:x[-_](?:[a-z0-9]{1,20}[-_]){0,4}(?:key|token|secret|auth|password|jwt|assertion|session)|private[-_]token|api[-_]key|cf[-_]access[-_](?:token|jwt[-_]assertion)|ocp[-_]apim[-_]subscription[-_]key)";

const WORDS = "password|passwd|passphrase(?:command)?|secret|token|credentials?";
// 사람이 말로 적는 비밀의 이름. 배운 문장을 저장할지 정하는 자리(learned/learn-tool.ts)에서만 쓴다: 로그와 답에 쓰면 비밀번호를 말하기만 한 글까지 가린다. 소문자로 바꾸고 NFKC로 고친 글에서 본다.
const GAP = String.raw`[^\p{L}\p{N}]*`;
// 글자 사이에 낀 기호는 넘겨 본다("pass_w_ord", "비·밀번호"). 빈칸은 넘기지 않는다: "준비 밀 번호"처럼 다른 낱말이 이어져 이름이 된다.
const spelled = (...names: string[]) => `(?:${names.map((name) => [...name].join(String.raw`[^\p{L}\p{N}\s]*`)).join("|")})`;
// "암호화"와 그 활용. 그 밖에 "화"로 이어지는 것과 수가 붙은 것은 이름에 붙여 쓴 값이다("암호화분0000").
const ENCRYPTION = String.raw`화(?:[는를가도만로의와에된되돼됐한할함해했하폐키][가-힣]{0,8})?(?![\p{L}\p{N}])`;
// 이것이 있으면 값이 없어도 비밀로 본다. 1Password는 제품 이름이고 암호화는 값의 이름이 아니다. "장비번호"는 비번이 아니고, 영문 낱말(hotplug) 속의 otp도 아니다.
export const SPOKEN_SECRET = new RegExp(
  [
    `${spelled("비밀")}${GAP}${spelled("번호")}`, `(?<![가-힣])비${GAP}번(?![개째])`, `${spelled("비번")}(?!호)`, `암${GAP}호(?!${ENCRYPTION})`, `${spelled("패스")}${GAP}${spelled("워드", "코드")}`, `${spelled("핀", "인증")}${GAP}${spelled("번호", "코드")}`, `${spelled("확인", "복구", "백업")}${GAP}${spelled("코드")}`,
    `(?<!(?<![a-z0-9])1(?=password))${spelled("pass")}${GAP}${spelled("word", "wd", "phrase", "code")}`, `(?<![a-z])[ht]?${spelled("otp")}s?(?![a-z])`, `${spelled("recovery", "backup", "verification", "pin")}${GAP}${spelled("code")}`, `${spelled("pin")}${GAP}${spelled("number")}`,
  ].join("|"),
  "u",
);
// 부품이나 판 고정도 뜻하는 이름. 숫자가 함께 있을 때만 비밀로 본다.
export const SPOKEN_PIN = new RegExp(`핀(?!란드|테크|셋)|(?<![a-z])${spelled("pin")}s?(?![a-z])`, "u");
// 설정이나 수를 말할 때도 쓰는 이름. 값으로 보이는 낱말이 함께 있을 때만 비밀로 본다. "스키마"는 키가 아니지만 "키마저"와 "키마다"는 키다.
export const SPOKEN_KEY = new RegExp(`${spelled("토큰", "시크릿")}|키(?!보드|마(?!저|다))|${spelled("token", "secret", "key")}s?(?![a-z])`, "u");
const KEY_OWNER = "(?:api|access|private|secret|signing|encryption|auth|account|master)";
// 이름 뒤에 붙는 환경과 용도.
const STAGE = "prod(?:uction)?|dev|test|staging|base|old|new";
// pass는 bypass·compass의 끝과 겹쳐 앞이 글자가 아니거나 아는 낱말일 때만 본다. 뒤에는 환경이나 용도가 붙는다(SECRET_KEY_BASE, DB_PASSWORD_PROD). 파일·이름·종류를 뜻하는 말이 붙으면 값이 비밀이 아니다.
const NOT_VALUE = "(?:file|path|dir|name|ref|type|kind|count|size|length|ttl|expiry|enabled|policy)(?![A-Za-z0-9])";
export const SENSITIVE_NAME =
  `(?:${WORDS}|(?:(?<![A-Za-z])|smtp|db|user|mail|redis|require|login|root|admin)pass|pwd|${KEY_OWNER}[_.-]?key(?:[_-]?id)?)` +
  `(?:_?[0-9]{1,3}|(?:${STAGE})(?![A-Za-z0-9]))?(?:_(?!${NOT_VALUE})[A-Za-z0-9]{1,16}|-(?:${STAGE})(?![A-Za-z0-9])){0,3}`;

// 이름 전체를 볼 때는 앞말과 상관없이 끝말로 본다(app.jwt_secret, request_Cookie, http.request.header.x-auth).
const ENDS_SECRET = new RegExp(`(?:${SENSITIVE_NAME}|${LOGIN_NAME}|${TOKEN_HEADER})$`, "i");
// 구분자가 낱말 가운데 든 이름(client.api.key, session.id)은 빼고 본다.
const ENDS_SECRET_JOINED = new RegExp(`(?:(?:${WORDS}|${KEY_OWNER}key(?:id)?)(?:${STAGE}|\\d{1,3})?|${COOKIE_NAME}|${AUTHORIZATION_NAME}|${SESSION_NAME})$`);
export const isSecretName = (name: string): boolean => ENDS_SECRET.test(name) || ENDS_SECRET_JOINED.test(name.toLowerCase().replace(/[^a-z0-9]/g, ""));

// {name, value} 묶음은 이름이 앱의 설정 이름이라 말의 가운데까지 넓게 본다. ndots 같은 설정 값은 원인 찾기에 쓴다.
const PAIR_WORD = new RegExp(`pass|secret|token|key|credential|auth|cookie|${SESSION_NAME}`, "i");
export const isSecretPairName = (name: string): boolean => isSecretName(name) || PAIR_WORD.test(name);
