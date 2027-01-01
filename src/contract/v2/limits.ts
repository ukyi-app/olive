// olive-control/v2의 한도와 시간 상수. 설계(supervisor.md §9.1)에 값이 있는 v2 숫자는 없다. 공통 시간·봉투 상한(아래 첫 묶음)은 v1의
// 같은 뜻 상한을 그대로 가져왔고, 그 밖의 값은 각 상수 위에 적은 근거를 따른다. v1 값을 import하지 않고 숫자로 두는 이유: v2의 경계는
// v2 판에 고정되므로 v1 쪽의 표기와 따로 읽혀야 한다. 공통 시간·봉투 상한이 v1과 같은 값인지는 시험이 지킨다(test/contract/v2/table.test.ts).

export const CONTRACT = "olive-control/v2";

// 봉투 수명(expires_at - issued_at)의 받는 쪽 상한. v1 MESSAGE_TTL_MAX_MS와 같다.
export const MESSAGE_TTL_MAX_MS = 30_000;
// 내는 쪽 기본 수명. MESSAGE_TTL_MAX_MS 이하에서만 바꾼다.
export const MESSAGE_TTL_MS = 30_000;
// 발급 시각이 받는 쪽 시계보다 이만큼까지 앞서도 받는다. v1과 같다.
export const CLOCK_SKEW_MS = 1_000;
// nonce 기록을 지워도 되는 시간. 이보다 오래된 봉투는 시한으로 이미 거절된다(v1과 같은 식).
export const NONCE_RETENTION_MS = 2 * (MESSAGE_TTL_MAX_MS + CLOCK_SKEW_MS);
// 봉투 하나의 바이트 틀 상한. 이 모듈은 집행하지 않는다(바이트 틀이 해석 전에 자른다). v1과 같다.
export const MAX_MESSAGE_BYTES = 64 * 1024;

// 후보 내용 조회(candidate_fetch·candidate_chunk)의 크기. 설계에 값이 없다. 둘 다 받는 쪽이 본문 해석에서 강제한다.
// 전체 상한은 관리자가 정했고, 조각 크기는 봉투 틀에서 끌어낸 값이다.
// 조각 하나의 바이트 상한. base64url로 4/3배가 된 뒤 머리·서명·다른 칸을 더해도 MAX_MESSAGE_BYTES 안에 드는 2의 거듭제곱 가운데
// 가장 큰 값이다(48KiB는 base64url만으로 64KiB). 틀이 바뀌면 이 값도 다시 고른다(시험이 가장 큰 조각의 봉투를 잰다).
export const CANDIDATE_CHUNK_MAX_BYTES = 32 * 1024;
// 후보 하나의 전체 바이트 상한 1MiB(조각 32개). 관리자 결정(2026-11-19). 이보다 큰 후보는 이 판으로 옮기지 않는다: 감독은 그런
// 후보를 내지 않고, 현관은 total·offset이 이 값을 넘는 묻기·답을 본문 해석에서 거절한다. 바꾸면 offset·total의 경계가 바뀌어 새 판이다.
export const CANDIDATE_MAX_BYTES = 1024 * 1024;
// 후보 하나를 이루는 내용 조각의 최대 개수(관리자 결정 2026-11-19: 1MiB, 최대 32조각). 현관은 한 후보에 위치 32곳까지만 묻고,
// 조립은 조각이 이보다 많으면 거절한다. 같은 위치의 재시도는 그 위치의 결과를 바꿀 뿐 새 조각이 아니다. 감독이 마지막 조각 밖에서
// 조각을 꽉 채워야(candidatePieceOf) 1MiB가 32조각에 든다.
export const CANDIDATE_MAX_CHUNKS = CANDIDATE_MAX_BYTES / CANDIDATE_CHUNK_MAX_BYTES;

// PR 리뷰 내용(`publication_candidate`의 `pull_request_review`가 가리키는 바이트, reviews.ts)의 상한. 글자는 유니코드 코드 포인트로 센다.
// 전체는 조각 하나에 든다: 리뷰 작업자의 결과(v1 RESULT_MAX_BYTES, 16KiB)에서 옮긴 것이라 그보다 커질 일이 없다.
export const REVIEW_MAX_BYTES = CANDIDATE_CHUNK_MAX_BYTES;
// 실은 지적의 수. 작업자 결과의 항목 수(v1 RESULT_MAX_ITEMS)보다 많을 수 없다.
export const REVIEW_FINDINGS_MAX = 20;
export const REVIEW_PATH_MAX_CHARS = 500;
// 리뷰어 지시문의 제목과 설명의 상한과 같다.
export const REVIEW_TITLE_MAX_CHARS = 120;
export const REVIEW_DETAIL_MAX_CHARS = 1_000;
export const REVIEW_COUNT_MAX = 100_000;

