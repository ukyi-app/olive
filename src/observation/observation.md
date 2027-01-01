# 관측 중계

진단 작업자의 조회 도구가 클러스터를 보는 유일한 창구다. 클러스터를 읽는 토큰은 이 프로세스만 쥐고, 부르는 쪽은 가린 JSON만 받는다. 길은 Kubernetes 조회와 로그·지표 넷(`/logs/query`, `/logs/hits`, `/metrics/query`, `/metrics/query_range`)이다.

**로그와 지표의 글은 남이 쓴 자료다.** 답의 `untrusted` 칸에만 싣는다. 부르는 쪽은 그 칸을 풀어 지시와 섞지 않는다(아래 "로그와 지표").

**기본은 글을 주지 않는 모드다.** `OLIVE_OBSERVATION_FREE_TEXT=on`이 아니면 앱과 사람이 쓴 글을 빼고 수, 시각, 이름, 정해진 낱말만 낸다(아래 "줄인 모드").

**env 값, annotation, `command`·`args`의 가림은 이 중계 한 겹뿐이다.** RBAC은 리소스를 막을 뿐 칸을 막지 못한다. `redact.ts`를 고치면 `test/observation/redact.test.ts`부터 고친다.

## 띄우기

`bun src/main/observation-relay.ts`. 앞의 다섯 환경이 모두 있어야 뜬다(이름과 꼴의 원천은 `settings.ts`).

| 환경 | 값 |
|---|---|
| `OLIVE_OBSERVATION_PORT` | 듣는 TCP 포트(`0.0.0.0`) |
| `OLIVE_OBSERVATION_AUTHORITY` | 받아들이는 Host 머리 하나. 부르는 쪽이 쓰는 `주소:포트` 그대로 |
| `OLIVE_OBSERVATION_API_URL` | API 서버의 https origin. 443이면 포트를 적지 않는다(`https://10.43.0.1`) |
| `OLIVE_OBSERVATION_TOKEN_FILE` | projected SA 토큰의 절대 경로. 요청마다 다시 읽는다 |
| `OLIVE_OBSERVATION_CA_FILE` | API 서버 CA의 절대 경로. 요청마다 다시 읽는다 |
| `OLIVE_OBSERVATION_LOGS_METRICS_URL` | 선택. 로그와 지표를 읽는 vmauth의 http origin(`http://10.43.0.60:8427`). 경로와 끝의 `/`를 적지 않는다. 없으면 그 길 넷만 `not_configured`로 닫힌다 |
| `OLIVE_OBSERVATION_FREE_TEXT` | 선택. `on` 한 낱말이면 자유 글까지 낸다. 없거나 다른 값(`true`, `1`, `ON`)이면 줄인 모드다. 거절하지 않는다 |

- **프록시 환경(`HTTPS_PROXY` 등)이나 `BUN_CONFIG_VERBOSE_FETCH`가 있으면 뜨지 않는다.** 토큰이 든 요청이 프록시로 가거나, 토큰이 출력에 찍힌다.
- **준비 확인:** `GET /readyz`. 토큰과 CA를 1초 안에 읽을 수 있으면 200, 아니면 503이다. API 서버와 vmauth가 답하는지는 보지 않는다.
- **종료 코드:** 0(SIGTERM·SIGINT), 120(환경), 121(포트를 열지 못함).
- **시작 로그(stderr):** 듣는 포트와 모드가 한 줄씩이다. `mode=facts_only`(줄인 모드) 또는 `mode=free_text`. 환경의 값은 적지 않는다.
- **부르는 쪽의 신원은 확인하지 않는다.** NetworkPolicy가 진단 실행기 파드만 닿게 해야 한다.

## 부르기

`GET`만 받는다. Kubernetes 조회의 경로는 Kubernetes API와 같고(`/api/v1/namespaces/web/pods`), 읽을 수 있는 리소스는 `resources.ts`의 표가 전부다. 조회 도구는 그 표를 import해 모델에게 알린다. 그래서 discovery 경로를 두지 않았다.

- **목록의 질의:** `labelSelector`, `fieldSelector`, `limit`(1~100), `continue`, `resourceVersion`, `resourceVersionMatch`, `timeoutSeconds`(1~5), `view`. 하나 읽기는 `resourceVersion`만 받는다.
- **요약의 칸만(`view=brief`):** 진단이 요약할 전체 목록(`src/diagnosis/list-brief.ts`의 `BRIEFS`)에서만 받고, 그 밖의 경로와 네임스페이스나 이름을 붙인 경로에서는 `query_not_allowed`다. 항목마다 요약이 읽는 칸만 남긴 뒤 가리고, 그 크기로 쪽을 자른다. 남기는 칸은 같은 파일의 `reads`가 정한다. `counted`의 배열(파드의 `spec.containers`)은 항목의 수만 맞고 속이 비어 있다. **이 꼴의 답에 없는 칸은 없는 칸이 아니다.**
- **다음 쪽:** 답의 `continue`를 같은 경로에 `limit`, `view`와만 함께 준다. `view`는 앞쪽과 같아야 하고, 다르면 `cursor_expired`다: 꼴이 섞이면 덜어 낸 칸이 없는 칸으로 읽힌다. 조건은 중계가 기억한다. `resourceVersion`과 `resourceVersionMatch`는 첫 쪽에만 쓴다(API 서버가 커서와 함께 받지 않는다).

