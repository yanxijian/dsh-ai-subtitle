# dsh-subtitle

**한국어** · [English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md)


[![hygiene](https://github.com/yanxijian/dsh-subtitle/actions/workflows/hygiene.yml/badge.svg)](https://github.com/yanxijian/dsh-subtitle/actions/workflows/hygiene.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/Node-22%2B-brightgreen.svg)](https://nodejs.org/)

<!-- translated-from: README.md sha256:870a136a0709 -->

DeepSeek Harness 플러그인. **일본어 영상에서 일중 이중 언어 자막**을 만들고, 필요한 의존성(Python, ffmpeg, 모델)을 **스스로 설치**합니다.

```
영상/오디오 ──ffmpeg──▶ 16 kHz wav ──에너지 VAD + Whisper──▶ asr.json (발화마다 한 줄)
             ──큐 생성──▶ cues.json (프래그먼트 구간, 직접 편집 가능) ──검증──▶ subtitles.srt
```

## 기능

| 기능 | 상태 |
|---|---|
| 런타임 자동 설치: 정적 ffmpeg, CPython 3.12, venv, PyTorch(CUDA 12.8), transformers | ✅ |
| 다운로드 소스 측정: 국내 미러와 국제 소스를 재고, 1.5배 이상 빠를 때만 국제 소스 선택 | ✅ |
| 설치 경로 지정·이전·컴포넌트 단위 삭제 | ✅ |
| 일본어 ASR(`kotoba-whisper-v2.0`, 에너지 VAD, CUDA→CPU 자동 대체) | ✅ |
| 백그라운드 작업: 진행률·로그 끝부분·**취소**(프로세스 트리 종료) | ✅ |
| 프로젝트: 고정·숨김·참조만 삭제/파일까지 삭제 | ✅ |
| 큐 편집: 텍스트·**분할**·**다음 큐와 병합**·±0.1초·자동 시간 복원 | ✅ |
| 이중 언어 SRT 내보내기(프래그먼트 커버리지 검증) | ✅ |
| 내장 파일 브라우저(빠른 위치, 마지막 폴더 기억) | ✅ |
| 용어집·자동 번역·ASS 내보내기 | ⬜ 미구현 |

## 설치

이 저장소는 DSH 번들입니다(`package.json`의 `dsh.bundle.patch`와 `cordis.patch.yml`).

- GUI: **Plugins → Add plugin**에서 이 디렉터리를 선택;
- 또는 DSH 세션에서 `plugin_manager`의 `install_bundle`에 절대 경로를 전달.

플러그인 id는 `dsh-subtitle`이며 왼쪽 내비게이션에 「字幕工作台」가 나타납니다.

## 패널

`main` + `sidebar.panellist`에 등록되고(QQ 봇과 같은 자리), 설정 섹션과 오른쪽 사이드바 탭도 제공합니다.

- **상태**: 런타임 경로, 준비 여부, 컴포넌트 배지(초록=이 플러그인이 설치, 파랑=외부 경로, 노랑=없음). 배지를 눌러 재설치하거나 기존 경로를 지정할 수 있고, 이 플러그인이 설치한 것은 `×`로 삭제합니다.
- **런타임**(기본 접힘): 설치/복구, 모델 함께 받기, 이전, **다운로드 소스**(측정 속도 표시, 다시 측정 가능).
- **전사**: 미디어 경로와 **찾아보기** 버튼.
- **작업**: 진행률, 단계, 로그 끝부분, 실행 중이면 **취소**.
- **프로젝트**: 고정 ★, 숨김 표시, 두 가지 삭제. 프로젝트를 열면 대화상자에서 SRT 내보내기, `cues.json` 가져오기, 큐 편집과 미리보기가 가능합니다.

## 데이터와 API

패널은 로컬 JSON API `/dsh-subtitle/api/…`를 사용합니다(`status`, `job`, `job/cancel`, `projects`, `project`, `install`, `transcribe`, `pin`, `restore`, `delete`, `import-cues`, `save-cues`, `export`, `fs/list`, `fs/places`, `fs/pick`, `runtime/*`, `debug`). localhost의 일반 HTTP 라우트이며 `/api`의 Peer 인증을 거치지 않습니다. **로컬 전용**입니다.

> 클라이언트 번들은 DSH 시작 시 구성되고 `/plugins/<package>/client.js`는 `immutable`로 제공됩니다(revision은 mtime/size). `client.js`를 고친 뒤에는 플러그인을 다시 로드(`remove_bundle` + `install_bundle`)하거나 DSH를 재시작해야 합니다. 패널 상단의 `ui-…`가 현재 빌드입니다.

## 에이전트 도구

| 도구 | 역할 |
|---|---|
| `subtitle_status` | 런타임 경로, 컴포넌트 상태, 최근 작업 |
| `subtitle_install` | 런타임 설치·복구(`installDir`, `withModel`) |
| `subtitle_transcribe` | 영상/오디오를 `asr.json`으로 전사 |
| `subtitle_job` | 작업 진행률 조회(`waitSeconds`로 대기) |
| `subtitle_export` | `asr.json`과 큐 파일로 SRT 내보내기 |

## 런타임 디렉터리

기본값은 `%LOCALAPPDATA%\DshSubtitle`이며 설치 시 임의 경로를 지정할 수 있습니다.

```
<root>/
  bin/          ffmpeg.exe  ffprobe.exe
  python/       공식 설치 프로그램으로 설치한 CPython 3.12
  venv/         가상 환경(torch / transformers)
  models/       Hugging Face 캐시(HF_HOME)
  projects/     전사마다 한 디렉터리: audio.wav / asr.json / meta.json / cues.json / subtitles.srt
  cache/        다운로드 캐시
  logs/         client.log(패널 진단)
  state.json    다운로드 소스, 백엔드, CUDA 프로브, 경로 재정의, 마지막 프로젝트
  registry.json 고정·숨김 상태
  runtime.json  「이 플러그인이 설치함」 표식
```

큰 의존성은 모두 `<root>` 안에 있어 디렉터리를 지우면 완전히 제거됩니다. DSH 프로필을 쓰지 않고 기존 Python 환경도 건드리지 않습니다.

## 명령줄 도구

- `install-cli.js`: `node scripts/install-cli.js [root] [--with-model]`;
- `build_srt.js` / `qa_cues.js`: `asr.json`과 큐 파일로 SRT 생성·검증;
- `split_fragments.py`: 프래그먼트를 나눠 교정에 넘김;
- `patch_cues.js`: `patch.json` 기반의 결정적 삭제·치환;
- `check-client.mjs`: `client.js` 구문과 최상위 선언 스냅숏 검사.

## 제한

- **Windows 전용**(ffmpeg 패키지와 경로 처리 기준);
- **구간 단위 타임스탬프**: transformers 5.x에서 `return_timestamps="word"`가 `IndexError`를 내므로 단어 단위 시각은 없습니다;
- **자동 번역·용어집 없음**: 중국어는 세션의 모델이 교정해 `cues.json`에 기록합니다;
- 첫 설치에 약 3 GB(CUDA 빌드 + 모델)를 내려받습니다.

## 라이선스

MIT. 런타임 구성 요소는 각자의 라이선스를 따릅니다: ffmpeg(npm 미러 정적 빌드 또는 gyan.dev), CPython(PSF), PyTorch(BSD-3), transformers(Apache-2.0). 기본 모델 [`kotoba-tech/kotoba-whisper-v2.0`](https://huggingface.co/kotoba-tech/kotoba-whisper-v2.0)은 모델 카드를 따릅니다.
