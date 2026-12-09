# replay

Claude 가 직전 턴에 고친 파일을 VS Code diff 창으로 열어 보는 Claude Code mod 입니다. 파일 수정을 지켜보기만 하고 막거나 바꾸지 않습니다.

## 준비

- mod(function hooks)를 지원하는 Claude Code 가 필요합니다.
- VS Code 가 필요합니다. `code` 명령이 없으면 macOS 에서는 `open -na "Visual Studio Code"` 로 엽니다.
- 임시 폴더를 만들 때 `mktemp` 를 씁니다. macOS 에서 확인한 방식이며 Windows 는 지원하지 않습니다.

## 설치

저장소를 복제할 필요는 없습니다.

```bash
claude plugin marketplace add toothlessdev/toothlessdev-toolkit
```

```bash
claude plugin install replay@toothlessdev-toolkit
```

## 사용법

파일을 고친 턴이 끝난 뒤 `/replay` 를 입력하면 고친 파일마다 VS Code diff 창이 하나씩 열립니다. 한 파일을 여러 번 고쳤으면 처음과 마지막을 비교합니다.

수정을 한 건씩 보려면 `/replay panel` 을 입력합니다. 입력창 위의 `VS Code 로 보기`, `패널로 보기` 버튼으로도 열 수 있습니다. 패널에서 쓰는 키는 아래와 같습니다.

| 키       | 동작                                      |
| -------- | ----------------------------------------- |
| `n`      | 다음 수정                                 |
| `p`      | 이전 수정                                 |
| `o`      | 지금 보는 수정을 VS Code diff 창으로 열기 |
| `Escape` | 닫기                                      |

## 제한

- `Edit`, `Write`, `MultiEdit` 도구의 수정은 그 파일을 실행 전후로 읽어 기록합니다.
- `Bash` 명령으로 바꾼 파일은 실행 전후의 `git status` 를 비교해 기록합니다. 비교하는 저장소는 세션 작업 폴더가 속한 저장소와, 명령에 적힌 절대경로(최대 20개)가 속한 저장소입니다. 작업 폴더가 저장소가 아니고 여러 저장소를 담은 폴더여도, 명령에 경로가 적혀 있으면 기록합니다. 아래 경우는 기록하지 않거나 다르게 기록합니다.
  - 위 저장소 밖의 파일과 `.gitignore` 로 제외한 파일은 기록하지 않습니다. 경로를 `$W` 같은 변수로만 넘기고 명령에 절대경로가 한 번도 나오지 않으면 그 저장소를 찾지 못합니다.
  - 명령이 도는 동안 다른 세션이 같은 저장소를 고치면 그 수정도 이 명령의 수정으로 기록합니다.
  - 백그라운드로 돌린 명령이 끝난 뒤에 바꾼 파일은 기록하지 않습니다.
  - `Bash` 를 부를 때마다 `git status` 를 두 번 더 돌리고, 바뀐 파일을 모두 읽습니다.
- 패널의 diff 는 400줄까지 그립니다. 전체는 VS Code 로 확인합니다.
- 기록은 메모리에만 있어서 세션을 다시 시작하면 사라집니다.
- VS Code 로 열 때 수정 전후 파일의 사본을 임시 폴더에 만듭니다.

## 확인

```bash
claude plugin test .claude-plugin/plugins/replay
```

## 출처

Anthropic 의 [replay-theater](https://github.com/anthropics/claude-code-playground/tree/main/claude-code/mods/replay-theater) 샘플(Copyright 2026 Anthropic PBC, Apache-2.0)을 바탕으로 고쳤습니다. 파일 전체를 비교하는 diff, 문법 색, VS Code 열기를 새로 넣었습니다. 이 mod 도 Apache-2.0 을 따릅니다.