성공(200):

```json
{ "ok": true,
  "source": { "kind": "kubernetes", "apiVersion": "v1", "resource": "pods", "namespace": "web", "name": null },
  "observedAt": "2026-01-02T03:04:05.000Z",
  "complete": false, "truncated": { "reason": "page_bytes", "shown": 12, "received": 40 }, "continue": null,
  "masked": { "fields": 31, "findings": { "email": 1 } },
  "object": { "apiVersion": "v1", "kind": "PodList", "metadata": {}, "items": [] } }
```

**`complete`가 false면 못 본 것이 있다.** `truncated.reason`이 까닭이다.

| `reason` | 할 일 |
|---|---|
| `page_bytes` | `limit`을 `shown`으로 줄여 같은 쪽을 다시 묻는다 |
| `page_items` | API 서버가 `limit`을 지키지 않았다. `resourceVersion`을 빼고 묻는다 |
| `page_count` | 다섯 쪽을 다 읽었다. 셀렉터로 좁힌다 |

실패는 `{ "ok": false, "error": { "code", "reason"? } }`이고 본문에 객체가 없다. 빈 목록은 200에서만 나온다.

| `code` | HTTP | 뜻 |
|---|---|---|
| `forbidden` | 403 | 중계가 거절했다. upstream에 묻지 않았다. `reason`은 `request.ts`의 `Refusal` |
| `not_found` | 404 | API 서버가 그 이름의 객체가 없다고 답했다(`Status`의 `reason: NotFound`). 다른 꼴의 404는 주소나 경로가 틀린 것일 수 있어 `upstream_failed`이고 `status`가 404다. CRD가 없을 때 API 서버가 어느 꼴로 답하는지는 확인하지 않았다 |
| `cursor_expired` | 410 | 커서가 5분을 넘겼거나, 중계가 다시 떴거나, 다른 경로나 다른 `view`의 것이다. 첫 쪽부터 묻는다 |
| `too_large` | 413 | 받은 응답(2MiB)이나 가린 뒤 객체 하나(256KiB)가 상한을 넘었다. 하나도 보여 주지 못했다 |
| `upstream_rejected` | 422 | upstream이 질의를 받지 않았다(셀렉터나 질의의 문법이 틀림). vmauth의 허용 경로에 없을 때도 400이라 이 코드다 |
| `blocked` | 500 | 응답의 종류·대상이 물은 것과 다르거나, 남은 객체가 있다면서 이어 읽을 값이 없거나(`inconsistent_list`), 가림이 실패했거나, 가린 뒤에도 비밀 꼴이 남았다 |
| `upstream_failed` | 502 | upstream에 닿지 못했거나, 오류·리다이렉트를 받았거나, 200 뒤에 끊겼거나(`network`), 일부만 답했거나 hits에 오류를 함께 실었다(`partial`) |
| `upstream_forbidden` | 502 | 중계의 ClusterRole에 그 리소스가 없다. 배포가 표와 어긋났다 |
| `busy` | 503 | 앞 요청이 자리를 쥐고 있어 7초 안에 보내지 못했다 |
| `relay_not_ready` | 503 | 토큰이나 CA 파일을 읽지 못했다 |
| `upstream_timeout` | 504 | 토큰·CA 읽기와 upstream의 답이 합쳐 5초 안에 끝나지 않았다. 연결을 끊었다 |

## 로그와 지표

값은 검증한 뒤 새로 조립해 보낸다. tenant, `extra_filters`, 머리처럼 표에 없는 이름은 받지 않는다.

| 길 | 매개변수(기본) | 창 | 답의 상한 |
|---|---|---|---|
| `/logs/query` | `query`, `start`(끝에서 20분 전), `end`(지금), `limit`(100) | 1시간 | 100줄, 64KiB, 한 줄 2KiB |
| `/logs/hits` | `query`, `start`(끝에서 1시간 전), `end`(지금), `step`(60초) | 1시간, `step` 60초~1시간 | 61묶음, 16KiB |
| `/metrics/query` | `query`, `time`(지금) | 한 시각 | 100시계열, 64KiB |
| `/metrics/query_range` | `query`, `start`(끝에서 1시간 전), `end`(지금), `step`(60초) | 6시간. `step`이 300초 이상이면 48시간. `step` 60초~30분 | 20시계열, 10,000점, 256KiB |

