# koharu-auto-translator

[Koharu](https://github.com/mayocream/koharu)를 이용해 여러개의 만화 파일을 대량으로 자동 번역하는 도구입니다. CBZ 파일 단위로 만화 챕터를 처리하고, 번역된 결과를 WebP로 최적화하여 CBZ로 다시 패키징합니다.

> [!NOTE]
> Koharu에 대량 번역 기능이 없어서 개인적으로 쓰려고 만들었습니다. 바이브 코딩으로 만들어서 코드가 더러워요.

## 처리 흐름

```
CBZ 파일 입력
1. 이미지 + ComicInfo.xml 추출
2. Koharu 프로젝트 생성
3. 페이지 이미지 업로드
4. Koharu 번역 파이프라인 전체 실행
5. 렌더링된 결과 내보내기
6. PNG/JPG → WebP 변환 (크기 최적화)
7. ComicInfo.xml 포함하여 CBZ 재패키징 → 출력
```

## 디렉터리 구조

### Input

```
input/
  Manga A/
    Chapter 1.cbz    ← 001.jpg, 002.jpg, ..., ComicInfo.xml 포함
    Chapter 2.cbz
  Manga B/
    ...
```

### Output

```
output/
  マンガ A/          ← manga_titles 매핑된 원본 만화명
    Chapter 1.cbz    ← 번역된 WebP 이미지 + 원본 ComicInfo.xml
    Chapter 2.cbz
  マンガ B/
    ...
```

## 필수 구성요소

- **Node.js** 20+
- **PostgreSQL**
- **Koharu Headless Mode**

## 설치

```bash
npm install
```

## 설정

`.env` 파일을 생성하고 환경변수를 설정합니다.

```bash
cp .env.example .env
```

### 환경변수

| 변수 | 설명 | 예시 |
|------|------|--------|
| `DATABASE_URL` | PostgreSQL URL | (필수) |
| `KOHARU_URL` | Koharu 서버 주소 | `http://localhost:4000` |
| `KOHARU_MODEL_ID` | 번역 LLM 모델 ID | `gemini-3-flash-preview` |
| `KOHARU_PROVIDER_ID` | LLM 프로바이더 ID | `openai-compatible` |
| `KOHARU_SYSTEM_PROMPT` | 번역 LLM 시스템 프롬프트 | `한국어로 번역해줘` |
| `KOHARU_DEFAULT_FONT` | 렌더링 기본 폰트 | `NotoSansCJKkr-Bold` |
| `KOHARU_READING_ORDER` | 읽기 방향 (`ltr`/`rtl`) | `rtl` |
| `WATCH_INPUT_DIR` | input 디렉터리 모니터링 여부 (`true`/`false`) | `false` |
| `OUTPUT_WEBP_QUALITY` | WebP 변환 품질 (1-100) | `80` |
| `KOHARU_TIMEOUT_MS` | Koharu 번역 파이프라인 대기시간 (밀리초) | `1800000` |
| `INPUT_DIR` | input 디렉터리 | `./input` |
| `OUTPUT_DIR` | output 디렉터리 | `./output` |

> [!NOTE]
> LLM 프로바이더의 API키와 엔드포인트는 Koharu에서 설정해야 합니다.

## 실행

```bash
# 배치 모드: 기존 파일 모두 처리 후 종료
npm start

# 또는 CLI 인자로 경로 지정
npm start /path/to/input /path/to/output

# 모니터링 모드: 초기 스캔 후 새 파일 자동 감시
npm start -- --watch
```

### 모니터링 모드 동작

1. 시작 시 기존 CBZ 파일 모두 처리 (초기 스캔)
2. 입력 디렉터리 모니터링 시작
3. 새 `.cbz` 파일이 감지되면:
   - 파일 쓰기 완료 후 처리 (5초 안정화 대기)
   - 순차 처리 (Koharu는 한 번에 하나의 프로젝트만 처리)
   - DB로 중복 방지
4. `Ctrl+C` 로 graceful shutdown

## 만화 이름 매핑

소스 폴더명과 원본 만화명이 다를 때, `manga_titles` 테이블에 매핑을 등록하면 출력 디렉터리와 DB에서 원본 만화명으로 통합 관리됩니다.

### 동작 방식

1. 소스 폴더명이 `manga_titles`에 있으면 매핑된 `title`을 사용
2. 매핑이 없으면 소스 폴더명을 `title`로 자동 등록 (`confirmed = false`)
3. 여러 소스 폴더명이 같은 `title`에 매핑되면 동일한 만화로 간주

### 매핑 추가

Drizzle Studio를 이용해 시각적으로 관리할 수 있습니다.

```bash
npm run db:studio
```

또는 SQL로 직접 추가:

```sql
INSERT INTO manga_titles (source_name, title, confirmed)
VALUES ('Manga A', 'マンガ A', true);

INSERT INTO manga_titles (source_name, title, confirmed)
VALUES ('만화 A', 'マンガ A', true);
```

### `manga_titles` 테이블

| 컬럼 | 타입 | 설명 |
|------|------|------|
| `source_name` | TEXT (UNIQUE) | 소스 폴더명 |
| `title` | TEXT | 원본 만화명 |
| `confirmed` | BOOLEAN | 원본 만화명 확인 여부 (`false` = 자동 생성된 기본값) |

## 작업 상태 추적

`translation_jobs` 테이블이 각 챕터의 번역 상태를 추적합니다. 프로그램 재시작 시 이미 완료된 챕터는 건너뛰고, 중단된 작업은 자동으로 재개됩니다.

### 상태별 동작

| 상태 | 재시작 시 동작 |
|------|----------------|
| `completed` | 건너뛰기 |
| `translating` | Koharu에서 실행 중인 작업 취소 후 재번역 |
| `failed` | 재시도 |
| (없음) | 신규 등록 후 번역 |

### `translation_jobs` 테이블

| 컬럼 | 타입 | 설명 |
|------|------|------|
| `title` | TEXT | 만화 제목 (매핑된 원본명) |
| `chapter_file` | TEXT | CBZ 파일명 |
| `status` | TEXT | `pending`, `translating`, `completed`, `failed` |
| `operation_id` | TEXT | Koharu 파이프라인 작업 ID |
| `error_message` | TEXT | 실패 시 에러 메시지 |

## 프로젝트 구조

```
src/
  index.ts      메인 진입점, CLI, 번역 오케스트레이션
  koharu.ts     Koharu HTTP API 클라이언트
  cbz.ts        CBZ 추출/생성, 이미지 WebP 최적화
  db.ts         데이터베이스 클라이언트 (Drizzle ORM)
  schema.ts     Drizzle 테이블 스키마 정의
```
