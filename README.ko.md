# dsh-ai-subtitle

**한국어** · [简体中文](README.md) · [English](README.en.md) · [日本語](README.ja.md)

[![hygiene](https://github.com/yanxijian/dsh-ai-subtitle/actions/workflows/hygiene.yml/badge.svg)](https://github.com/yanxijian/dsh-ai-subtitle/actions/workflows/hygiene.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![npm](https://img.shields.io/npm/v/dsh-ai-subtitle.svg)](https://www.npmjs.com/package/dsh-ai-subtitle)
[![Node](https://img.shields.io/badge/Node-22%2B-brightgreen.svg)](https://nodejs.org/)

<!-- translated-from: README.md sha256:c399e32c7af6 -->

DeepSeek Harness(DSH)용 자막 플러그인으로, 일본어 영상을 일중 이중 언어 SRT로 변환합니다. 필요한 런타임(ffmpeg, CPython, PyTorch, transformers)은 지정한 디렉터리에 모두 설치되므로 Python, ffmpeg, 모델을 미리 준비할 필요가 없습니다.

```
영상/오디오 ──ffmpeg──▶ 16 kHz wav ──에너지 VAD + Whisper──▶ asr.json (발화마다 1건, 시작·종료 시각 포함)
             ──문장 분할──▶ cues.json (프래그먼트 구간, 편집 가능) ──커버리지 검증──▶ subtitles.srt
```

## 기능

- **런타임 자동 설치**: 정적 ffmpeg와 ffprobe, CPython 3.12, 가상 환경, PyTorch(CUDA 12.8), transformers를 하나의 디렉터리에 설치합니다. 그 디렉터리를 삭제하면 완전히 제거됩니다.
- **다운로드 소스 측정**: ffmpeg, Python, PyPI, 모델 네 갈래를 설치 시 한 번씩 측정합니다. 국제 소스는 실측으로 1.5배 이상 빠를 때만 사용하고, 그 외에는 국내 미러를 유지합니다.
- **일본어 인식**: kotoba-whisper-v2.0을 사용하며 에너지 VAD로 음성 구간을 먼저 나눕니다. CUDA를 사용할 수 없으면 CPU로 대체하고 그 이유를 로그에 남깁니다. 전사 후에는 근거가 분명한 되감기 중복을 합치고 고립된 짧은 환각을 자동 정리하며, 세부 내용은 `asr.json`의 `diagnostics.cleanup`에 기록합니다.
- **백그라운드 작업**: 진행률, 단계, 로그 끝부분을 표시합니다. 실행 중인 작업은 취소할 수 있으며 프로세스 트리 전체를 종료합니다.
- **프로젝트 관리**: 고정, 숨김, 참조만 삭제 또는 로컬 파일까지 삭제의 두 가지 방식.
- **큐 편집**: 일본어와 중국어 텍스트 수정, 분할, 다음 큐와 병합, 시작·종료 시각을 0.1초 단위로 조정, 자동 시각 복원.
- **SRT 내보내기**: UTF-8 BOM과 CRLF를 사용하며, 내보내기 전에 프래그먼트 커버리지를 검증합니다.
- **자동 번역**: DSH에 설정된 모델로 배치를 보내며 용어집과 사용자 의견을 함께 전달합니다. 모델을 쓸 수 없으면 수동 붙여넣기도 가능합니다.
- **배경과 용어**: 프로젝트 단위 태그와 설명이 매번 번역 프롬프트에 포함됩니다. 용어집은 CSV로 가져오기/내보내기가 가능하며 잘못 들은 이름도 수정합니다.
- **일본어 교정**: 번역 전에 인식 오류(동음어, 누락, 끊어 읽기)를 교정하고 변경된 줄 수를 보고합니다.
- **전체 영상 사전 통독**: 필요하면 모델이 먼저 전체 전사를 읽고 줄거리, 인물, 작품, 용어, 화제, 말투, 잘못 들은 의심 지점을 `overview.json` / `overview.md`에 저장합니다. 이후 모든 일본어 교정 배치는 이 문맥을 사용합니다. 일본어를 몰라도 쓸 수 있고, 툴바의 「AI 전체 통독」에서 따로 실행할 수도 있습니다.
- **AI 인식 점검**: 텍스트 밀도가 낮은 구간, 긴 저밀도 구간, 음성은 있지만 자막이 없는 구간을 여러 창으로 다시 듣고 전체 요약과 함께 모델이 검토합니다. 기본 24개 구간은 `maxSuspects`로 최대 60개까지 늘릴 수 있으며, 전체 영상에서 우선순위를 골라 앞부분만 점검하지 않습니다.
- **화자 힌트(실험적)**: 선택적 읽기 전용 사이드카 `python/speaker_sidecar.py`가 익명 음성 클러스터를 `speakers.json`에 출력합니다. 패널에서 클러스터와 발화 턴을 보고 수동 이름을 저장할 수 있으며, 화자를 자동 확정하거나 자막을 바꾸지 않습니다.
- **프로젝트 폴더**: 기본은 "문서" 폴더이며 변경과 기존 프로젝트 이동을 지원하고 탐색기에서 열 수 있습니다.
- **최근 사용**: 미디어 선택 시 최근 파일과 폴더를 펼쳐 볼 수 있습니다.
- **줄 삭제**: 필요 없는 줄을 삭제(내부적으로 건너뛰기)해도 커버리지와 내보내기에 영향이 없습니다.
- **파일 찾아보기**: 내장 브라우저로 빠른 위치를 제공하고 마지막 디렉터리를 기억합니다.

미구현: ASS 내보내기(스타일 자막).

## 사용 방법

용어집(인명·용어·배경 템플릿)은 프로젝트 간 공유되며 번역할 때 자동으로 합쳐집니다. 품질 보고서는 빈 줄, 너무 짧거나 긴 줄, 가나 혼입, 길이 비율, 거의 동시에 중복된 줄, 인접 줄 끝부분 중복, 신뢰도 높은 화자 변화 후보를 보여 주며, 선택적 `speakers.json`이 있으면 익명 클러스터 혼재를 `speaker_mix`로 표시합니다. "정리"는 짧은 줄을 합치고 긴 줄을 문장부호와 단어 경계를 우선해 나누며, "스마트 분할"은 의미와 화자 전환에 따라 다시 나눕니다(화자 변화 후보 참고). 자막은 영상과 같은 폴더에 같은 이름으로 내보낼 수 있고(기존 파일은 `(1)`, `(2)`로 이름 변경), 전사 후 `audio.wav`를 삭제해 공간을 절약할 수 있습니다.

패널 하단의 「사용 설명」에서 같은 안내를 열 수 있습니다. 처음 사용하는 순서:

1. **런타임 설치**(한 번만): ffmpeg, Python, PyTorch 약 3 GB를 내려받습니다. NVIDIA GPU가 있으면 CUDA, 없으면 CPU. Whisper 모델(약 1.6 GB)을 함께 받을 수도 있습니다.
2. **전사**: 영상이나 음성을 선택해 시작합니다. 작업 카드에 진행률이 보이고 취소할 수 있으며, 끝나면 프로젝트가 목록에 추가됩니다. 전사 카드의 "후처리"에서 자동 정리, 강한 격리(고립된 짧은 응답 추가 제거), 화자 변화 감지를 켜고 끌 수 있습니다(기본값 모두 켜짐).
3. **번역**: 프로젝트를 열고 모델을 고른 뒤 「이 배치 번역」 또는 「남은 배치 모두 번역」. 기본값으로 「AI가 전체 영상을 먼저 읽고 일본어를 교정」이 체크되어 있습니다. 전체 요약이 없으면 모델이 먼저 전사 전체를 읽고, 줄거리·인물·고유명사를 바탕으로 각 배치를 교정하며 번역합니다. 「병렬 번역」은 기본적으로 꺼져 있고, 더 빠르게 하려면 켜세요.
4. **교정/수정**: 「줄별 수정」에서 일본어·중국어 수정, 분할·병합, 0.1초 단위 시간 조정, 불필요한 줄 삭제가 가능합니다. 줄이나 배치에 의견을 남기고 「의견 저장 후 재번역」을 누르면 반영됩니다.
5. **내보내기**: 「자막 내보내기」로 영상과 같은 이름의 `.srt`를 만듭니다.

「배경과 용어」의 태그와 설명은 매번 번역 프롬프트에 포함됩니다. 인명·작품명·프로그램 분위기는 여기에 적으세요. 용어집은 CSV 붙여넣기 가져오기와 내보내기를 지원합니다. 툴바의 「AI 전체 통독」에서 `overview.md`를 따로 생성·갱신할 수 있습니다.

### 주의

- Windows 전용, DSH 0.2.1 이상;
- 전사는 로컬에서 실행됩니다. 번역은 선택한 자막 텍스트만 DSH에 설정된 모델 서비스로 보냅니다;
- API key를 저장하지 않습니다(자격 증명은 DSH가 관리);
- 프로젝트 기본 위치는 「문서\\DshSubtitle\\projects」이며 패널에서 변경하거나 열 수 있습니다;
- 몇 시간짜리 영상은 전사에 시간이 걸리므로 먼저 전사한 뒤 여러 배치로 나눠 번역하는 편이 좋습니다;
- 패널 API는 DSH 페이지의 동일 출처 요청만 허용합니다. 다른 프로그램이 직접 호출하면 거부됩니다.
- 프로젝트 삭제 시 「목록에서 제거」와 「로컬 파일까지 삭제」를 고를 수 있으며 후자는 되돌릴 수 없습니다.

## 설치

```sh
dsh plugin --profile <profile> add dsh-ai-subtitle
```

데스크톱에서는 **Plugins → Add plugin**에서도 설치할 수 있습니다. 플러그인 id는 `dsh-ai-subtitle`이며,
설치 후 왼쪽 내비게이션에 「字幕工作台」가 나타납니다.

로컬 체크아웃에서 설치하려면:

```sh
dsh plugin --profile <profile> add link:/path/to/dsh-ai-subtitle
```

이 저장소는 DSH 번들이기도 하며, `package.json`의 `dsh.bundle.patch`와 `cordis.patch.yml`로
선언합니다.
## 패널

DSH의 메인 패널과 왼쪽 내비게이션 항목으로 등록되며, 설정 섹션과 오른쪽 사이드바 탭도 제공합니다. 위에서 아래로:

- **상태**: 런타임 디렉터리, 준비 여부, 컴포넌트별 배지(초록은 이 플러그인이 설치, 파랑은 외부 경로, 노랑은 없음). 배지를 누르면 재설치하거나 기존 디렉터리를 지정할 수 있고, 이 플러그인이 설치한 것은 `×`로 개별 삭제할 수 있습니다.
- **런타임**(기본 접힘): 설치와 복구, 모델 동시 다운로드, 전체 이전, 다운로드 소스와 측정 속도(다시 측정 가능).
- **전사**: 미디어 경로와 「찾아보기」 버튼.
- **작업**: 진행률 표시줄, 단계, 로그 끝부분. 실행 중에는 「취소」.
- **프로젝트**: 고정, 숨김 표시, 삭제(참조만 또는 로컬 파일까지). 프로젝트를 열면 대화상자에서 SRT 내보내기, `cues.json` 가져오기, 큐 편집과 미리보기를 사용할 수 있습니다.

## 에이전트 도구

| 도구 | 역할 |
|---|---|
| `subtitle_status` | 런타임 디렉터리, 컴포넌트 상태, 최근 작업 |
| `subtitle_install` | 런타임 설치 또는 복구(`installDir`, `withModel`) |
| `subtitle_transcribe` | 영상 또는 오디오를 `asr.json`으로 전사 |
| `subtitle_job` | 작업 진행률과 결과(`waitSeconds`로 대기) |
| `subtitle_export` | `asr.json`과 큐 파일로 SRT 내보내기(커버리지 검증) |
| `subtitle_review` | 배치 교정: 배치 가져오기, 반환된 줄 반영, 커버리지·용어 검증([docs/REVIEW.md](docs/REVIEW.md)) |
| `subtitle_glossary` | 용어집: 조회, CSV 내보내기, 파일 또는 온라인 URL에서 가져와 병합 |

## 데이터와 API

패널은 로컬 JSON API(`/dsh-ai-subtitle/api/…`)를 사용합니다: `status`, `job`, `job/cancel`, `projects`, `project`, `install`, `transcribe`, `pin`, `restore`, `delete`, `import-cues`, `save-cues`, `export`, `fs/list`, `fs/places`, `fs/pick`, `runtime/probe`, `runtime/remove`, `runtime/use-path`, `runtime/clear-path`, `runtime/migrate`, `debug`. 이 경로들은 localhost에서만 대기하며 DSH의 `/api` 인증을 거치지 않습니다. 로컬 사용을 전제로 합니다.

## 런타임 디렉터리

기본값은 `%LOCALAPPDATA%\DshSubtitle`이며 설치할 때 다른 디렉터리를 지정할 수 있습니다.

```
<root>/
  bin/          ffmpeg.exe  ffprobe.exe
  python/       공식 설치 프로그램으로 설치한 CPython 3.12
  venv/         가상 환경(torch, transformers)
  models/       Hugging Face 캐시(HF_HOME)
  projects/     전사마다 하나의 디렉터리: audio.wav, asr.json, meta.json, cues.json, subtitles.srt
  cache/        다운로드 캐시
  logs/         client.log(패널 진단 로그)
  state.json    다운로드 소스, 백엔드, CUDA 측정 결과, 경로 재정의, 마지막 프로젝트
  registry.json 고정과 숨김 상태
  runtime.json  이 플러그인이 설치했다는 표식
```

큰 의존성은 모두 `<root>` 안에 있어 그 디렉터리를 삭제하면 완전히 제거됩니다. DSH 프로필에 쓰지 않고 기존 Python 환경도 변경하지 않습니다. 이전 후에는 새 위치를 가리키는 포인터를 `%LOCALAPPDATA%\DshSubtitle.location.json`에 남깁니다.

## 명령줄 도구

`scripts/`에는 DSH 없이 사용할 수 있는 보조 스크립트가 있습니다:

- `install-cli.js`: `node scripts/install-cli.js [root] [--with-model]`로 설치 프로그램을 실행;
- `build_srt.js`, `qa_cues.js`: `asr.json`과 큐 파일로 SRT를 내보내거나 검증;
- `split_fragments.py`: 프래그먼트를 여러 조각으로 나눠 배치 교정에 사용;
- `patch_cues.js`: `patch.json`에 따른 결정적 삭제·치환(프로젝트 텍스트를 코드와 분리);
- `check-client.mjs`: `client.js` 구문과 최상위 선언 스냅숏을 대조해 선언 누락으로 패널이 렌더링되지 않는 일을 방지합니다.

## 알려진 제한

- **Windows 전용**: ffmpeg 패키지와 경로 처리가 Windows를 전제로 합니다.
- **구간 단위 시각**: transformers 5.x와 kotoba-whisper의 `return_timestamps="word"`는 `IndexError`를 발생시키므로 프래그먼트마다 시작·종료 시각만 있고 단어 단위 시각은 없습니다.
- **번역은 설정된 모델 사용**: DSH 모델 서비스를 호출하므로 추가 API key가 필요 없습니다.
  모델을 쓸 수 없으면 수동 붙여넣기로 전환할 수 있습니다.
- **자동 정리는 텍스트와 시각만 사용**: 짧은 환각 판정은 음성 신뢰도를 읽지 않습니다. 기본 강한 격리는 앞뒤 모두 3.0초 이상 조용한 고립된 짧은 응답이나 뒤에 3.0초 이상 조용한 연속 짧은 응답에도 C/D 규칙을 적용합니다. `autoCleanup:false`로 전체를, `strongIsolation:false`로 C/D만 끌 수 있으며 패널 스위치와 `--no-auto-cleanup` / `--no-strong-isolation`도 같습니다.
- **인식 점검은 근거일 뿐 정답이 아님**: 다시 듣기는 음악, 웃음, 캐릭터 음성, 창 선택의 영향을 받습니다. 자동 적용은 고신뢰도만이며 중간 신뢰도의 교체·삽입은 하나씩 확인하세요.
- **화자 힌트는 후보**: MFCC·피치·에너지 검출은 놓치거나 과하게 잡을 수 있으며, 품질 보고서와 스마트 분할 힌트에만 쓰이고 자막은 바꾸지 않습니다. 화자 사이드카는 실험적이며 별도 의존성이 필요합니다(`requirements-speaker.txt`).
- **패널 언어**: 패널은 현재 중국어 간체만 지원합니다. 플러그인 진입점의 제목과 설명은 영어/중국어 두 가지입니다.
- 첫 설치에 약 3 GB(CUDA 빌드와 모델)를 내려받으며 안정적인 회선이 필요합니다.

## 개발

`/plugins/<package>/client.js`는 immutable 캐시로 제공되며 revision은 파일 mtime과 크기에서 결정됩니다. `client.js`를 수정한 뒤에는 플러그인을 다시 로드(`remove_bundle` + `install_bundle`, 또는 DSH 재시작)해야 합니다. 페이지를 새로 고치는 것만으로는 이전 번들이 계속 사용됩니다. 패널 상단의 `ui-…` 표식이 현재 빌드입니다.

앞으로의 계획은 [docs/PLAN.md](docs/PLAN.md)에 있습니다.

품질·교정 원칙과 개선 우선순위는 [docs/QA_GUIDELINES.md](docs/QA_GUIDELINES.md)에 있습니다.

정리/검출 모듈과 복원한 런타임·설치 프로그램·API·저장소·클라이언트 회귀 테스트는 모델이나 실제 프로젝트 음성이 필요 없습니다. Python:
`python -m unittest tests.test_audit tests.test_worker tests.test_overlap tests.test_hallucination tests.test_hallucination_strong tests.test_speaker tests.test_audit_selection tests.test_speaker_sidecar`.
Node:
`node --test tests/api.test.mjs tests/audit.test.mjs tests/client-lifecycle.test.mjs tests/client.test.mjs tests/cues.test.mjs tests/installer.test.mjs tests/overview.test.mjs tests/punct.test.mjs tests/resplit.test.mjs tests/resume.test.mjs tests/review.test.mjs tests/runtime.test.mjs tests/storage.test.mjs tests/test_audit_apply.mjs tests/test_cues.mjs tests/test_quality.mjs tests/test_resplit.mjs tests/test_overview.mjs tests/test_prompt.mjs tests/test_speakers.mjs`.

## 라이선스

MIT. 런타임 구성 요소는 각자의 라이선스를 따릅니다: ffmpeg(npm 미러 정적 패키지 또는 gyan.dev), CPython(PSF), PyTorch(BSD-3), transformers(Apache-2.0). 기본 모델 [`kotoba-tech/kotoba-whisper-v2.0`](https://huggingface.co/kotoba-tech/kotoba-whisper-v2.0)은 모델 카드를 따릅니다.