- **시각:** `2026-01-02T03:04:05Z` 꼴만 받는다. 모두 최근 48시간 안이고 미래가 아니어야 한다. `start`만 주면 `end`는 지금이므로 창 상한에 걸리기 쉽다. 옛 창은 둘 다 준다.
- **조금 넘긴 시각은 당긴다:** 48시간, 로그의 창 1시간, 지금을 5분까지 넘긴 시각은 거절하지 않고 그 한도로 당겨 조회한다. 부르는 쪽이 셈한 "지금"과 중계의 지금이 다르기 때문이다. 한도 밖은 읽지 않는다. **실제로 조회한 창은 답의 `window`다.** `[..]`와 `offset`이 48시간을 넘는 만큼과 6시간이 넘는 창의 `step`에는 이 여유가 없다.
- **`step`:** `90`, `90s`, `5m`, `1h`. hits의 창은 `step`의 배수로 앞쪽으로 늘어나고, 늘어난 창도 1시간 안이어야 한다. 48시간의 끝이라 앞으로 늘릴 수 없으면 창을 5분까지 뒤로 옮긴다.
- **질의의 양:** 저장소의 메모리를 지키는 상한이 넷 있다(`signals-request.ts`, 아래 "메모리로 끝나는 것").
  - 길이: 푼 UTF-8로 로그 8KiB, 지표 2KiB.
  - 로그의 파이프: 하위 질의의 것까지 8개.
  - 정규식 되풀이의 크기: 질의 하나에서 `{n}`, `{n,m}`의 큰 수를 모두 더해 1,000. 글자 하나나 `[...]` 뒤가 아니면 그 수에 앞의 글자 수를 곱하고, 앞에 다른 되풀이가 있으면 그것을 펼친 크기까지 곱한다(`(abc){3}`은 15). 정규식인지 가르지 않으므로 찾는 글 속의 `{200}`도 센다.
  - 지표의 `count_values`: 겹친 것과 이은 것을 모두 세어 질의 하나에 1번(`metricsql.ts`).
- **인코딩:** 질의를 풀고도 `%2F` 같은 `%XX`가 남으면 두 번 인코딩한 것으로 보고 거절한다.
- **질의는 한 줄이다:** 탭과 줄바꿈을 비롯한 제어 글자, U+2028·U+2029, 따옴표 속에서 LF로 풀리는 이스케이프(`"\n"`, `"\x0a"`, `"\u000a"`)를 거절한다. upstream은 틀린 질의를 자기 로그에 적고, 틀린 정규식은 이스케이프를 푼 글로 적는다. 거기 줄바꿈이 있으면 로그 수집기가 줄을 쪼개 질의의 뒷부분이 upstream이 쓴 줄처럼 남는다. 역따옴표 속의 `\n`과 `"\\n"`은 풀리지 않아 받는다. 지표는 역따옴표 속의 `\x0a`와 `\u000a`, 대문자 `\X0a`와 네 자리 `\U000a`도 거절한다. MetricsQL이 이름(지표, label, `by`·`on`의 목록)에서는 이것도 LF로 풀기 때문이다. 이름인지 값인지 가르지 않으므로 지표의 역따옴표 정규식에 쓴 `\x0a`도 거절된다.

성공(200):

```json
{ "ok": true,
  "source": { "kind": "logs", "view": "query" },
  "observedAt": "2026-01-02T03:04:05.000Z",
  "window": { "start": "2026-01-02T02:44:05.000Z", "end": "2026-01-02T03:04:05.000Z", "stepSeconds": null },
  "complete": false, "truncated": { "reason": "line_bytes", "shown": 1, "received": 1 },
  "masked": { "fields": 0, "findings": { "email": 1 } },
  "untrusted": { "notice": "…", "items": [{ "fields": { "_time": "…", "_msg": "…" }, "cut": ["_msg"] }] } }
```

- **`untrusted.items`:** 로그는 `{ fields }`, hits는 `{ fields, total, timestamps, values }`, 지표는 `{ labels, value }`나 `{ labels, values }`. 잘린 칸의 이름은 `cut`, 버린 칸의 수는 `dropped`다. `blocked: true`면 비밀 꼴이 남아 그 줄을 비웠다.
- **표시를 닫을 수 없는 까닭:** 남의 글은 JSON 문자열로만 들고, `<`와 `>`는 `\u003c`, `\u003e`로 나간다. **부르는 쪽은 답의 글을 받은 그대로 모델에 넘긴다.** 풀어서 다시 적으면 이 보장이 사라진다.
- **`truncated.reason`:** `rows`(`received`는 상한보다 하나 많고 그 뒤에 더 있을 수 있다), `series`, `points`, `bytes`는 뒤가 빠졌다. `line_bytes`는 줄은 다 왔고 긴 줄이 잘렸다. 창이나 필터를 좁혀 다시 묻는다.
- **0건:** 200에 `complete: true`와 빈 `items`다. 멈춤, 부분 응답, 닫힌 길은 모두 200이 아니다.

거절의 `reason`:

| `reason` | 할 일 |
|---|---|
| `query_value` | 값의 꼴이나 범위가 틀렸다. 위의 표에 맞춘다 |
| `query_control_char` | 질의를 줄바꿈, 탭, 따옴표 속의 `\n` 없이 한 줄로 고친다. 찾는 글 속의 줄바꿈은 정규식의 `.`으로 찾는다 |
| `query_too_long` | 질의를 위의 길이 안으로 줄이거나 나눠 묻는다 |
| `query_too_many_pipes` | 하위 질의의 것까지 센 파이프를 위의 수까지 줄인다 |
| `query_repeat_too_large` | 정규식의 `{n}`을 줄이거나 `.*`로 바꾼다 |
| `query_too_many_count_values` | `count_values`를 위의 수까지 줄이거나 나눠 묻는다 |
| `query_not_allowed` | 그 길이 받지 않는 매개변수를 뺀다 |
| `not_configured` | 이 중계로는 로그와 지표를 볼 수 없다 |
| `log_text_withheld` | 줄인 모드라 로그 원문을 주지 않는다. 질의를 고쳐도 열리지 않는다. `/logs/hits`로 줄 수를 센다 |
| `log_text_filter` | 줄인 모드의 `/logs/hits`에서 로그의 글을 온전한 낱말이나 구절이 아닌 것으로 찾았다. 접두사, 정규식, 함수를 빼고 낱말이나 따옴표 구절로 쓴다 |
| `log_count_pipe` | 줄인 모드의 `/logs/hits`에 파이프가 있다. 빼고 묻는다. `filter`의 조건은 `(a or b) and (c)`처럼 양쪽을 묶어 `and`로 잇는다 |
| `log_count_form` | 줄인 모드의 `/logs/hits`가 모르는 꼴이다. 아래 "줄 수 세기"의 꼴로 쓴다 |
| `range_exceeded` | 창을 줄이거나 옮긴다. 지표는 `[..]`와 `offset`을 모두 더한 만큼 앞을 읽는 것으로 센다 |
| `step_too_small` | `step`이나 하위 질의의 간격을 60초(6시간이 넘으면 300초) 이상으로 준다 |
| `query_unproven` | 48시간과 창 안에서만 읽는지, 지표의 식이 저장소를 끝내지 않는지 입증하지 못했다. 아래의 꼴로 바꾼다 |

