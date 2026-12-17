#!/bin/sh
# Claude Code 배포본의 고정 파일(claude-code.release)을 읽고, 배포본을 받거나 이미 있는 파일을 대조한다.
# 본체 이미지 빌드(images/body/Containerfile)와 시험(test/images/body-image.test.ts)이 이 파일 하나를 부른다.
#
#   claude-code.sh fetch   <고정 파일> <놓을 경로>  url에서 받아 크기·sha256이 고정 값과 같을 때만 <놓을 경로>에 0555로 둔다
#   claude-code.sh verify  <고정 파일> <파일>       <파일>의 크기·sha256이 고정 값과 같은지 본다
#   claude-code.sh version <고정 파일>              고정한 판을 한 줄 찍는다
#   claude-code.sh values  <고정 파일>              대조를 지난 다섯 값을 version, platform, url, sha256, size 차례의 `이름=값` 줄로 찍는다
#
# 종료 코드(부르는 쪽이 원인을 가를 수 있게 서로 다르다):
#   64 인자가 틀림, 65 고정 파일을 읽지 못하거나 꼴이 틀림, 66 받기 실패, 67 크기가 다름, 68 sha256이 다름,
#   69 놓을 경로가 이미 있음, 70 대조할 파일이 일반 파일이 아니거나 읽지 못함, 71 받은 파일을 놓지 못함
#
# 고정 파일의 꼴: 빈 줄과 #로 시작하는 줄을 빼면 `이름=값` 줄이 version, platform, url, sha256, size 다섯 이름에 하나씩 있다.
# 모르는 이름, 겹친 이름, 빠진 이름, 꼴이 틀린 값은 65다. 값은 = 뒤 줄 끝까지이고 공백·따옴표를 벗기지 않는다(CR이 붙으면 꼴이 틀린다).
# url은 version·platform으로 정해지는 공식 배포처 주소와 같아야 한다. 이 이미지는 musl x64 하나라 platform은 linux-x64-musl뿐이다.
# 함정: 빌드는 busybox sh, 시험은 호스트의 sh(dash 등)로 돌므로 POSIX sh 문법과 두 쪽에 다 있는 명령 옵션만 쓴다.
set -u

fail() {
  code=$1
  shift
  printf 'claude-code: %s\n' "$*" >&2
  exit "$code"
}

matches() {
  printf '%s\n' "$2" | grep -Eqx -- "$1"
}

read_release() {
  { [ -f "$1" ] && [ -r "$1" ]; } || fail 65 "고정 파일을 읽지 못한다: $1"
  version='' platform='' url='' sha256='' size='' seen=' '
  # 리다이렉트한 while은 지금 셸에서 돈다(파이프와 달리). 그래서 안의 fail이 스크립트를 끝내고 읽은 값이 남는다.
  while IFS= read -r line || [ -n "$line" ]; do
    case $line in '' | '#'*) continue ;; esac
    case $line in *=*) ;; *) fail 65 "이름=값 꼴이 아닌 줄이 있다" ;; esac
    key=${line%%=*}
    value=${line#*=}
    case $seen in *" $key "*) fail 65 "겹친 이름: $key" ;; esac
    seen="$seen$key "
    case $key in
      version) version=$value ;;
      platform) platform=$value ;;
      url) url=$value ;;
      sha256) sha256=$value ;;
      size) size=$value ;;
      *) fail 65 "모르는 이름: $key" ;;
    esac
  done <"$1"
  for key in version platform url sha256 size; do
    case $seen in *" $key "*) ;; *) fail 65 "빠진 이름: $key" ;; esac
  done
  matches '[0-9]+\.[0-9]+\.[0-9]+' "$version" || fail 65 "version 꼴이 틀리다"
  [ "$platform" = linux-x64-musl ] || fail 65 "platform은 linux-x64-musl이어야 한다"
  [ "$url" = "https://downloads.claude.ai/claude-code-releases/$version/$platform/claude" ] ||
    fail 65 "url이 version·platform의 배포처 주소와 다르다"
  matches '[0-9a-f]{64}' "$sha256" || fail 65 "sha256은 소문자 16진수 64자여야 한다"
  matches '[1-9][0-9]*' "$size" || fail 65 "size는 양의 10진수여야 한다"
}

check_file() {
  { [ -f "$1" ] && [ ! -L "$1" ] && [ -r "$1" ]; } || fail 70 "일반 파일이 아니거나 읽지 못한다: $1"
  actual_size=$(wc -c <"$1" | tr -d ' ')
  [ "$actual_size" = "$size" ] || fail 67 "크기가 다르다: $actual_size (고정 $size)"
  actual_sha=$(sha256sum "$1") || fail 70 "sha256을 구하지 못했다: $1"
  actual_sha=${actual_sha%% *}
  [ "$actual_sha" = "$sha256" ] || fail 68 "sha256이 다르다: $actual_sha"
}

fetch() {
  dest=$1
  { [ ! -e "$dest" ] && [ ! -L "$dest" ]; } || fail 69 "놓을 경로가 이미 있다: $dest"
  part="$dest.part"
  rm -f "$part" && mkdir -p "$(dirname "$dest")" || fail 71 "받을 자리를 만들지 못했다: $part"
  # 받은 파일의 무결성은 TLS가 아니라 아래 크기·sha256 대조가 지킨다. 대조 전에는 이름이 .part라 놓을 경로에 없다.
  wget -q -T 60 -O "$part" "$url" || {
    rm -f "$part"
    fail 66 "받지 못했다: $url"
  }
  (check_file "$part") || {
    code=$?
    rm -f "$part"
    exit "$code"
  }
  chmod 0555 "$part" && mv "$part" "$dest" || {
    rm -f "$part"
    fail 71 "받은 파일을 놓지 못했다: $dest"
  }
}

case ${1-} in
  fetch)
    [ $# -eq 3 ] || fail 64 "사용: claude-code.sh fetch <고정 파일> <놓을 경로>"
    read_release "$2"
    fetch "$3"
    ;;
  verify)
    [ $# -eq 3 ] || fail 64 "사용: claude-code.sh verify <고정 파일> <파일>"
    read_release "$2"
    check_file "$3"
    ;;
  version)
    [ $# -eq 2 ] || fail 64 "사용: claude-code.sh version <고정 파일>"
    read_release "$2"
    printf '%s\n' "$version"
    ;;
  values)
    [ $# -eq 2 ] || fail 64 "사용: claude-code.sh values <고정 파일>"
    read_release "$2"
    printf 'version=%s\nplatform=%s\nurl=%s\nsha256=%s\nsize=%s\n' "$version" "$platform" "$url" "$sha256" "$size"
    ;;
  *) fail 64 "사용: claude-code.sh fetch|verify|version|values <고정 파일> [경로]" ;;
esac
