# 관측 중계

진단 작업자의 조회 도구가 클러스터를 보는 유일한 창구다. 클러스터를 읽는 토큰은 이 프로세스만 쥐고, 부르는 쪽은 가린 JSON만 받는다. 지금은 Kubernetes 조회만 있다. 로그(`/logs/*`)와 지표(`/metrics/*`)는 403이다.

**env 값, annotation, `command`·`args`의 가림은 이 중계 한 겹뿐이다.** RBAC은 리소스를 막을 뿐 칸을 막지 못한다. `redact.ts`를 고치면 `test/observation/redact.test.ts`부터 고친다.

## 띄우기

`bun src/main/observation-relay.ts`. 다섯 환경이 모두 있어야 뜬다(이름과 꼴의 원천은 `settings.ts`).

| 환경 | 값 |
|---|---|
| `OLIVE_OBSERVATION_PORT` | 듣는 TCP 포트(`0.0.0.0`) |
| `OLIVE_OBSERVATION_AUTHORITY` | 받아들이는 Host 머리 하나. 부르는 쪽이 쓰는 `주소:포트` 그대로 |
| `OLIVE_OBSERVATION_API_URL` | API 서버의 https origin. 443이면 포트를 적지 않는다(`https://10.43.0.1`) |
| `OLIVE_OBSERVATION_TOKEN_FILE` | projected SA 토큰의 절대 경로. 요청마다 다시 읽는다 |
| `OLIVE_OBSERVATION_CA_FILE` | API 서버 CA의 절대 경로. 요청마다 다시 읽는다 |

- **프록시 환경(`HTTPS_PROXY` 등)이 있으면 뜨지 않는다.** 토큰이 든 요청이 프록시로 간다.
- **준비 확인:** `GET /readyz`. 토큰과 CA를 읽을 수 있으면 200, 아니면 503이다. API 서버가 답하는지는 보지 않는다.
- **종료 코드:** 0(SIGTERM·SIGINT), 120(환경), 121(포트를 열지 못함).
- **부르는 쪽의 신원은 확인하지 않는다.** NetworkPolicy가 진단 실행기 파드만 닿게 해야 한다.

## 부르기

`GET`만 받는다. 경로는 Kubernetes API와 같고(`/api/v1/namespaces/web/pods`), 읽을 수 있는 리소스는 `resources.ts`의 표가 전부다. 조회 도구는 그 표를 import해 모델에게 알린다. 그래서 discovery 경로를 두지 않았다.

- **목록의 질의:** `labelSelector`, `fieldSelector`, `limit`(1~100), `continue`, `resourceVersion`, `resourceVersionMatch`, `timeoutSeconds`(1~5). 하나 읽기는 `resourceVersion`만 받는다.
- **다음 쪽:** 답의 `continue`를 같은 경로에 `limit`과만 함께 준다. 조건은 중계가 기억한다.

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
| `forbidden` | 403 | 중계가 거절했다. API 서버에 묻지 않았다. `reason`은 `request.ts`의 `Refusal` |
| `not_found` | 404 | 그 이름의 객체나 CRD가 없다 |
| `cursor_expired` | 410 | 커서가 5분을 넘겼거나, 중계가 다시 떴거나, 다른 경로의 것이다. 첫 쪽부터 묻는다 |
| `too_large` | 413 | 받은 응답(2MiB)이나 가린 뒤 객체 하나(256KiB)가 상한을 넘었다. 하나도 보여 주지 못했다 |
| `upstream_rejected` | 422 | API 서버가 질의를 받지 않았다(셀렉터가 틀림) |
| `blocked` | 500 | 응답의 종류·대상이 물은 것과 다르거나, 가림이 실패했거나, 가린 뒤에도 비밀 꼴이 남았다 |
| `upstream_failed` | 502 | API 서버에 닿지 못했거나 오류·리다이렉트를 받았다 |
| `upstream_forbidden` | 502 | 중계의 ClusterRole에 그 리소스가 없다. 배포가 표와 어긋났다 |
| `busy` | 503 | 앞 요청이 자리를 쥐고 있어 7초 안에 보내지 못했다 |
| `relay_not_ready` | 503 | 토큰이나 CA 파일을 읽지 못했다 |
| `upstream_timeout` | 504 | API 서버가 5초 안에 답을 마치지 못했다. 연결을 끊었다 |

## 가림

차례는 셋이고 앞의 것이 놓친 것을 뒤의 것이 본다.

1. **칸의 자리(`redact.ts`):** env 값, annotation 값, `command`·`args`, HTTP 헤더 값, Argo의 helm·kustomize·plugin 설정, ExternalSecret 템플릿, ACME 토큰 등을 값과 상관없이 `[masked]`로 바꾼다. 경로가 아니라 칸 이름에 걸어 중첩 사본에도 듣는다. `managedFields`는 없앤다.
2. **비밀 검사(`src/secret-scan/scan.ts`):** 남은 모든 글과 JSON 키에서 자격, 이메일, tailnet 이름, Tailscale 주소를 `[masked:종류]`로 바꾼다. 자리를 짚을 수 없으면 그 칸 전체가 `[masked:blocked]`다.
3. **마지막 확인:** 완성한 답 전체에 비밀 꼴이 남았으면 통째로 막는다(`secret_remains`).

**못 잡는 것:** 꼴이 없는 값이 규칙에 없는 칸이나 앱이 쓴 메시지(종료 메시지, 이벤트)에 그대로 나오면 남는다. 소문자 16진 비밀은 digest와 구별되지 않아 이름이 붙어 있을 때만 가린다.

쿠버네티스와 Argo가 칸 값을 되풀이하는 메시지(검증 오류의 거절한 값, 실패한 훅의 명령, 프로브 주소의 질의, helm의 `--set`)는 `redact.ts`의 `ECHOES`가 따로 가린다.

## 기록

요청마다 stdout에 JSON 한 줄이다(`relay.ts`의 `AuditLine`). 시각, 리소스, 네임스페이스, 결과 코드, 크기, 까닭만 있다. 객체 이름, 셀렉터, 받은 경로, 본문, 토큰은 싣지 않는다.

## 단순하게 고른 것

- **커서는 실행에 묶지 않는다.** 경로와 조건에만 묶고 메모리에 둔다. 부르는 쪽이 진단 실행기 하나라 다른 실행의 커서와 섞일 일이 없다. 부르는 실행이 둘이 되면 실행 ID를 함께 묶어야 한다.
- **가린 주소를 서로 잇는 별칭이 없다.** 같은 주소 둘이 같은 것인지 답만으로는 알 수 없다.
- **조회 횟수와 누적 크기는 세지 않는다.** 실행 하나의 상한이라 부르는 도구가 센다.