**LogsQL(`logsql.ts`):** VictoriaLogs가 `start`·`end`를 질의와 모든 하위 질의에 함께 건다. 질의 속 `_time`은 창을 좁힐 뿐이다. 그것을 푸는 `options(...)`, 이름을 적지 않은 파이프(`| count()`), 표(`PIPES`) 밖의 파이프, 표(`STATS`) 밖의 `stats` 함수, `#` 주석을 거절한다. `stats`로는 세기와 길이만 받는다. 값을 모아 보려면 `uniq by (칸)`이나 `top by (칸)`을 쓴다.

**MetricsQL(`metricsql.ts`):** 창을 묶는 매개변수가 없어 글에서 길이를 더한다. `@`, `WITH`, 음수 `offset`, `[5i]`, 함수 밖의 `m[5m]`, 표(`ROLLUPS`, `AGGREGATES`, `FUNCTIONS`) 밖의 함수, `prefix`라는 말(`group_left(…) prefix "…"`)을 거절한다. `sum by (pod) (m[5m])`처럼 말 뒤 괄호의 창은 `sum(m[5m]) by (pod)`로 쓴다. 저장소를 끝낼 수 있는 이름과 꼴도 거절한다(아래).

- **세지 않는 되돌아보기:** 창을 적지 않아도 VictoriaMetrics는 롤업 한 겹마다 5분과 `step` 둘까지 더 앞을 읽는다. 48시간에는 세지 않고, 합쳐 2시간을 넘는 질의만 거절한다. 그래서 지표는 많으면 50시간 전의 표본까지 닿는다.
- **이름을 가리는 까닭:** 이항 연산이 있으면 VictoriaMetrics는 식을 글로 적었다가 다시 읽고, 읽지 못하면 요청 하나가 아니라 프로세스가 끝난다. 이름은 푼 뒤 다른 규칙으로 적히므로, 어떻게 풀어 적어도 같은 글인 이름만 받는다.
  - **따옴표로 쓴 글:** `=`, `!=`, `=~`, `!~`의 바로 뒤가 아니면 모두 이름으로 본다. 영문자, `_`, `:`로 시작하고 영문자, 숫자, `_ : . / -`만 있어야 한다. `nan`과 `inf`, `+`로 이어 붙인 조각은 거절한다. 그래서 한글이나 빈칸이 든 이름, `topk_max(3, m, "other=sum")`의 셋째 인자, `{a="x"+"y"}`는 옳은 질의라도 거절된다.
  - **`__name__=`의 값:** 지표의 이름이 되므로 같은 규칙을 지킨다. `__name__=~`와 다른 label의 값은 무엇이든 받는다.
  - **함수나 연산자로 쓰는 말을 지표 이름으로 쓴 것**(`NOT_METRICS`): `(sum) and m`은 `sum and m`으로 적혀 함수로, `m + (on[5m])`은 `m + on[5m]`으로 적혀 `on(…)`으로 읽힌다. label의 이름으로는 받는다(`by (mode)`, `{mode="idle"}`). `prefix`는 label이어도 따옴표로 써야 받는다(`by ("prefix")`, `{"prefix"="e"}`).
  - **막지 못하는 것:** 저장된 label의 이름에서 오는 것. 이항 연산에서 VictoriaMetrics는 왼쪽 결과의 label을 오른쪽 식에 붙인 뒤 다시 적고 읽는다. 이름에 U+FFFD가 든 label이 저장돼 있으면 `m + (m + m)` 같은 평범한 질의로도 끝난다. 질의에는 나쁜 이름이 없어 중계가 볼 수 없고, 수집하는 쪽에서 막아야 한다.
- **이름이 정상이어도 거절하는 꼴:** 다시 적은 글이 깨지는 것은 같다.
  - **`{}` 속의 `or`:** `m{a="b" or __name__="m" or c="d"}`는 이름만 든 묶음을 건너뛰며 `or`도 빠뜨려 `m{a="b"c="d"}`로 적힌다. 묶음의 수와 이름을 가리지 않고 모두 거절한다. `m{a="b"} or m{c="d"}`나 `=~"x|y"`로 쓴다. 값 속의 `or`와 label의 이름 `or`(`{or="x"}`)는 받는다.
  - **글로 시작하는 식:** `"a" + (m)`은 `"a" + m`으로 적혀 이어 붙일 글로 읽힌다. 연산을 가리지 않으므로 `"a" == m`도 거절된다. `m == "a"`는 받는다.
