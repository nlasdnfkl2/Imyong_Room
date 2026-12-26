# Code.gs 수정사항 및 백엔드 연동 가이드

본 문서는 `Imyong_Room-main_updated.zip`에 반영된 프런트엔드 확장 기능(개굴모드 원문 복원, 목적 태그, 30분 릴레이 양도, 퇴실 체크리스트/컨디션 태그, 노쇼/연장 패턴 히트맵, 경고 이력 타임라인 등)을 **Google Apps Script (`Code.gs`)**에 연동하기 위한 수정 명세입니다.

> 프런트엔드는 `Code.gs`에 아직 새 액션이 배포되지 않았더라도 `localStorage` 폴백으로 즉시 동작하도록 설계되어 있습니다. 아래 시트 및 액션을 `Code.gs`에 추가하면 모든 사용자 간 실시간 동기화가 완료됩니다.

---

## 1. 시트(Sheet) 스키마 추가/확장

### A. 기존 `Reservations` 시트 (선택 확장 컬럼)
| 컬럼명 | 타입 | 설명 | 예시 |
| :--- | :--- | :--- | :--- |
| `purposeTag` | String | 예약 목적 태그 프리셋 | `기출분석`, `모의면접`, `발표연습`, `자습` |
| `relayOpen` | Boolean | 30분 릴레이(바통) 양도 오픈 여부 | `TRUE` / `FALSE` |
| `relayNote` | String | 양도 시 남기는 한 줄 메모 | `종료 20분 전 퇴실 예정` |
| `relayClaimedBy` | String | 릴레이 수락자 `userId` | `20240001` |

### B. 신규 시트 `CheckoutLogs` (퇴실 체크리스트 & 익명 컨디션 태그)
| 컬럼명 | 타입 | 설명 |
| :--- | :--- | :--- |
| `logId` | String | 고유 ID (`chk_` + 타임스탬프) |
| `resId` | String | 예약 ID |
| `roomId` | String | 호실 (`306`, `307`, `308`) |
| `date` | String | 날짜 (`YYYY-MM-DD`) |
| `checklistJson` | String | JSON 문자열 (`{"power":true,"board":true,"trash":true,"door":true}`) |
| `conditionTags` | String | 쉼표 구분 익명 태그 (`조용함,냉난방 적당`) |
| `createdAt` | String | ISO 시각 |

### C. 신규 시트 `WarningLogs` (경고 이력 타임라인)
| 컬럼명 | 타입 | 설명 |
| :--- | :--- | :--- |
| `warnId` | String | 고유 ID (`wrn_` + 타임스탬프) |
| `userId` | String | 대상 사용자 ID |
| `page` | String | 발생 화면 (`mobile`, `room`, `qr`, `admin`) |
| `reason` | String | 사유 (다기기 경고, GPS 불일치, 노쇼 방출 등) |
| `metaJson` | String | 부가 정보 JSON |
| `createdAt` | String | ISO 시각 |

---

## 2. `doPost(e)` 라우터에 추가할 액션

```javascript
switch (action) {
  // ... 기존 액션 ...
  case 'openRelay':
    return jsonResponse(handleOpenRelay_(body, session));
  case 'claimRelay':
    return jsonResponse(handleClaimRelay_(body, session));
  case 'submitCheckout':
    return jsonResponse(handleSubmitCheckout_(body, session));
  case 'listConditionStats':
    return jsonResponse(handleListConditionStats_(body, session));
  case 'listWarningLogs':
    return jsonResponse(handleListWarningLogs_(body, session));
  case 'reportBug':
    return jsonResponse(handleReportBug_(body));
  case 'submitFeedback':
    return jsonResponse(handleSubmitFeedback_(body));
}
```

---

## 3. 액션별 구현 스니펫

