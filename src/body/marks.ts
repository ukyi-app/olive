// 감독이 결과의 본문 대신 또는 끝에 넣는 글. 감독 코드의 사본이다: 본체 실행 파일에 감독 코드를 넣지 않는다.
// 원천은 src/supervisor/scheduler/result-release.ts이고 test/body/init.test.ts가 대조한다.
export const RESULT_MARKS = { withheld: "비밀로 보이는 글이 있어 내주지 않음", cut: "…[뒤가 잘림]", masked: "[masked:" } as const;

// 현관(봇)이 붙이는 앞 대화 기록의 글자. 봇이 만든다. 입력 자료 v1은 기록을 quoted 앞쪽에 실어 본체가 이 글자로만 알아보고, v2는 record 칸에
// 싣는다. 꼴의 설명은 src/contract/v2.md의 "현관 기록"이고, 봇과 함께 쓰는 표본(contracts/fixtures/thread-context/samples.json)을
// test/body/thread-context.test.ts가 이 값과 대조한다.
export const THREAD_RECORD = { mark: "[현관 기록", noReplies: "(올리브의 답은 붙이지 않음)", unread: "(앞 대화를 읽지 못함)", unconfirmed: "(답을 확인하지 못함)" } as const;