- **메모리로 끝나는 것은 줄일 뿐 다 막지 못한다:** 같은 식을 이은 지표 질의(`m and m and …`, `(m, m, …)`), 늘어놓은 정렬 파이프, 되풀이가 큰 정규식(`.{1000}.{1000}…`)은 저장소의 메모리 한도를 넘겨 프로세스를 끝낸다. 위의 상한들은 그 꼴들을 운영과 같은 판의 저장소가 견디는 크기로 막는다.
  - **남는 것:** 쓰는 메모리는 시계열과 줄의 수에도 달려 있어, 상한 안의 질의도 자료가 많으면 저장소를 끝낼 수 있다. 모든 시계열을 고르는 `count_values("x", {__name__!=""})`를 `or`로 2KiB까지 이으면 끝나므로 한 번만 받지만, 그 한 번도 시계열이 많을수록 더 쓴다. VictoriaMetrics는 정규식을 질의가 끝난 뒤에도 메모리에 두므로, 글이 다른 정규식 질의가 많이 이어지면 쌓인다.
  - 저장소의 판이나 메모리 한도를 바꾸면 상한을 다시 잰다.
- **값이나 이름을 바꾸는 파이프·함수가 없는 까닭:** `extract "ghp_<x>"`와 `label_*`은 비밀의 꼴을 깨뜨리고, `stats values(_msg)`는 원문을 JSON으로 감싸고, `stats max(password) as x`와 `prefix`는 이름을 바꿔, 모두 비밀 검사를 지나간다. 표를 넓히면 `test/observation/signals.test.ts`의 거절 목록을 함께 본다.

## 줄인 모드

가림은 "비밀로 보이는 것을 지운다"라 모르는 꼴을 놓친다. 줄인 모드는 그 뒤에서 **아는 칸만 남긴다**(`facts.ts`). 가림과 마지막 비밀 확인은 두 모드가 같다.

- **글:** 칸의 이름이 `TEXT`에 있고 값의 꼴도 맞을 때만 남긴다. 꼴이 다르면 `"[withheld]"`로 바꾼다. 그래서 `reason`과 `status`에 든 문장은 나가지 않는다. 빈 글은 그대로 둔다. 이벤트의 `reason`은 `event-reasons.ts`에 있는 사유만 남기고, Order와 Challenge의 `reason`은 늘 표시로 바꾼다.
- **이미지(`image-tag.ts`):** 저장소 이름과 digest는 그대로, 태그는 판의 꼴일 때만 보인다. 태그는 이미지를 올리는 쪽이 정하는 글이라 문장이 들 수 있다.
  - **그대로 보이는 태그:** 숫자와 점의 판(네 토막까지, 앞의 `v`와 `distroless-`, 뒤의 정한 낱말이나 수 셋까지: `18.7-standard-trixie`), 커밋(16진 7~40자나 64자, 앞의 `sha-`). 낱말은 닫힌 목록(`FLAVORS`)이다. `latest`나 `main`도 표시로 바뀐다.
  - **표시:** `x/web:[tag-withheld:1a2b3c4d]`. 값이 같으면 같은 태그다. 중계가 뜰 때 만든 키로 셈하므로 값으로 태그를 맞혀 볼 수 없고, **중계가 다시 뜨면 같은 태그도 값이 달라진다.** 값이 다르다는 것만으로 배포가 바뀌었다고 보지 않는다. `withheld.texts`에 센다.
  - 저장소 이름부터 꼴이 아니면 글 전체가 `"[withheld]"`다.
- **수와 참거짓:** `SCALARS`에 있는 칸만 남긴다.
- **묶음:** `NODES`에 있는 이름만 안으로 들어간다.
- **늘 표시로 바꾸는 칸(`TEXTS`):** `message`, `note`, 오류 글, annotation, env, `command`, `args`, 경로, 저장소 주소 등. 묶음이나 배열이어도 표시 하나다.
- **그 밖의 칸:** 이름까지 뺀다. label은 `LABEL_KEYS`의 키만, 지표의 label은 `LABELS`의 이름만 남긴다. 셀렉터(`selector`, `matchLabels`)는 조건이 하나라도 빠지면 통째로 `"[withheld]"`다: 남은 조건만 보이면 다른 것을 고르는 셀렉터로 읽힌다.
- **로그:** `/logs/query`는 `log_text_withheld`로 거절하고 vmauth에 묻지 않는다. `/logs/hits`는 건수와 시각만 남기고, 질의는 아래 "줄 수 세기"의 꼴만 받는다.

**줄 수 세기(`log-words.ts`):** 줄 수 세기는 온전한 낱말만 받는다. 글을 보여 주지 않아도 건수가 답이라, 낱말의 일부로 셀 수 있으면 숨긴 글이 드러난다. 거절할 꼴을 적지 않고 아는 꼴만 읽는다. 읽은 것은 따옴표와 괄호를 붙여 새로 적어 저장소에 보낸다.

