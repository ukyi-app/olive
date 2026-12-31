# 도구 없는 Claude Code에 한 번 묻기 (`ask.ts`)

글 하나를 도구가 하나도 없는 Claude Code에 한 번 보이고, 끝을 닫힌 값으로 돌려준다. **역할마다 복사하지 않고 여기서 함께 쓴다:** 도구를 끄는 인자와 첫 줄의 판정이 두 벌이면, Claude Code의 판을 올릴 때 한쪽만 고쳐 다른 역할에 도구가 켜질 수 있다.

**남의 글을 읽는 역할만 부른다. 도구가 필요한 역할은 부르지 않는다.** 작성은 `src/author/claude.ts`, 진단은 `src/diagnosis/claude.ts` 가 따로 띄운다.

## 부르는 규칙

```ts
const end = await askClaude({ claudeBin, stateDir, auth, relayUrl, model: { name, effort }, system, material, limits, signal });
// { kind: "answered", text } 또는 { kind: "stopped", reason, resetsAt }
```

- **역할이 고르는 것은 `model`, `system`, `limits` 다.** 역할의 파일 하나(읽기는 `src/reader/claude.ts`, 리뷰는 `src/reviewer/claude.ts`)가 모델과 지시를 상수로 채운다. 부탁이나 남의 글에서 받지 않는다.
- **도구, 설정, 환경, 인자, API 키를 넘기는 칸은 없고, 더하지 않는다.** 구독이 아닌 방식이나 API 키 꼴의 값은 띄우기 전에 `auth_not_subscription` 으로 끝난다.
- **남의 글은 `material` 에만 싣는다.** 표준 입력으로 간다. `system` 은 인자라 같은 기계의 프로세스 목록에 보인다.
- **`material` 의 `@경로` 는 부르는 쪽이 이스케이프한다.** 하지 않으면 첨부를 막는 것은 환경 하나(`CLAUDE_CODE_DISABLE_ATTACHMENTS`)뿐이다. 그런 역할은 이스케이프하지 않은 자료로도 실측한다.
- **`stateDir` 은 없는 폴더여야 하고 그 부모는 있어야 한다.** 아니면 `state_dir_failed` 다. 역할이 이미 만든 폴더가 있으면 그 아래의 새 이름을 넘긴다. 여기서 지우지 않는다.
- **결과의 꼴은 부르는 쪽이 읽는다.** `text` 는 모델이 쓴 글 그대로이고 믿지 않는 글이다. Claude Code의 `--json-schema` 를 쓰지 않는다: 그것은 도구(`StructuredOutput`)로 답하게 해 도구가 없다는 확인과 맞지 않는다.
- **답에 자격이 들었는지는 보지 않는다. 부르는 쪽이 내보내기 전에 본다.** 어느 단계의 어떤 까닭으로 끝낼지가 역할의 결과에 든다. 읽기는 검사기를 지난 결과에 자격 전체가 있으면 버린다. 조각은 보지 않는다. 리뷰, 작성, 진단은 16자 조각까지 본다(`credential-echo.ts`).
- **`rate_limit`, `billing`, `usage_credits` 면 다시 부르지 않는다.** `resetsAt` 은 앞의 둘에만 있을 수 있고, 거절된 창이 모두 풀리는 때다(`limit-reset.ts`). 코드가 관리자에게 보일 글로 바꿀 때는 같은 파일의 `opensWhen` 을 쓴다.
- **`/etc/claude-code` 를 이미지에 두지 않는다.** 빈 값이 아닌 관리 설정이 있으면 Claude Code가 내장 플러그인(`sec-default`)을 켜고, `mismatch_plugins` 로 멈춘다.

까닭의 이름은 `ask.ts` 의 `NotStarted` 와 `StopReason`, `ask-stream.ts` 의 `Failure` 에 있다. 뜻은 [src/reader/role.md](../reader/role.md)의 `reader` 까닭 표와 같다. **이름을 더하면 읽기와 리뷰의 결과에도 그 이름이 생긴다:** 감독의 두 표(`src/supervisor/scheduler/reader-result.ts` 의 `FAILED_REASONS`, `src/reviewer/pull-reasons.ts`)에 함께 더하고, 감독을 역할 이미지보다 먼저 올린다. 앞 판의 감독은 모르는 이름의 결과를 확인하지 못한 것으로 다룬다.

## 도구가 없는 것

끄는 것은 인자와 환경(`ask.ts` 의 `askArgv`, `askEnv`), 확인하는 것은 첫 줄과 뒤의 이벤트(`ask-stream.ts`)다.