### 3-1. `openRelay` / `claimRelay` (30분 릴레이 양도)
```javascript
function handleOpenRelay_(body, session) {
  if (!session || !session.user) return { ok: false, error: '로그인이 필요합니다.', authError: true };
  var resId = String(body.resId || '').trim();
  var note = String(body.note || '').trim().slice(0, 80);
  if (!resId) return { ok: false, error: 'resId가 필요합니다.' };

  var sh = getSheet_('Reservations');
  var values = sh.getDataRange().getValues();
  var headers = values[0];
  var idCol = headers.indexOf('resId');
  var ownerCol = headers.indexOf('userId');
  var openCol = ensureColumn_(sh, headers, 'relayOpen');
  var noteCol = ensureColumn_(sh, headers, 'relayNote');

  for (var i = 1; i < values.length; i++) {
    if (String(values[i][idCol]) !== resId) continue;
    if (String(values[i][ownerCol]) !== String(session.user.userId) && session.user.role !== 'admin') {
      return { ok: false, error: '본인 예약만 양도 오픈할 수 있습니다.' };
    }
    sh.getRange(i + 1, openCol + 1).setValue(true);
    sh.getRange(i + 1, noteCol + 1).setValue(note);
    return { ok: true, resId: resId, relayOpen: true };
  }
  return { ok: false, error: '예약을 찾을 수 없습니다.' };
}

function handleClaimRelay_(body, session) {
  if (!session || !session.user) return { ok: false, error: '로그인이 필요합니다.', authError: true };
  var resId = String(body.resId || '').trim();
  if (!resId) return { ok: false, error: 'resId가 필요합니다.' };

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sh = getSheet_('Reservations');
    var values = sh.getDataRange().getValues();
    var headers = values[0];
    var idCol = headers.indexOf('resId');
    var openCol = ensureColumn_(sh, headers, 'relayOpen');
    var claimedCol = ensureColumn_(sh, headers, 'relayClaimedBy');

    for (var i = 1; i < values.length; i++) {
      if (String(values[i][idCol]) !== resId) continue;
      if (values[i][openCol] !== true) {
        return { ok: false, error: '양도 가능한 상태가 아닙니다.' };
      }
      if (String(values[i][claimedCol] || '').trim()) {
        return { ok: false, error: '이미 다른 사용자가 수락했습니다.' };
      }
      sh.getRange(i + 1, openCol + 1).setValue(false);
      sh.getRange(i + 1, claimedCol + 1).setValue(String(session.user.userId));
      return { ok: true, resId: resId, claimedBy: session.user.userId };
    }
    return { ok: false, error: '예약을 찾을 수 없습니다.' };
  } finally {
    lock.releaseLock();
  }
}
```

### 3-2. `submitCheckout` (퇴실 체크리스트 & 익명 컨디션 태그)
```javascript
function handleSubmitCheckout_(body, session) {
  if (!session || !session.user) return { ok: false, error: '로그인이 필요합니다.', authError: true };
  var sh = getOrCreateSheet_('CheckoutLogs', [
    'logId', 'resId', 'roomId', 'date', 'checklistJson', 'conditionTags', 'createdAt'
  ]);
  var logId = 'chk_' + Date.now();
  var checklist = body.checklist || {};
  var tags = Array.isArray(body.conditionTags) ? body.conditionTags.join(',') : String(body.conditionTags || '');
  sh.appendRow([
    logId,
    String(body.resId || ''),
    String(body.roomId || ''),
    String(body.date || ''),
    JSON.stringify(checklist),
    tags,
    new Date().toISOString()
  ]);
  return { ok: true, logId: logId };
}
```

### 3-3. `listConditionStats` / `listWarningLogs` (관리자 콘솔)
```javascript
function handleListConditionStats_(body, session) {
  if (!session || !session.user || session.user.role !== 'admin') {
    return { ok: false, error: '관리자 권한이 필요합니다.' };
  }
  var sh = getOrCreateSheet_('CheckoutLogs', [
    'logId', 'resId', 'roomId', 'date', 'checklistJson', 'conditionTags', 'createdAt'
  ]);
  var values = sh.getDataRange().getValues();
  var stats = {};
  for (var i = 1; i < values.length; i++) {
    var roomId = String(values[i][2] || '기타');
    var tags = String(values[i][5] || '').split(',').map(function(s) { return s.trim(); }).filter(Boolean);
    if (!stats[roomId]) stats[roomId] = {};
    tags.forEach(function(t) { stats[roomId][t] = (stats[roomId][t] || 0) + 1; });
  }
  return { ok: true, stats: stats };
}

function handleListWarningLogs_(body, session) {
  if (!session || !session.user || session.user.role !== 'admin') {
    return { ok: false, error: '관리자 권한이 필요합니다.' };
  }
  var sh = getOrCreateSheet_('WarningLogs', [
    'warnId', 'userId', 'page', 'reason', 'metaJson', 'createdAt'
  ]);
  var values = sh.getDataRange().getValues();
  var logs = [];
  for (var i = Math.max(1, values.length - 100); i < values.length; i++) {
    logs.push({
      warnId: values[i][0],
      userId: values[i][1],
      page: values[i][2],
      reason: values[i][3],
      meta: values[i][4],
      createdAt: values[i][5]
    });
  }
  return { ok: true, logs: logs.reverse() };
}
```

### 3-4. 유틸 헬퍼
```javascript
function ensureColumn_(sh, headers, colName) {
  var idx = headers.indexOf(colName);
  if (idx !== -1) return idx;
  idx = headers.length;
  sh.getRange(1, idx + 1).setValue(colName);
  headers.push(colName);
  return idx;
}

function getOrCreateSheet_(name, headerRow) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    if (headerRow && headerRow.length) sh.appendRow(headerRow);
  }
  return sh;
}
```