| 자리 | 받는 꼴 |
|---|---|
| 로그의 글(`_msg`와 아래 넷이 아닌 칸) | 낱말 `error`, 글자나 숫자로 시작하고 끝나는 따옴표 구절 `"connection refused"`, 칸을 고른 `level:error` |
| 이름의 칸(`namespace`, `pod`, `container`, `stream`) | 위의 것과 `web-*`, `*web*`, `*`, `="…"`, `~"…"`, `in(…)`, `contains_any(…)`, `contains_all(…)`, `i(…)`, `exact(…)`, `re(…)`. 값은 낱말이나 따옴표 글이고 하위 질의는 받지 않는다 |
| `{…}` | 이름의 칸에 `=`, `!=`, `=~`, `!~`, `in (…)`, `not_in (…)`. `,`와 `or`로 잇는다 |
| 잇기 | 빈칸, `and`, `or`, `not`, `!`, `-`(부정은 겹치지 않는다), 괄호(32겹까지) |
| 그 밖 | `*` 하나, `_time:5m` |

- **따옴표 속:** 이름의 칸과 `{…}`에서도 역슬래시와 따옴표가 아닌 이스케이프, 제어 글자를 받지 않는다. 정규식의 역슬래시는 `pod:~"a\\.b"`처럼 한 번 더 적는다. 로그의 글에서는 `*`도 받지 않는다.
- **닫는 괄호 뒤:** 빈칸이나 `and`, `or`가 있어야 한다. `pod:in(web)error`는 저장소도 오류로 본다.
- **예약어로 시작하는 이름:** `pod:not*`, `pod:or*`, `pod:and*`는 받지 않는다. `pod:"not"*`로 쓴다.
- **정한 오류 구절:** 진단의 `log_phrases`가 쓰는 정규식은 표(`src/diagnosis/log-phrases.ts`)에서 지은 글자 그대로일 때만 받는다. 표를 바꾸면 중계를 진단보다 먼저 올리고, 되돌릴 때는 진단부터 되돌린다. 어긋나면 그 구절은 0건이 아니라 세지 못함으로 나온다.
- **이름의 칸을 더할 때:** 앱이 쓴 글이 드는 칸은 넣지 않는다. 저장소의 판을 올리면 받는 꼴의 뜻이 그대로인지 다시 본다.

답에는 맨 위에 `"withheld": { "texts": 4, "fields": 3 }`이 붙는다. `texts`는 두 표시(`[withheld]`, `[tag-withheld:값]`)로 바꾼 글의 수, `fields`는 이름까지 뺀 칸의 수(그 아래의 칸은 세지 않는다)다. 뺀 것이 없어도 붙으므로 부르는 쪽은 이 칸으로 모드를 안다. 자유 글을 여는 모드의 답에는 이 칸이 없다. **`[withheld]`는 보여 주지 않은 것이고 `[masked]`는 가린 것이다.** 어느 쪽도 없다는 뜻이 아니다. `[masked:종류]`는 그 객체에서 실제로 가린 종류일 때만 남고, 앱이 적은 같은 꼴의 글은 `[withheld]`가 된다.

**남는 위험:**

- **이름 자체가 비밀이면 나간다.** 파드나 label의 값이 이름의 꼴이고 비밀 검사도 모르는 꼴이면 남는다.
- **한 낱말 비밀은 한 낱말 칸에서 나간다.** `phase`, `type`, 이벤트가 아닌 객체의 `reason`처럼 컨트롤러가 정하는 칸에 영문자만으로 된 값이 들면 코드와 가를 수 없다.
- **목록에 없는 이벤트 사유는 숨는다.** `event-reasons.ts`에 적은 판보다 새 판이나 다른 도구의 사유는 `[withheld]`가 된다.
- **조건으로 캐묻기는 줄일 뿐 다 막지 못한다.** `/logs/hits`는 온전한 낱말만 받지만 짐작한 낱말이 있는지는 셀 수 있다. 지표와 `fieldSelector`의 조건은 좁히지 않았다.
- **판의 꼴이면 태그가 나간다.** 수와 16진 글자로 옮겨 적은 글은 가르지 못한다. 저장소 이름은 이름이라 그대로 보인다.
- **시계열이 같아 보일 수 있다.** 모르는 label만 다른 시계열은 label이 같은 여러 줄로 온다.

표에 칸을 더하면 그 이름이 다른 종류에서 자유 글로 쓰이지 않는지 스키마로 본다. 표는 자리가 아니라 이름에 건다. 시험은 `test/observation/facts.test.ts`다.

## 가림

칸의 자리로 가릴 수 있는 것은 통째로 가리고, 나머지 글은 되풀이와 비밀 검사가 **같은 원문에서 따로** 가릴 자리를 찾아 합친 뒤 한 번만 자른다. 하나가 먼저 자르면 다른 하나가 볼 이름이나 값이 사라진다(`--token`이 지워지면 뒤의 값은 이름이 없다). 겹친 자리는 표시 하나로 나간다. 로그 한 줄과 시계열의 label 묶음도 객체 하나로 보고 같은 차례를 지난다. 2KiB에 맞춰 자르기는 그 뒤다. 그래서 `request`, `data`처럼 칸 표에 있는 이름은 로그에서도 통째로 가려진다. **어느 칸이든**(종료 메시지, 이벤트의 `note`, `status`처럼 그대로 보여 주는 칸, 로그 본문) 글 전체가 JSON 객체나 배열이거나 그것을 다시 감싼 JSON 문자열이면 풀어서 그 안의 칸도 같은 규칙으로 본다. 색 코드로 감싼 JSON은 색을 뺀 뒤 푼다. 64겹보다 깊으면 그 칸만 `[masked:blocked]`다. 가린 것이 있을 때만 다시 적으므로 띄어쓰기가 바뀔 수 있고, 2^53을 넘는 정수는 따옴표가 붙는다.

