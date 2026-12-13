# Qubitcent 시작하기

> Translation pending payment terminology review. [English reference](../../README.md).

[언어 목록](README.md) · [영문 소개](../../README.md)

Qubitcent는 연구용 결제 프로토콜을 TypeScript로 구현한 참조 코드입니다. 한 번의 결제에 ML-DSA-65와 SLH-DSA-SHA2-192s 서명이 모두 필요합니다. 같은 블록에 서명한 검증자들의 투표권 합계는 전체의 3분의 2를 넘어야 합니다.

[Bitcointalk의 Qubitcent 토론(영어)](https://bitcointalk.org/index.php?topic=5602770.0)에서 의견을 나눠 주세요. 공개 게시판이므로 개인정보나 보안 문제에 관한 보고는 올리지 마세요.

**현재는 로컬 테스트만 가능합니다.** 누구나 관찰자로 참여할 수 있는 공개 테스트넷을 준비하고 있습니다. 메인넷은 보류 중이며 공개 판매도 없습니다. 테스트 단위 tQC에는 금전적 가치가 없습니다. 독립된 운영자, 서명된 초기 배분, 복구 훈련, 외부 검토가 출시 기준을 충족해야 합니다.

## 로컬에서 실행하기

Node.js 24와 OpenSSL 3.5를 준비하세요. 새로 내려받은 프로젝트의 최상위 디렉터리에 기존 `devnet/`이 없는지 확인한 뒤 다음 명령을 실행하세요.

```sh
npm ci
npm run typecheck
npm run vectors
npm test
npm run devnet:init
npm run devnet:start
```

다른 터미널에서 `npm run web:dev`를 실행하고 화면에 표시된 로컬 주소를 여세요. 각 프로세스는 `Ctrl+C`로 중지할 수 있습니다.

**안전 수칙.** 테스트 키만 사용하세요. 실행 도구가 `devnet/wallets/`에 테스트 키를 평문으로 저장합니다. 이 파일을 공개하거나 실제 자금을 보내거나 복구 비밀번호를 공유하지 마세요. 한 컴퓨터에서 실행한 검증자 네 명만으로 운영의 독립성을 입증할 수 없습니다. 보안 문제는 비공개로 신고하세요.

## 영문 문서

[프로토콜 명세](../../PROTOCOL.md) · [관찰자 안내](../observer.md) · [출시 기준](../launch.md) · [네트워크 보안](../network-security.md) · [기여 안내](../../CONTRIBUTING.md) · [보안 신고](../../SECURITY.md)
