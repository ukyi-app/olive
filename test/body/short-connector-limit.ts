// 본체 init 시험의 preload: 연결기가 한 번도 보이지 않을 때의 상한(60초)만 줄인다. 진입점은 이 값을 인자나 환경으로 받지 않으므로 시험이
// 진입점 앞에 --preload로 붙인다.
import { CONNECTOR_WATCH } from "../../src/body/config.ts";

Object.assign(CONNECTOR_WATCH, { findLimitMs: 2_000 });