먼저 폭 없는 글자와 ANSI 색 코드를 지운다(`scan.ts`의 `withoutInvisible`). 실제 ESC와 글자로 적힌 `\u001b[…m` 꼴이 모두 대상이고, 답에도 남지 않는다. 끝 글자가 빠진 채 비밀의 머리에 붙은 깨진 이스케이프(`\e[password=…`)는 그 머리글자를 남기고 가린다.

1. **칸의 자리(`redact.ts`):** env 값, annotation 값, `command`·`args`, HTTP 헤더 값, 쿠키와 `Authorization` 칸(`request_Cookie`, `http.request.header.cookie`), 세션 ID 칸, Argo의 helm·kustomize·plugin 설정, ExternalSecret 템플릿, ACME 토큰 등을 값과 상관없이 `[masked]`로 바꾼다. 경로가 아니라 칸 이름에 걸어 중첩 사본에도 듣는다. 처음 보는 칸도 이름이 비밀을 뜻하면(`app.jwt_secret`, `DB_PASSWORD_PROD`, `http.request.header.x-auth`) 가린다. 이름의 표와 판정은 `src/secret-scan/names.ts` 하나이고, 칸 이름, `{name, value}` 묶음, 머리글, 글 속의 `이름=값`이 모두 그것을 쓴다. Secret의 이름이나 키 이름을 적는 칸(`secretKey`, `serverTLSSecret`)은 ExternalSecret의 `data` 항목과 CNPG의 `certificates`에서만 남기고, 로그와 글 속 JSON에서는 가린다. 글 전체가 따옴표로 감싼 배열 원소 하나인 로그 줄(`'값',`)은 이름이 다른 줄에 있을 수 있어 통째로 가린다. `managedFields`는 없앤다.
2. **메시지의 되풀이(`echoes.ts`):** 쿠버네티스와 Argo는 칸 값을 메시지에 다시 적는다. 두 겹으로 자른다. **함정:** `view=brief`가 덜어 낸 env와 annotation의 값도 남은 메시지에 있을 수 있다. 그래서 덜어 낸 항목을 가릴 때도 가릴 값은 받은 객체 전체에서 모은다(`redact`의 `whole`).
   - 1에서 가린 값을 모아 **같은 객체의** 다른 글에서 지운다. 따옴표·줄바꿈·이스케이프가 바뀐 꼴도 찾는다. 네 글자보다 짧은 값, 메시지의 고정 낱말(`COMMON_WORDS`), 답에 보이는 이름·포트·이미지·경로(`:`, `@`, `/`로 나눈 조각까지), 시각, 한 낱말 `reason`과 같은 값은 지우지 않는다. `last-applied` 사본에만 있는 이름과 이미지는 보이는 값으로 치지 않는다.
   - 이벤트처럼 원래 칸이 없는 글은 알려진 앞말(`ECHOES`) 뒤를 자른다. 닫는 표시가 없으면 끝까지 자른다.
3. **비밀 검사(`src/secret-scan/scan.ts`):** 남은 모든 글과 JSON 키에서 자격, 쿠키와 인증 머리글의 값(`headers.ts`), 이메일, tailnet 이름, Tailscale 주소를 `[masked:종류]`로 바꾼다. 자리를 짚을 수 없으면 그 칸 전체가 `[masked:blocked]`다. 값이 어디서 끝나는지 분명하지 않으면(더 들여 쓴 다음 줄, 닫는 따옴표에 붙은 글, 닫히지 않은 따옴표) 남은 줄이나 칸까지 가린다(`open-end.ts`). 이 규칙은 중계에만 있다: 같은 검사를 쓰는 답 글과 결과 검사에서는 다음 줄의 설명까지 지우거나 결과 전체를 막는다.
4. **마지막 확인:** 완성한 답 전체에 비밀 꼴이 남았으면 통째로 막는다(`secret_remains`). 로그와 지표의 항목은 자른 뒤에 하나씩 보고 그 항목만 비운다(`blocked: true`). 이어진 글로 보면 두 줄에 걸친 글이 비밀 꼴로 읽혀, 로그 한 줄이 답 전체를 막는다.

**가림은 넘칠 수 있다.** 여러 줄 로그에서 가린 값 바로 뒤의 들여 쓴 줄(스택 추적 등)과, 따옴표로만 감싼 한 줄 로그도 사라진다. 줄 글의 `Cookie: `와 `Authorization: `은 값이 어디서 끝나는지 알 수 없으면 줄 끝까지 가리므로 뒤에 붙은 상태 코드도 사라진다. env에만 있는 호스트 이름처럼 비밀이 아닌 값도 같은 객체의 메시지에서 `[masked]`가 된다.

**못 잡는 것:**

