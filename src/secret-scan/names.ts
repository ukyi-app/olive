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

const PASSWORD = "password|passwd|passphrase(?:command)?";
const WORDS = `${PASSWORD}|secret|token|credentials?`;
// 사람이 말로 적는 비밀의 이름. 글 속에서 "이름=값"의 꼴이 아니어도 값이 옆에 있으면 비밀로 보는 자리(learned/learn-tool.ts)에서만 쓴다: 로그와 답에 쓰면 비밀번호를 말하기만 한 글까지 가린다.
// 1password는 제품 이름이다. 핀은 부품도 뜻해 번호라고 했거나 바로 뒤에 네 자리부터의 수가 올 때만 본다. 암호화는 값의 이름이 아니다.
export const SPOKEN_SECRET_NAME =
  `(?:1?(?:${PASSWORD})(?![0-9])|(?<![a-z])(?:passcode|pin|otp)s?(?![a-z])|recovery[ _-]?codes?|비밀 ?번호|비번|암호(?!화)|패스 ?(?:워드|코드)|인증 ?(?:번호|코드)|복구 ?코드|(?<![가-힣])핀(?: ?번호| ?코드|(?=[은이]?[ :=]{0,3}[0-9]{4})))`;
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