- **첫 줄을 보고 멈춘다.** 다르면 그 자리에서 SIGTERM을 보내고 답을 받지 않는다. 함정: 실측에서는 그때 요청 하나가 이미 떠나 있었다. 막는 것은 답을 쓰는 것이지 첫 요청이 아니다.
- **물음은 하나다.** 응답이 시작되기 전의 API 오류에는 Claude Code가 같은 요청을 두 번까지 다시 보낸다(429, 5xx). 답이 온 뒤의 요청은 `--max-turns 1` 로 막는다. 응답이 한 번 시작된 뒤에 둘째 응답이 시작되면 `asked_again` 으로 버린다.
- **함정: 응답이 중간에 끊겨도 Claude Code는 다시 묻고, 두 응답의 시작이 모두 흐름에 온다(실측).** 응답마다 입력을 따로 견주면 둘의 합이 상한을 넘어도 지나간다. 멈춘 때는 둘째 요청이 이미 떠난 뒤다.
- **함정: 출력 상한과 모델의 거절에서는 Claude Code가 지어낸 말로 다시 묻는다.** 끝난 까닭이 온 자리에서 멈추지만, 다음 요청이 떠난 뒤일 수 있다. 그 답은 받지 않는다.

## 답을 받는 조건

아래가 모두 맞을 때만 `answered` 다. 하나라도 확인하지 못하면 답이 온전해 보여도 버린다.

- **응답의 시작이 정확히 하나이고 입력의 수가 상한 안이다.** 수는 `message_start` 의 `usage` 에서 읽는다.
- **그 응답이 끝났고 출력의 수가 상한 안이다.** 수는 `message_delta` 의 `usage.output_tokens` 에서 읽는다. Claude Code는 API가 준 칸을 그대로 내보낸다(실측).
- **그 응답을 시작한 모델이 부탁한 모델이다.** `message_start` 의 `message.model` 을 본다. 이름이 없거나, 다르거나, 오류용 `<synthetic>` 이면 `mismatch_model` 이다. 날짜 8자리가 붙은 이름은 같은 모델로 본다. **함정: 첫 줄의 `model` 과 마지막 결과의 `modelUsage` 는 근거가 못 된다.** 다른 모델이 답해도 부탁한 이름이 적힌다(2.1.358 실측).
- **마지막 결과가 턴이 끝까지 갔다고 적었다.** `subtype` 이 `success`, `is_error` 가 `false`, `terminal_reason` 이 `completed` 이고 `api_error` 로 시작하는 칸이 모두 없거나 `null` 이어야 한다(`stream-lines.ts`, 진단과 작성도 함께 쓴다). 앞의 셋은 빠져도 버린다. API의 실패를 적었으면 그 까닭의 이름이고, 그 밖에는 `execution_error` 다. 적힌 `stop_reason` 이 정상 종료가 아니어도 버린다. 앞의 `message_delta` 가 정상으로 끝났다고 했어도 같다. 답이 오기 전에 429나 500을 다시 보낸 뒤의 정상 답에서 `api_error_status` 는 `null` 이다(2.1.358 실측).
- **표준 출력을 끝까지 읽었다.** 프로세스가 끝나고 500ms 안에 끝이 오지 않거나 읽다가 실패하면 `invalid_stream` 이다. 이미 읽은 줄이 한도나 로그인 같은 실패를 말했으면 그 까닭이 남는다.

## 추가 과금 (`usage-credits.ts`)

계정의 추가 과금(usage credits)이 켜져 있으면 구독의 한도를 넘어서도 돈을 내며 계속 돈다. 그래서 한도 이벤트(`rate_limit_event`)의 `overageEnabled` 나 `isUsingOverage` 가 `true` 면 **답이 다 온 뒤에 알아도 버리고 `usage_credits` 로 끝낸다.** 진단과 작성의 스트림 판정도 이 함수를 쓴다. 풀려면 관리자가 계정 설정에서 끈다.

- **출처:** `overageEnabled` 는 [공식 문서](https://code.claude.com/docs/en/agent-sdk/typescript#sdkratelimitevent)에 있고 한도의 경고(`allowed_warning`) 때 온다. `isUsingOverage` 는 문서에 없고 실측에서만 봤다(2.1.325, `false` 만). 판을 올리면 둘 다 다시 본다.
- **`true` 하나만 본다.** `false`, 없음, `null`, 다른 형은 끝을 바꾸지 않는다. `overageStatus` 는 꺼진 계정의 정상 턴에도 `rejected` 로 와서 쓰지 않는다.
- **막지 못하는 것:** 이미 나간 과금은 되돌리지 못한다. 칸이 오지 않으면 켜져 있어도 모른다. 첫 겹은 계정 설정에서 끄는 것이다.

## 판이나 인자를 바꾸면 다시 잰다

시험의 Claude Code는 가짜다. `CLAUDE_VERSION`, 인자, 환경을 바꾸면 **부르는 역할마다** 실제 바이너리를 네트워크 없는 자리에서 가짜 API에 붙여 잰다. 명령과 볼 것은 [읽기의 role.md](../reader/role.md)와 [리뷰의 role.md](../reviewer/role.md)의 "바꾸면 다시 잰다"에 있다. 읽기가 넘기는 값의 전부는 `test/reader/fixtures/claude-launch.json` 과 견준다.