- **이벤트 속 값:** 이벤트에는 원래 칸이 없다. `ECHOES`가 모르는 꼴의 메시지에 이름도 꼴도 없는 값이 나오면 남는다. 앱이 쓴 종료 메시지에서도 그 객체의 칸에 없는 값(Secret에서 읽은 값)은 같다.
- **짧거나 흔한 값:** 네 글자보다 짧은 값과 `COMMON_WORDS`에 있는 낱말은 메시지에 남는다. 명령이나 설정 글의 일부만 되풀이되면 줄, `이름=값`, 플래그 뒤의 값까지만 찾는다.
- **잘린 메시지의 끝:** 칸 값이 가운데에서 잘린 채 메시지가 끝나면, 공백과 따옴표를 뺀 길이가 64자보다 짧은 값은 앞부분이 남는다. `ECHOES`가 아는 꼴은 잘려도 끝까지 가린다.
- **드문 병합·검증 오류:** `cannot find merge key … in merging list element:`, `invalid element type in merging list:`, `Not found: "값"` 뒤의 값은 원래 칸이 같은 객체에 없으면 남는다.
- **주소의 `#` 뒤:** 이벤트에 되풀이된 주소에서는 질의만 가린다. 칸에서는 `#` 뒤도 가린다.
- **꾸민 값의 시간:** 앞머리가 같은 값 수백 개와 그 앞머리를 되풀이한 메시지는 가림을 몇 초 붙든다(1.8MiB에 약 4.5초). 크기에 비례하고, 객체를 쓸 수 있는 쪽만 만든다.
- **비밀을 뜻하지 않는 이름:** 규칙에 없는 칸이나 글의 `PIN=1234` 같은 값. 짧은 도구 옵션은 `curl -u`, `redis-cli -a`, `mysql -p`, `sshpass -p`만 안다.
- **넓은 세션 이름:** `session=…`, `sid=…`은 쿠키 안이 아니면 남긴다. 올리브의 세션 이름과 실행 ID도 그 이름을 쓴다. `session_id`, `sessionid`, `JSESSIONID`, `connect.sid` 등은 UUID 꼴이어도 가린다: 로그인 세션인지 글로는 알 수 없다.
- **소문자 16진 비밀:** digest와 구별되지 않아 이름이 붙어 있을 때만 가린다.
- **Issuer의 `vault.auth.appRole.roleId`:** 비밀번호가 아닌 신원 값이라 남긴다.
- **여러 로그 줄에 나뉜 비밀:** 줄마다 따로 검사한다. 줄마다 찍힌 PEM의 짧은 끝 줄은 남을 수 있다. 여러 줄로 찍은 머리글 배열은 따옴표로 감싼 원소 하나뿐인 줄만 가린다. 한 줄에 원소가 둘 이상이거나, 따옴표가 없거나, 다른 글이 붙은 줄의 값은 이름이 앞줄에만 있으면 남는다. 확실히 막으려면 앱이 머리글을 찍기 전에 값을 빼야 한다.
- **다른 글에 섞인 JSON 속 이름-값 쌍:** `sent {"name":"DB_PASSWORD","value":"…"}`처럼 앞뒤에 글이 붙은 JSON은 풀지 않는다. `"password":"…"`처럼 이름이 바로 붙은 값은 가린다.
- **앞에 글이 붙고 두 겹 넘게 감싼 JSON:** `INFO sent {"body":"{\"body\":\"{…}\"}"}`처럼 안쪽 따옴표에 역슬래시가 여럿 붙으면 이름이 바로 붙은 값도 남는다.
- **질의로 떼어 낸 칸:** 가림은 답에 함께 온 칸만 본다. `db_password` 칸의 값이 되풀이된 `_msg`만 받으면 꼴이 없는 값은 남는다. `delete`, `uniq by`, `top by`, `stats by`, `field_values`, 지표의 `sum by`도 같다. 로그 한 줄이나 label 묶음의 맨 위 칸 `value`는 `name`이 함께 오지 않으면 가리므로, `{name: "DB_PASSWORD", value: …}` 줄에 `| fields value`를 물어도 값은 나오지 않는다. 세는 질의의 결과에 `as value`로 이름을 붙이면 그 수도 가려지니 다른 이름을 쓴다.
- **질의로 캐묻기:** `_msg:~"token=a.*"`의 줄 수처럼, 가린 값을 조건으로 맞혀 보는 질의는 글을 보는 모드에서는 막지 않는다. 줄인 모드의 줄 수 세기는 온전한 낱말만 받는다.
## 기록

요청마다 stdout에 JSON 한 줄이다(`relay.ts`의 `AuditLine`). 로그·지표의 `resource`는 `logs/query`처럼 길의 이름이다. 시각, 리소스, 네임스페이스, 결과 코드, 크기, 까닭만 있다. 객체 이름, 셀렉터, 질의, 받은 경로, 본문, 토큰은 싣지 않는다.

## 단순하게 고른 것

- **커서는 실행에 묶지 않는다.** 경로와 조건에만 묶고 메모리에 둔다. 부르는 쪽이 진단 실행기 하나라 다른 실행의 커서와 섞일 일이 없다. 부르는 실행이 둘이 되면 실행 ID를 함께 묶어야 한다.
- **가린 주소를 서로 잇는 별칭이 없다.** 같은 주소 둘이 같은 것인지 답만으로는 알 수 없다.
- **조회 횟수와 누적 크기는 세지 않는다.** 실행 하나의 상한이라 부르는 도구가 센다.