// 관측 조회(observation_lookup·observation_reply)의 목록·이름 상한. 설계에 값이 없어 이 판에서 정했다. 모두 받는 쪽이 본문 해석에서
// 강제하는 경계다. 가장 큰 답의 봉투가 MAX_MESSAGE_BYTES 안에 드는지는 시험이 잰다(observations.test.ts).
// 서비스 이름의 최대 글자 수. Kubernetes 이름 한 칸(DNS label)의 길이다.
export const OBSERVATION_SERVICE_NAME_MAX = 63;
// 서비스·배포 보기의 상태 목록 길이. 현관의 조회 템플릿이 받는 행 수 상한과 같다.
export const OBSERVATION_STATUSES_MAX = 200;
// 경보 보기의 경보 수와 경보 하나가 가리키는 서비스 수. 넘는 경보는 현관이 최근 것부터 싣고 truncated로 알린다.
export const OBSERVATION_ALERTS_MAX = 16;
export const OBSERVATION_ALERT_SERVICES_MAX = 16;
// 작업 진행 보기의 입력 수. 넘는 입력은 현관이 최근 것부터 싣고 truncated로 알린다.
export const OBSERVATION_INPUTS_MAX = 16;

// 입력 원문 조회(source_fetch·source_chunk)의 크기(D-232). 후보 내용 조회의 상한(CANDIDATE_*, D-80의 1MiB)과 따로 둔다: 원문은 B-F05
// 입력 자료 하나이고 그 바이트 상한이 64KiB라 선로 경계도 그 값에 맞춘다. 받는 쪽이 본문 해석에서 강제한다.
// 원문 하나의 전체 바이트 상한. B-F05 입력 자료의 완성된 UTF-8 상한(65,536)과 같다. 위치(offset)는 이 값 미만이다.
export const SOURCE_MAX_BYTES = 64 * 1024;
// 조각 하나의 바이트 상한. 후보 조각과 같은 근거(base64url 4/3배 뒤에도 봉투 틀 안)로 고른 값이고, 마지막이 아닌 조각은 이 값을 꽉 채운다.
export const SOURCE_CHUNK_MAX_BYTES = 32 * 1024;
// 원문 하나를 이루는 서로 다른 위치의 최대 개수. 0부터 앞 조각의 끝에서만 이어 묻고 마지막 밖의 조각이 꽉 차므로 둘이다.
export const SOURCE_MAX_CHUNKS = SOURCE_MAX_BYTES / SOURCE_CHUNK_MAX_BYTES;
// B-F05 입력 자료의 인용 배열 길이 상한(빈 배열 포함). 기록이 제 칸(record)에 있는 판에서는 두 배열의 길이를 더해 센다: 같은 자료의
// 개수 판정이 판에 따라 갈리지 않게.
export const SOURCE_QUOTED_MAX = 2_000;

// 지식 글 조회(knowledge_fetch·knowledge_chunk)의 크기. 받는 쪽이 본문 해석에서 강제한다.
// 묶음 하나의 전체 바이트 상한. 위치(offset)는 이 값 미만이다. 넘는 묶음은 옮기지 않고 현관이 too_large로 답한다.
export const KNOWLEDGE_MAX_BYTES = 256 * 1024;
// 조각 하나의 바이트 상한. 후보 조각과 같은 근거(base64url 4/3배 뒤에도 봉투 틀 안)로 고른 값이고, 마지막이 아닌 조각은 이 값을 꽉 채운다.
export const KNOWLEDGE_CHUNK_MAX_BYTES = 32 * 1024;

// 배운 문장 조회(learned_fetch·learned_chunk)의 크기.
// 묶음 하나의 바이트 상한. 조각 하나에 다 들어야 하므로 후보 조각과 같은 근거(base64url 4/3배 뒤에도 봉투 틀 안)로 고른 값이고, 받는 쪽이
// 본문 해석에서 강제한다. 여유가 좁다: 문장의 수나 길이, 경로의 길이, 묻는 수, 시각의 자릿수가 늘면 넘는다(시험이 13자리 시각의 가장 큰 묶음을 잰다).
export const LEARNED_MAX_BYTES = 32 * 1024;
// 묻기 하나에 싣는 번호의 수. 받는 쪽이 본문 해석에서 강제한다. ask가 더 많으면 현관이 나눠 묻는다.
export const LEARNED_REJECTED_MAX = 20;
export const LEARNED_ASK_MAX = 40;
// 묶음에 싣는 문장의 수. 묶음을 짓는 쪽과 읽는 쪽이 본다.
export const LEARNED_NOTES_MAX = 20;
