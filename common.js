(function (global) {
  'use strict';

  const DEFAULT_ALLOCATION_POLICY = Object.freeze({
    slotMinutes: 30,
    maxReservationMinutes: 180,
    maxPersonalAppendMinutes: 120,
    dailyMaxReservations: 2,
    dailyMaxInitialMinutes: 180,
    peakSingleRoomMaxMinutes: 90,
    lastMinutePeakRelaxMinutes: 30,
    dailyMaxAppendSlots: 2,
    dailyMaxAppendMinutes: 120,
    dailyMaxTotalMinutes: 300,
    checkInEarlyMinutes: 30,
    checkInLateMinutes: 30,
    extendBeforeEndMinutes: 30,
    extendAfterEndMinutes: 5,
    requireCheckInForExtension: true,
    strictOrphanGapGuard: false,
    bufferRoomId: '306',
    roomPriority: ['308', '307', '306']
  });

  const CONFIG = {
    GAS_URL: 'https://script.google.com/macros/s/AKfycbwOW3e1P7ytnEFfPmGA4GMC_EaeOsGD_c0nT_wmQa31kMdFEOtHMJZgf3tHpWlXX-Bh/exec',
    BUG_REPORT_EMAIL: 'nn80300@naver.com',
    BUG_REPORT_GAS_URL: '',
    BUG_REPORT_ACTION: 'reportBug',
    FEEDBACK_REPORT_ACTION: 'submitFeedback',
    REPO_API: 'https://api.github.com/repos/nlasdnfkl2/Imyong_Room/commits/main',
    SHA_KEY: 'imyong_gh_commit_sha',
    RELOAD_GUARD_KEY: 'imyong_gh_reload_guard',
    SESSION_KEY: 'imyong_room_session',
    MAINT_BYPASS_KEY: 'imyong_maint_bypass',
    DEVICE_KEY: 'imyong_device_token_v1',
    NOTICE_HIDE_KEY: 'imyong_notice_hide_date',
    THEME_KEY: 'imyong_theme_mode',
    THEME_COOKIE_NAME: 'imyong_theme_mode',
    RULES_VERSION: 'winter_2026_v5_privacy', // rules.html 개정 시 함께 상향
    SAME_DAY_BOOKING_CUTOFF_DATE: '2026-12-23',
    DEFAULT_MAX_ADVANCE_DAYS: 2,
    FIXED_SOLAR_HOLIDAYS_MMDD: new Set(['01-01', '03-01', '05-05', '06-06', '08-15', '10-03', '10-09', '12-25']),
    HOLIDAY_DATES: new Set(['2026-12-25', '2027-01-01', '2027-02-08', '2027-02-09', '2027-02-10']),
    GRAD_SCHOOL_308_BLOCK: {
      roomId: '308', startDate: '2027-01-11', endDate: '2027-01-22',
      daysOfWeek: '1,2,3,4,5,6', startTime: '09:00', endTime: '17:30',
      reason: '대학원 수업', ruleType: 'time_range'
    },
    SEASONAL_DEFAULT_RULE: {
      roomId: '307', startDate: '2026-12-22', endDate: '2027-02-28',
      daysOfWeek: '1,2,3,4,5,6', startTime: '09:00', endTime: '12:00',
      reason: '계절학기 운영 시간', ruleType: 'seasonal'
    }
  };

  // Code.gs의 listRooms/getOptimalTimeSlots 응답 policy로 실시간 동기화
  const runtimeAllocationPolicy = Object.assign({}, DEFAULT_ALLOCATION_POLICY, {
    roomPriority: DEFAULT_ALLOCATION_POLICY.roomPriority.slice()
  });
  global.IMYONG_POLICY = runtimeAllocationPolicy;

  const TIME_SLOTS = [];
  for (let m = 0; m < 24 * 60; m += 30) {
    TIME_SLOTS.push(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
  }
  const END_SLOTS = [...TIME_SLOTS.slice(1), '24:00'];

  let loadingCounter = 0;
  let deferredInstallPrompt = null;
  let installedListenerBound = false;
  let themeLayoutObserver = null;
  let themeLayoutSyncQueued = false;
  let escListenerBound = false;
  let isApplyingKaeruDom = false;
  let isSendingBugReport = false;
  let bugListenersBound = false;
  let lastSystemAlertContext = { title: '', message: '' };
  const recentBugLogs = [];
  const MAX_BUG_LOGS = 20;

  /* ───── 안전한 브라우저 저장소 접근 ───── */
  function safeStorageGet(store, key, fallback = '') {
    try {
      const val = store.getItem(key);
      return val === null ? fallback : val;
    } catch (_) {
      return fallback;
    }
  }
  function safeStorageSet(store, key, value) {
    try {
      store.setItem(key, value);
      return true;
    } catch (_) {
      return false;
    }
  }
  function safeStorageRemove(store, key) {
    try {
      store.removeItem(key);
      return true;
    } catch (_) {
      return false;
    }
  }

  function getRulesVersion() {
    return String(global.RULES_VERSION || CONFIG.RULES_VERSION || 'winter_2026_v5_privacy').trim();
  }

  /* ───── 클립보드 복사 유틸 ───── */
  async function copyTextWithFallback(text) {
    const str = String(text || '');
    if (!str) return false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(str);
        return true;
      } catch (_) {}
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return !!ok;
    } catch (_) {
      return false;
    }
  }

  /* ───── 개굴모드 (브라우저 저장 X, 메모리 상태만 유지) ───── */
  let kaeruModeEnabled = false;
  let kaeruTextNodeOriginals = new WeakMap();
  let kaeruAttrOriginals = new WeakMap();
  const kaeruTrackedElements = new Set();

  const KAERU_NOTE_MIN_LEN = 6;
  const KAERU_NOTE_EVERY = 5;
  const KAERU_NOTES = ['♪', '♫'];

  function buildKaeruChunk(charCount, injectNotes, noteState) {
    const unit = '개굴';
    const out = [];
    for (let i = 0; i < charCount; i++) {
      out.push(unit[i % unit.length]);
      if (
        injectNotes &&
        i < charCount - 1 &&
        (i + 1) % KAERU_NOTE_EVERY === 0
      ) {
        out.push(KAERU_NOTES[noteState.idx % KAERU_NOTES.length]);
        noteState.idx += 1;
      }
    }
    return out.join('');
  }

  function repeatKaeruByLength(rawText) {
    const str = String(rawText || '');
    if (!str.trim()) return str;

    const parts = str.split(/(\s+)/);
    const totalNonSpaceLen = parts.reduce((sum, part) => {
      if (!part || /^\s+$/.test(part)) return sum;
      return sum + Array.from(part).length;
    }, 0);

    const injectNotes = totalNonSpaceLen >= KAERU_NOTE_MIN_LEN;
    const noteState = { idx: 0 };

    return parts
      .map((part) => {
        if (!part) return '';
        if (/^\s+$/.test(part)) return part;
        const len = Array.from(part).length;
        return buildKaeruChunk(len, injectNotes, noteState);
      })
      .join('');
  }

  function isKaeruSkipNode(node) {
    if (!node) return true;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el) return true;
    if (el.closest('#neoKaeruToggleBtn, script, style, noscript, svg, textarea, input, select, code, pre')) {
      return true;
    }
    return false;
  }

  function applyKaeruToDom() {
    if (!document.body || isApplyingKaeruDom) return;
    isApplyingKaeruDom = true;
    try {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        if (isKaeruSkipNode(node)) continue;
        if (!kaeruTextNodeOriginals.has(node)) {
          kaeruTextNodeOriginals.set(node, node.nodeValue);
        }
        const orig = kaeruTextNodeOriginals.get(node);
        if (orig && orig.trim()) {
          const nextVal = repeatKaeruByLength(orig);
          if (node.nodeValue !== nextVal) node.nodeValue = nextVal;
        }
      }

      const allEls = document.body.querySelectorAll('*');
      for (let i = 0; i < allEls.length; i++) {
        const el = allEls[i];
        if (el.id === 'neoKaeruToggleBtn' || el.closest('#neoKaeruToggleBtn, script, style, noscript, svg, code, pre')) continue;
        const attrs = ['title', 'aria-label', 'placeholder'];
        let saved = kaeruAttrOriginals.get(el);
        for (let j = 0; j < attrs.length; j++) {
          const attr = attrs[j];
          if (!el.hasAttribute(attr)) continue;
          const cur = el.getAttribute(attr);
          if (!saved) saved = {};
          if (!(attr in saved)) saved[attr] = cur;
          if (saved[attr] && saved[attr].trim()) {
            const nextAttr = repeatKaeruByLength(saved[attr]);
            if (cur !== nextAttr) el.setAttribute(attr, nextAttr);
          }
        }
        if (saved) {
          kaeruAttrOriginals.set(el, saved);
          kaeruTrackedElements.add(el);
        }
      }
    } finally {
      isApplyingKaeruDom = false;
    }
  }

  function restoreKaeruFromDom() {
    if (!document.body) return;
    isApplyingKaeruDom = true;
    try {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        if (kaeruTextNodeOriginals.has(node)) {
          const orig = kaeruTextNodeOriginals.get(node);
          if (node.nodeValue !== orig) node.nodeValue = orig;
        }
      }
      kaeruTrackedElements.forEach((el) => {
        const saved = kaeruAttrOriginals.get(el);
        if (!saved) return;
        Object.keys(saved).forEach((attr) => {
          if (el.getAttribute(attr) !== saved[attr]) el.setAttribute(attr, saved[attr]);
        });
      });
      kaeruTextNodeOriginals = new WeakMap();
      kaeruAttrOriginals = new WeakMap();
      kaeruTrackedElements.clear();
    } finally {
      isApplyingKaeruDom = false;
    }
  }

  function syncKaeruToggleButton() {
    const btn = document.getElementById('neoKaeruToggleBtn');
    if (!btn) return;
    btn.setAttribute('aria-pressed', kaeruModeEnabled ? 'true' : 'false');
    btn.setAttribute('title', kaeruModeEnabled ? '개굴모드 해제 (원래대로 복귀)' : '개굴모드 켜기');
    btn.innerHTML = `<span aria-hidden="true">🐸</span><span>${kaeruModeEnabled ? '개굴개굴개' : '개굴개굴'}</span>`;
  }

  function toggleKaeruMode() {
    kaeruModeEnabled = !kaeruModeEnabled;
    document.documentElement.classList.toggle('neo-kaeru-mode', kaeruModeEnabled);
    if (kaeruModeEnabled) {
      applyKaeruToDom();
    } else {
      restoreKaeruFromDom();
    }
    syncKaeruToggleButton();
    syncThemeToggleLayout();
    return kaeruModeEnabled;
  }

  function ensureKaeruToggleButton() {
    if (!document.body) return;
    ensureThemeStyles();
    let btn = document.getElementById('neoKaeruToggleBtn');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'neoKaeruToggleBtn';
      btn.className = 'neo-kaeru-toggle-btn';
      btn.addEventListener('click', () => toggleKaeruMode());
      document.body.appendChild(btn);
    }
    syncKaeruToggleButton();
    syncThemeToggleLayout();
  }

  /* ───── 오류 로그 & 민감 정보 마스킹 ───── */
  function safeSerializeArg(arg) {
    if (arg instanceof Error) return arg.message || String(arg);
    if (typeof arg === 'object' && arg !== null) {
      try {
        return JSON.stringify(arg);
      } catch (_) {
        return Object.prototype.toString.call(arg);
      }
    }
    return String(arg);
  }

  function sanitizeLogText(val) {
    return String(val || '')
      .replace(
        /("(?:token|password|passwd|secret|authorization|session|deviceToken|deviceHash|studentId|userId|userName|birthDate|answer)"\s*:\s*)("[^"]*"|[^,}\s]+)/gi,
        '$1"[REDACTED]"'
      )
      .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
      .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[EMAIL_REDACTED]')
      .replace(
        /\b((?:token|password|passwd|secret|authorization|session|deviceToken|deviceHash|studentId|userId|userName|birthDate|answer)\s*[=:]\s*)["']?[^&"'\s,}]+["']?/gi,
        '$1[REDACTED]'
      )
      .slice(0, 400);
  }

  function sanitizeBugUrl(rawUrl) {
    const str = String(rawUrl || '');
    if (!str) return '';
    try {
      const base = global.location ? global.location.href : undefined;
      const u = new URL(str, base);
      const sensitivePattern = /(token|auth|session|sid|key|secret|pass|student|userid|username|birth|answer|email|mail|bypass)/i;
      Array.from(u.searchParams.keys()).forEach((k) => {
        if (sensitivePattern.test(k) || /^(id|uid|user|name|code)$/i.test(k)) {
          u.searchParams.set(k, '[REDACTED]');
        }
      });
      if (u.hash && sensitivePattern.test(u.hash)) {
        u.hash = '#[REDACTED]';
      }
      return u.toString().replace(/%5BREDACTED%5D/g, '[REDACTED]');
    } catch (_) {
      return sanitizeLogText(str);
    }
  }

  function pushBugLog(kind, message, meta = '') {
    recentBugLogs.push({
      at: new Date().toISOString(),
      kind: String(kind || 'log'),
      message: sanitizeLogText(message),
      meta: sanitizeLogText(meta)
    });
    if (recentBugLogs.length > MAX_BUG_LOGS) recentBugLogs.shift();
  }

  function bindBugTelemetry() {
    if (bugListenersBound) return;
    bugListenersBound = true;
    const origError = global.console && global.console.error;
    if (typeof origError === 'function') {
      global.console.error = function (...args) {
        try {
          pushBugLog('console.error', args.map(safeSerializeArg).join(' '));
        } catch (_) {}
        return origError.apply(this, args);
      };
    }
    global.addEventListener('error', (ev) => {
      pushBugLog('window.error', ev && ev.message, ev && ev.filename ? `${sanitizeBugUrl(ev.filename)}:${ev.lineno}:${ev.colno}` : '');
    });
    global.addEventListener('unhandledrejection', (ev) => {
      const reason = ev && ev.reason;
      pushBugLog('promise.rejection', reason && reason.message ? reason.message : safeSerializeArg(reason));
    });
  }

  /* ───── 테마 전환 (다중 저장소 기억 + UI 간섭 최소화) ───── */
  function normalizeTheme(val) {
    return val === 'dark' || val === 'light' ? val : '';
  }

  function readCookieTheme() {
    try {
      const prefix = `${CONFIG.THEME_COOKIE_NAME}=`;
      const parts = String(document.cookie || '').split(';');
      for (const raw of parts) {
        const item = raw.trim();
        if (item.startsWith(prefix)) {
          return normalizeTheme(decodeURIComponent(item.slice(prefix.length)));
        }
      }
    } catch (_) {}
    return '';
  }

  function writeCookieTheme(mode) {
    try {
      const maxAge = 60 * 60 * 24 * 365;
      document.cookie = `${CONFIG.THEME_COOKIE_NAME}=${encodeURIComponent(mode)}; path=/; max-age=${maxAge}; SameSite=Lax`;
    } catch (_) {}
  }

  function readWindowNameTheme() {
    try {
      const match = String(global.name || '').match(/imyong_theme=(light|dark)/);
      return match ? match[1] : '';
    } catch (_) {
      return '';
    }
  }

  function writeWindowNameTheme(mode) {
    try {
      const current = String(global.name || '');
      if (/imyong_theme=(light|dark)/.test(current)) {
        global.name = current.replace(/imyong_theme=(light|dark)/, `imyong_theme=${mode}`);
      } else {
        global.name = current ? `${current};imyong_theme=${mode}` : `imyong_theme=${mode}`;
      }
    } catch (_) {}
  }

  function readPersistedTheme() {
    const ls = normalizeTheme(safeStorageGet(localStorage, CONFIG.THEME_KEY));
    if (ls) return ls;
    const ck = readCookieTheme();
    if (ck) return ck;
    const wn = readWindowNameTheme();
    if (wn) return wn;
    try {
      if (global.matchMedia && global.matchMedia('(prefers-color-scheme: dark)').matches) {
        return 'dark';
      }
    } catch (_) {}
    return 'light';
  }

  function writePersistedTheme(mode) {
    safeStorageSet(localStorage, CONFIG.THEME_KEY, mode);
    writeCookieTheme(mode);
    writeWindowNameTheme(mode);
  }

  function getThemeMode() {
    return readPersistedTheme();
  }

  function ensureThemeStyles() {
    let style = document.getElementById('neoThemeToggleStyle');
    if (style) {
      if (document.head && document.head.lastElementChild !== style) {
        document.head.appendChild(style);
      }
      return;
    }
    style = document.createElement('style');
    style.id = 'neoThemeToggleStyle';
    style.textContent = `
      html.neo-dark {
        color-scheme: dark;
        --bg: #0C0C0C;
        --paper: #141414;
        --paper-soft: #1C1C1C;
        --black: #F5F5F0;
        --black-soft: #090909;
        --neo-yellow: #FFDE00;
        --neo-yellow-soft: #262208;
        --neo-red-soft: #2A1010;
        --neo-red-line: #EF4444;
        --neo-red-text: #FECACA;
        --muted-text: #D4D4CE;
        --shadow-sm: 2px 2px 0 #FFDE00;
        --shadow-md: 4px 4px 0 #FFDE00;
        --shadow-lg: 6px 6px 0 #FFDE00;
      }
      html.neo-dark body,
      html.neo-dark body.theme-admin,
      html.neo-dark body.theme-login {
        background-color: var(--bg);
        color: var(--black);
        background-image: radial-gradient(rgba(255, 222, 0, 0.14) 1px, transparent 1px);
      }
      html.neo-dark .neo-topbar,
      html.neo-dark .neo-panel,
      html.neo-dark .login-card,
      html.neo-dark .modal-card,
      html.neo-dark .guard-card,
      html.neo-dark .maintenance-card,
      html.neo-dark .saved-notice-card,
      html.neo-dark .kpi-card.is-paper {
        background-color: #141414;
        color: #F5F5F0;
        border-color: #F5F5F0;
      }
      html.neo-dark .kpi-card.is-yellow,
      html.neo-dark .brand-header {
        background-color: #FFDE00;
        color: #0C0C0C;
        border-color: #0C0C0C;
      }
      html.neo-dark .admin-table,
      html.neo-dark .admin-table td {
        background-color: #141414;
        color: #F5F5F0;
        border-color: #F5F5F0;
      }
      html.neo-dark .admin-table tr:nth-child(even) td {
        background-color: #1C1C1C;
      }
      html.neo-dark .admin-table th {
        background-color: #FFDE00;
        color: #0C0C0C;
        border-color: #0C0C0C;
      }
      html.neo-dark input,
      html.neo-dark select,
      html.neo-dark textarea {
        background-color: #0C0C0C;
        color: #F5F5F0;
        border-color: #F5F5F0;
      }
      html.neo-dark .btn.white {
        background-color: #141414;
        color: #F5F5F0;
        border-color: #F5F5F0;
      }
      html.neo-dark .btn.black {
        background-color: #FFDE00;
        color: #0C0C0C;
        border-color: #0C0C0C;
      }
      button.neo-theme-toggle-btn,
      button.neo-bug-report-btn,
      button.neo-kaeru-toggle-btn,
      button.neo-ext-fab,
      #neoThemeToggleBtn,
      #neoBugReportBtn,
      #neoKaeruToggleBtn,
      #neoExtToolsBtn {
        --theme-offset-bottom: 0px;
        position: fixed !important;
        top: auto !important;
        left: auto !important;
        right: max(14px, env(safe-area-inset-right)) !important;
        width: fit-content !important;
        min-width: 0 !important;
        max-width: calc(100vw - 28px) !important;
        flex: 0 0 auto !important;
        align-self: flex-end !important;
        z-index: 99990;
        display: inline-flex !important;
        align-items: center;
        justify-content: center;
        gap: 5px;
        height: 34px;
        padding: 0 10px;
        border: 2px solid #0C0C0C;
        border-radius: 0;
        box-shadow: 2px 2px 0 #0C0C0C;
        font-family: inherit;
        font-size: 0.7rem;
        font-weight: 900;
        letter-spacing: 0.05em;
        line-height: 1;
        white-space: nowrap !important;
        opacity: 0.76;
        cursor: pointer;
        transition: opacity 0.14s ease, transform 0.09s ease, box-shadow 0.09s ease, background-color 0.1s ease, color 0.1s ease;
      }
      .neo-theme-toggle-btn {
        bottom: calc(max(14px, env(safe-area-inset-bottom)) + var(--theme-offset-bottom));
        background: #F5F5F0;
        color: #0C0C0C;
      }
      .neo-bug-report-btn {
        bottom: calc(max(14px, env(safe-area-inset-bottom)) + var(--theme-offset-bottom) + 42px);
        background: var(--neo-red-soft, #fee2e2);
        color: var(--neo-red-text, #7f1d1d);
        border-color: var(--neo-red-line, #dc2626);
      }
      .neo-kaeru-toggle-btn {
        bottom: calc(max(14px, env(safe-area-inset-bottom)) + var(--theme-offset-bottom) + 84px);
        background: #FFDE00;
        color: #0C0C0C;
      }
      .neo-ext-fab {
        bottom: calc(max(14px, env(safe-area-inset-bottom)) + var(--theme-offset-bottom) + 126px);
        background: #0C0C0C;
        color: #FFDE00;
      }
      .neo-theme-toggle-btn:hover,
      .neo-theme-toggle-btn:focus-visible {
        opacity: 1;
        background: #FFDE00;
        color: #0C0C0C;
        transform: translate(-1px, -1px);
        box-shadow: 3px 3px 0 #0C0C0C;
        outline: 2px solid #0C0C0C;
        outline-offset: 2px;
      }
      .neo-bug-report-btn:hover,
      .neo-bug-report-btn:focus-visible {
        opacity: 1;
        background: #ff5c5c;
        color: #0C0C0C;
        border-color: #0C0C0C;
        transform: translate(-1px, -1px);
        box-shadow: 3px 3px 0 #0C0C0C;
        outline: 2px solid #0C0C0C;
        outline-offset: 2px;
      }
      .neo-kaeru-toggle-btn:hover,
      .neo-kaeru-toggle-btn:focus-visible,
      html.neo-kaeru-mode .neo-kaeru-toggle-btn {
        opacity: 1;
        background: #0C0C0C;
        color: #FFDE00;
        border-color: #FFDE00;
        transform: translate(-1px, -1px);
        box-shadow: 3px 3px 0 #0C0C0C;
        outline: 2px solid #0C0C0C;
        outline-offset: 2px;
      }
      .neo-ext-fab:hover,
      .neo-ext-fab:focus-visible {
        opacity: 1;
        background: #FFDE00;
        color: #0C0C0C;
        transform: translate(-1px, -1px);
        box-shadow: 3px 3px 0 #0C0C0C;
        outline: 2px solid #0C0C0C;
        outline-offset: 2px;
      }
      .neo-theme-toggle-btn:active,
      .neo-bug-report-btn:active,
      .neo-kaeru-toggle-btn:active,
      .neo-ext-fab:active {
        opacity: 1;
        transform: translate(1px, 1px);
        box-shadow: none;
      }
      html.neo-dark .neo-theme-toggle-btn {
        background: #0C0C0C;
        color: #FFDE00;
        border-color: #FFDE00;
        box-shadow: 2px 2px 0 #F5F5F0;
      }
      html.neo-dark .neo-theme-toggle-btn:hover,
      html.neo-dark .neo-theme-toggle-btn:focus-visible {
        background: #F5F5F0;
        color: #0C0C0C;
        border-color: #FFDE00;
      }
      html.neo-dark .neo-bug-report-btn {
        background: #2A1010;
        color: #FECACA;
        border-color: #EF4444;
        box-shadow: 2px 2px 0 #F5F5F0;
      }
      html.neo-dark .neo-bug-report-btn:hover,
      html.neo-dark .neo-bug-report-btn:focus-visible {
        background: #EF4444;
        color: #0C0C0C;
        border-color: #F5F5F0;
      }
      html.neo-dark .neo-ext-fab {
        background: #141414;
        color: #FFDE00;
        border-color: #FFDE00;
        box-shadow: 2px 2px 0 #F5F5F0;
      }
      html.neo-dark .neo-ext-fab:hover,
      html.neo-dark .neo-ext-fab:focus-visible {
        background: #FFDE00;
        color: #0C0C0C;
        border-color: #F5F5F0;
      }
      .neo-theme-toggle-btn.is-obscured,
      .neo-bug-report-btn.is-obscured,
      .neo-kaeru-toggle-btn.is-obscured,
      .neo-ext-fab.is-obscured {
        opacity: 0 !important;
        pointer-events: none !important;
      }
      .neo-theme-swatch {
        width: 8px;
        height: 8px;
        border: 1.5px solid currentColor;
        background: #FFDE00;
        display: inline-block;
        flex-shrink: 0;
      }
      .neo-expand-icon {
        width: 15px;
        height: 15px;
        display: block;
        flex-shrink: 0;
      }
      .neo-bug-pre {
        margin: 0;
        padding: 10px;
        max-height: 210px;
        overflow: auto;
        border: 2px solid var(--black, #0C0C0C);
        border-radius: 0;
        background: var(--paper-soft, #F5F5F0);
        color: var(--black, #0C0C0C);
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 0.72rem;
        line-height: 1.45;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .neo-timer-box {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 10px 12px;
        border: 2px solid var(--black, #0C0C0C);
        border-radius: 0;
        background: var(--paper-soft, #F5F5F0);
        color: var(--black, #0C0C0C);
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 1.35rem;
        font-weight: 900;
      }
      .neo-tag-chip {
        display: inline-flex;
        align-items: center;
        padding: 4px 9px;
        margin: 0 6px 6px 0;
        border: 2px solid var(--black, #0C0C0C);
        border-radius: 0;
        background: var(--paper, #FFFFFF);
        color: var(--black, #0C0C0C);
        font-size: 0.75rem;
        font-weight: 900;
        cursor: pointer;
        user-select: none;
      }
      .neo-tag-chip.is-active {
        background: var(--neo-yellow, #FFDE00);
        color: #0C0C0C;
      }
      html.neo-dark .neo-tag-chip.is-active {
        border-color: #FFDE00;
      }
      .neo-pass-card {
        border: 3px solid var(--black, #0C0C0C);
        border-radius: 0;
        background: var(--paper, #FFFFFF);
      }
      .neo-pass-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        padding: 7px 10px;
        background: var(--neo-yellow, #FFDE00);
        color: #0C0C0C;
        border-bottom: 2px solid var(--black, #0C0C0C);
        font-size: 0.78rem;
        font-weight: 900;
        letter-spacing: 0.04em;
      }
      .neo-pass-card .neo-bug-pre {
        border: 0;
      }
      .neo-lap-list {
        margin: 6px 0 0;
        padding: 6px 10px;
        max-height: 120px;
        overflow: auto;
        border: 2px solid var(--black, #0C0C0C);
        border-radius: 0;
        background: var(--paper-soft, #F5F5F0);
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 0.75rem;
        font-weight: 800;
        list-style: none;
      }
      .neo-lap-list li + li {
        margin-top: 4px;
        padding-top: 4px;
        border-top: 1px dashed var(--black, #0C0C0C);
      }
      .neo-focus-overlay {
        position: fixed;
        inset: env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px) env(safe-area-inset-bottom, 0px) env(safe-area-inset-left, 0px);
        z-index: 26500;
        display: none;
        flex-direction: column;
        justify-content: space-between;
        padding: 20px;
        background: var(--bg, #F5F5F0);
        color: var(--black, #0C0C0C);
        border: 4px solid var(--black, #0C0C0C);
        box-sizing: border-box;
      }
      .neo-focus-overlay.is-open {
        display: flex;
      }
      .neo-focus-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        border-bottom: 3px solid var(--black, #0C0C0C);
        padding-bottom: 10px;
        font-weight: 900;
        font-size: 1rem;
      }
      .neo-focus-center {
        flex: 1;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 24px;
        min-height: 0;
      }
      .neo-focus-digits {
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: clamp(3.6rem, 16vw, 10.5rem);
        font-weight: 900;
        line-height: 1;
        letter-spacing: 0.04em;
        text-align: center;
      }
      .neo-focus-actions {
        display: flex;
        flex-wrap: wrap;
        justify-content: center;
        gap: 10px;
      }
      .neo-focus-laps {
        width: min(560px, 100%);
        max-height: 18vh;
        margin: 0;
      }
      /* ───── 공용 토스트 & 자투리 30분 / 피크 / 추천 배지 ───── */
      .neo-toast-stack {
        position: fixed;
        top: max(14px, env(safe-area-inset-top));
        left: 50%;
        transform: translateX(-50%);
        z-index: 28000;
        display: flex;
        flex-direction: column;
        gap: 8px;
        width: min(480px, calc(100vw - 28px));
        pointer-events: none;
      }
      .neo-toast {
        pointer-events: auto;
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 11px 13px;
        border: 3px solid #0C0C0C;
        border-radius: 0;
        box-shadow: 4px 4px 0 #0C0C0C;
        background: #FFFFFF;
        color: #0C0C0C;
        font-size: 0.82rem;
        font-weight: 800;
        line-height: 1.45;
      }
      .neo-toast.is-info {
        background: #FFDE00;
        color: #0C0C0C;
      }
      .neo-toast.is-ok {
        background: #FFFFFF;
        color: #0C0C0C;
      }
      .neo-toast.is-warn {
        background: #FEE2E2;
        color: #7F1D1D;
        border-color: #DC2626;
      }
      .neo-toast.is-error {
        background: #DC2626;
        color: #FFFFFF;
        border-color: #0C0C0C;
      }
      html.neo-dark .neo-toast.is-ok {
        background: #141414;
        color: #F5F5F0;
        border-color: #F5F5F0;
        box-shadow: 4px 4px 0 #FFDE00;
      }
      html.neo-dark .neo-toast.is-warn {
        background: #2A1010;
        color: #FECACA;
        border-color: #EF4444;
        box-shadow: 4px 4px 0 #EF4444;
      }
      .neo-toast-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: 0.78rem;
        font-weight: 900;
        letter-spacing: 0.02em;
      }
      .neo-toast-close,
      .neo-toast-action {
        padding: 3px 8px;
        border: 2px solid #0C0C0C;
        border-radius: 0;
        background: #FFFFFF;
        color: #0C0C0C;
        font-family: inherit;
        font-size: 0.72rem;
        font-weight: 900;
        cursor: pointer;
      }
      .neo-toast-action {
        background: #FFDE00;
        color: #0C0C0C;
        align-self: flex-start;
      }
      .neo-orphan-banner {
        display: flex;
        flex-direction: column;
        gap: 4px;
        padding: 9px 11px;
        border: 2px solid var(--neo-red-line, #DC2626);
        border-radius: 0;
        background: var(--neo-red-soft, #FEE2E2);
        color: var(--neo-red-text, #7F1D1D);
        font-size: 0.8rem;
        font-weight: 800;
        line-height: 1.45;
      }
      .neo-orphan-banner-title {
        font-size: 0.76rem;
        font-weight: 900;
        letter-spacing: 0.02em;
      }
      .neo-peak-badge {
        display: inline-block;
        padding: 2px 6px;
        border: 2px solid var(--neo-red-line, #DC2626);
        border-radius: 0;
        background: var(--neo-red-soft, #FEE2E2);
        color: var(--neo-red-text, #7F1D1D);
        font-size: 0.7rem;
        font-weight: 900;
        line-height: 1.2;
      }
      .neo-rec-badge {
        display: inline-block;
        padding: 2px 6px;
        border: 2px solid #0C0C0C;
        border-radius: 0;
        background: #FFDE00;
        color: #0C0C0C;
        font-size: 0.7rem;
        font-weight: 900;
        line-height: 1.2;
      }
      @media (max-width: 600px) {
        button.neo-theme-toggle-btn,
        button.neo-bug-report-btn,
        button.neo-kaeru-toggle-btn,
        button.neo-ext-fab,
        #neoThemeToggleBtn,
        #neoBugReportBtn,
        #neoKaeruToggleBtn,
        #neoExtToolsBtn {
          height: 30px;
          padding: 0 8px;
          font-size: 0.66rem;
        }
        .neo-bug-report-btn {
          bottom: calc(max(14px, env(safe-area-inset-bottom)) + var(--theme-offset-bottom) + 38px);
        }
        .neo-kaeru-toggle-btn {
          bottom: calc(max(14px, env(safe-area-inset-bottom)) + var(--theme-offset-bottom) + 76px);
        }
        .neo-ext-fab {
          bottom: calc(max(14px, env(safe-area-inset-bottom)) + var(--theme-offset-bottom) + 114px);
        }
      }
      @media print {
        .neo-theme-toggle-btn,
        .neo-bug-report-btn,
        .neo-kaeru-toggle-btn,
        .neo-ext-fab,
        .neo-focus-overlay,
        .neo-toast-stack { display: none !important; }
      }
    `;
    document.head.appendChild(style);
  }

  function buildExpandIconSvg(collapse = false) {
    if (collapse) {
      return (
        '<svg class="neo-expand-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
        '<path d="M9 3V9H3M15 3V9H21M9 21V15H3M15 21V15H21" stroke="currentColor" stroke-width="3.4" stroke-linecap="square" stroke-linejoin="miter"/>' +
        '</svg>'
      );
    }
    return (
      '<svg class="neo-expand-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
      '<path d="M9 3H3V9M15 3H21V9M9 21H3V15M15 21H21V15" stroke="currentColor" stroke-width="3.4" stroke-linecap="square" stroke-linejoin="miter"/>' +
      '</svg>'
    );
  }

  function syncThemeToggleButton(mode) {
    const btn = document.getElementById('neoThemeToggleBtn');
    if (!btn) return;
    const isDark = mode === 'dark';
    btn.setAttribute('aria-pressed', isDark ? 'true' : 'false');
    btn.setAttribute('title', isDark ? '라이트 모드로 전환' : '다크 모드(검정·노랑·흰색)로 전환');
    btn.innerHTML = `<span class="neo-theme-swatch" aria-hidden="true"></span><span>${isDark ? 'LIGHT' : 'DARK'}</span>`;
  }

  function syncThemeToggleLayout() {
    const btn = document.getElementById('neoThemeToggleBtn');
    const bugBtn = document.getElementById('neoBugReportBtn');
    const kaeruBtn = document.getElementById('neoKaeruToggleBtn');
    const extBtn = document.getElementById('neoExtToolsBtn');
    if (!btn && !bugBtn && !kaeruBtn && !extBtn) return;

    const maint = document.getElementById('maintenanceOverlay');
    const loading = document.getElementById('loadingOverlay');
    const openModalEl = document.querySelector('.modal-backdrop.is-open');
    const focusOverlayEl = document.querySelector('.neo-focus-overlay.is-open');
    const maintActive = !!(maint && !maint.classList.contains('is-hidden'));
    const loadingActive = !!(loading && loading.classList.contains('is-active'));
    const obscured = maintActive || loadingActive || !!openModalEl || !!focusOverlayEl;

    const adminBtn = document.querySelector('.admin-corner-btn');
    let offset = 0;
    if (adminBtn && !adminBtn.classList.contains('hidden')) {
      const rect = adminBtn.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        offset = Math.round(rect.height + 8);
      }
    }

    [btn, bugBtn, kaeruBtn, extBtn].forEach((el) => {
      if (!el) return;
      el.classList.toggle('is-obscured', obscured);
      el.style.setProperty('--theme-offset-bottom', `${offset}px`);
      el.style.left = 'auto';
      el.style.width = 'fit-content';
      el.style.minWidth = '0';
    });
  }

  function scheduleThemeLayoutSync() {
    if (themeLayoutSyncQueued) return;
    themeLayoutSyncQueued = true;
    const run = () => {
      themeLayoutSyncQueued = false;
      syncThemeToggleLayout();
      if (kaeruModeEnabled && !isApplyingKaeruDom) applyKaeruToDom();
    };
    if (typeof global.requestAnimationFrame === 'function') {
      global.requestAnimationFrame(run);
    } else {
      setTimeout(run, 16);
    }
  }

  function bindGlobalEscClose() {
    if (escListenerBound) return;
    escListenerBound = true;
    document.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Escape') return;
      const openModals = Array.from(document.querySelectorAll('.modal-backdrop.is-open'))
        .sort((a, b) => (parseInt(getComputedStyle(b).zIndex, 10) || 0) - (parseInt(getComputedStyle(a).zIndex, 10) || 0));
      const focusOv = document.getElementById('neoFocusClockOverlay');
      const focusOpen = !!(focusOv && focusOv.classList.contains('is-open'));
      const focusZ = focusOpen ? (parseInt(getComputedStyle(focusOv).zIndex, 10) || 26500) : -1;
      const topModalZ = openModals.length ? (parseInt(getComputedStyle(openModals[0]).zIndex, 10) || 0) : -1;

      if (focusOpen && focusZ >= topModalZ) {
        closeFocusClock();
      } else if (openModals.length) {
        openModals[0].classList.remove('is-open');
        syncThemeToggleLayout();
      }
    });
  }

  /* ───── 공용 토스트 & 자투리 30분 경고 배너 ───── */
  function ensureToastStack() {
    ensureThemeStyles();
    let stack = document.getElementById('neoToastStack');
    if (!stack && document.body) {
      stack = document.createElement('div');
      stack.id = 'neoToastStack';
      stack.className = 'neo-toast-stack';
      stack.setAttribute('aria-live', 'polite');
      document.body.appendChild(stack);
    }
    return stack;
  }

  function showToast(message, opts = {}) {
    const stack = ensureToastStack();
    if (!stack) return null;
    const {
      title = '',
      type = 'info',
      durationMs = 4500,
      actionLabel = '',
      onAction = null
    } = typeof opts === 'string' ? { type: opts } : (opts || {});

    const toast = document.createElement('div');
    toast.className = `neo-toast is-${['info', 'ok', 'warn', 'error'].includes(type) ? type : 'info'}`;
    toast.setAttribute('role', type === 'warn' || type === 'error' ? 'alert' : 'status');

    const head = document.createElement('div');
    head.className = 'neo-toast-head';
    const titleSpan = document.createElement('span');
    titleSpan.textContent = title || (type === 'warn' ? '주의 안내' : type === 'error' ? '오류' : type === 'ok' ? '완료' : '안내');
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'neo-toast-close';
    closeBtn.textContent = '닫기';
    const removeToast = () => { if (toast.parentNode) toast.parentNode.removeChild(toast); };
    closeBtn.addEventListener('click', removeToast);
    head.appendChild(titleSpan);
    head.appendChild(closeBtn);
    toast.appendChild(head);

    const body = document.createElement('div');
    body.textContent = String(message || '');
    toast.appendChild(body);

    if (actionLabel && typeof onAction === 'function') {
      const actBtn = document.createElement('button');
      actBtn.type = 'button';
      actBtn.className = 'neo-toast-action';
      actBtn.textContent = actionLabel;
      actBtn.addEventListener('click', () => {
        try { onAction(); } finally { removeToast(); }
      });
      toast.appendChild(actBtn);
    }

    stack.appendChild(toast);
    if (durationMs > 0) setTimeout(removeToast, durationMs);
    return toast;
  }

  function buildOrphanGapBannerHtml(warning) {
    if (!warning || (!warning.message && !(warning.ranges && warning.ranges.length))) return '';
    const msg = warning.message || `자투리 30분(${(warning.ranges || []).join(', ')})이 발생합니다.`;
    const rec = warning.recommendedRoomId ? `추천 대체 호실: ${escapeHtml(normalizeRoomId(warning.recommendedRoomId))}호` : '';
    return `
      <div class="neo-orphan-banner" role="alert">
        <div class="neo-orphan-banner-title">자투리 시간 주의</div>
        <div>${escapeHtml(msg)}</div>
        ${rec ? `<div><strong>${rec}</strong></div>` : ''}
      </div>`;
  }

  function showOrphanGapWarning(warning, opts = {}) {
    if (!warning || !warning.message) return null;
    const container = opts.container || (opts.containerId ? document.getElementById(opts.containerId) : null);
    if (container) {
      container.innerHTML = buildOrphanGapBannerHtml(warning);
    }
    return showToast(warning.message, {
      title: '자투리 30분 안내',
      type: 'warn',
      durationMs: Number(opts.durationMs || 7000),
      actionLabel: opts.actionLabel || (warning.recommendedRoomId && typeof opts.onSelectRoom === 'function'
        ? `${normalizeRoomId(warning.recommendedRoomId)}호 선택`
        : ''),
      onAction: warning.recommendedRoomId && typeof opts.onSelectRoom === 'function'
        ? () => opts.onSelectRoom(normalizeRoomId(warning.recommendedRoomId))
        : null
    });
  }

  /* ───── 오류 신고 / 건의 사항 (익명 접수) ───── */
  function normalizeFeedbackKind(kind) {
    return kind === 'suggestion' ? 'suggestion' : 'bug';
  }

  function getFeedbackKindLabel(kind) {
    return normalizeFeedbackKind(kind) === 'suggestion' ? '건의사항' : '오류신고';
  }

  function buildBugContextSnapshot(userNote = '', kind = 'bug') {
    const normalizedKind = normalizeFeedbackKind(kind);
    const activeModals = Array.from(document.querySelectorAll('.modal-backdrop.is-open')).map(el => el.id || '(unnamed)');
    const nav = global.navigator || {};
    const conn = nav.connection || nav.mozConnection || nav.webkitConnection || null;
    let timezone = '';
    try {
      timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    } catch (_) {}
    return {
      kind: normalizedKind,
      anonymous: true,
      reportedAt: new Date().toISOString(),
      recipient: CONFIG.BUG_REPORT_EMAIL,
      pageUrl: sanitizeBugUrl(global.location ? global.location.href : ''),
      title: document.title || '',
      commitSha: safeStorageGet(localStorage, CONFIG.SHA_KEY, ''),
      rulesVersion: getRulesVersion(),
      themeMode: getThemeMode(),
      kaeruMode: kaeruModeEnabled,
      isMobileEnv: isMobileEnv(),
      online: typeof nav.onLine === 'boolean' ? nav.onLine : true,
      connectionType: conn ? (conn.effectiveType || conn.type || '') : '',
      viewport: `${global.innerWidth}x${global.innerHeight}`,
      screen: `${screen.width}x${screen.height}x${screen.colorDepth}`,
      dpr: global.devicePixelRatio || 1,
      language: nav.language || '',
      timezone,
      userAgent: nav.userAgent || '',
      activeModals,
      loadingCounter,
      userNote: String(userNote || '').trim().slice(0, 2000),
      recentLogs: normalizedKind === 'bug' ? recentBugLogs.slice(-MAX_BUG_LOGS) : []
    };
  }

  function formatBugReportText(snap, opts = {}) {
    const includeLogs = opts.includeLogs !== false;
    const normalizedKind = normalizeFeedbackKind(snap && snap.kind);
    const kindLabel = getFeedbackKindLabel(normalizedKind);
    const logs = Array.isArray(snap.recentLogs) ? snap.recentLogs : [];
    const logsText = logs.length
      ? logs.map(l => `- [${l.at}] (${l.kind}) ${l.message}${l.meta ? ` @ ${l.meta}` : ''}`).join('\n')
      : '(기록된 오류 로그 없음)';
    const lines = [
      `유형: ${kindLabel} (${normalizedKind}) / 익명 접수`,
      `수신: ${snap.recipient}`,
      `접수 시각: ${snap.reportedAt}`,
      `페이지: ${snap.pageUrl}`,
      `제목: ${snap.title}`,
      `커밋 SHA: ${snap.commitSha || '-'} / 규정: ${snap.rulesVersion}`,
      `테마: ${snap.themeMode} / 개굴: ${snap.kaeruMode ? 'on' : 'off'} / 환경: ${snap.isMobileEnv ? 'mobile' : 'desktop'} / 온라인: ${snap.online} (${snap.connectionType || '-'})`,
      `화면: ${snap.viewport} (screen ${snap.screen}, dpr ${snap.dpr})`,
      `언어/시간대: ${snap.language || '-'} / ${snap.timezone || '-'}`,
      `활성 모달: ${snap.activeModals.length ? snap.activeModals.join(', ') : '없음'} / 로딩카운터: ${snap.loadingCounter}`,
      `UA: ${snap.userAgent}`,
      '',
      '[사용자 내용]',
      snap.userNote || '(미입력)'
    ];
    if (includeLogs && normalizedKind === 'bug') {
      lines.push('', '[최근 오류/콘솔 로그]', logsText);
    }
    return lines.join('\n');
  }

  function openMailtoBugReport(snap) {
    const kindLabel = getFeedbackKindLabel(snap && snap.kind);
    const subject = encodeURIComponent(`[Imyong_Room ${kindLabel}(익명)] ${snap.title || '페이지'} (${snap.reportedAt.slice(0, 16)})`);
    const summaryOnly = formatBugReportText(snap, { includeLogs: false });
    const fullWithLogs = formatBugReportText(snap, { includeLogs: true });
    const bodyText = fullWithLogs.length <= 5800 ? fullWithLogs : summaryOnly;
    const body = encodeURIComponent(bodyText.slice(0, 6000));
    global.location.href = `mailto:${CONFIG.BUG_REPORT_EMAIL}?subject=${subject}&body=${body}`;
  }

  async function sendBugReportToGas(snap) {
    const endpoint = CONFIG.BUG_REPORT_GAS_URL || CONFIG.GAS_URL;
    if (!endpoint) return { ok: false, reason: 'NO_ENDPOINT' };
    const normalizedKind = normalizeFeedbackKind(snap && snap.kind);
    const action = normalizedKind === 'suggestion'
      ? (CONFIG.FEEDBACK_REPORT_ACTION || 'submitFeedback')
      : (CONFIG.BUG_REPORT_ACTION || 'reportBug');
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          action,
          kind: normalizedKind,
          anonymous: true,
          consentAgreed: true,
          to: CONFIG.BUG_REPORT_EMAIL,
          userNote: snap.userNote || '',
          snapshot: snap,
          formattedText: formatBugReportText(snap)
        })
      });
      const text = await res.text();
      try {
        const json = JSON.parse(text);
        return json && json.ok ? { ok: true } : { ok: false, reason: (json && json.error) || 'GAS_ERR' };
      } catch (_) {
        return { ok: false, reason: 'NON_JSON' };
      }
    } catch (_) {
      return { ok: false, reason: 'NETWORK' };
    }
  }

  function syncBugModalKindUi(kind) {
    const normalizedKind = normalizeFeedbackKind(kind);
    const kindSelect = document.getElementById('neoBugKindSelect');
    const titleEl = document.getElementById('neoBugModalTitle');
    const labelEl = document.getElementById('neoBugNoteLabel');
    const noteEl = document.getElementById('neoBugNoteInput');
    const sendBtn = document.getElementById('neoBugSendBtn');
    if (kindSelect && kindSelect.value !== normalizedKind) kindSelect.value = normalizedKind;
    if (titleEl) {
      titleEl.textContent = normalizedKind === 'suggestion'
        ? '건의 사항 (익명 접수)'
        : '오류 신고 (익명 접수)';
    }
    if (labelEl) {
      labelEl.textContent = normalizedKind === 'suggestion'
        ? '개선 아이디어나 건의 사항을 적어주세요.'
        : '어떤 동작 중 오류가 발생했나요?';
    }
    if (noteEl) {
      noteEl.placeholder = normalizedKind === 'suggestion'
        ? '예: 예약 화면에서 학번 자동입력 지원, 모바일 필터 추가 등'
        : '예: 예약 확정 후 목록에 반영되지 않음, QR 버튼 무반응 등';
    }
    if (sendBtn) {
      sendBtn.textContent = normalizedKind === 'suggestion' ? '익명 건의 전송' : '익명 자동 전송';
    }
  }

  function syncBugConsentUi() {
    const chk = document.getElementById('neoBugConsentChk');
    const sendBtn = document.getElementById('neoBugSendBtn');
    const mailBtn = document.getElementById('neoBugMailtoBtn');
    const agreed = !!(chk && chk.checked);
    if (sendBtn) sendBtn.disabled = !agreed || isSendingBugReport;
    if (mailBtn) mailBtn.disabled = !agreed || isSendingBugReport;
  }

  function ensureBugReportModal() {
    if (document.getElementById('neoBugReportModal')) return;
    const md = document.createElement('div');
    md.id = 'neoBugReportModal';
    md.className = 'modal-backdrop';
    md.style.zIndex = '26000';
    md.innerHTML = `
      <div class="modal-card" style="max-width:560px;">
        <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:var(--border-md);padding-bottom:8px;">
          <strong id="neoBugModalTitle">오류 신고 (익명 접수)</strong>
          <button type="button" class="btn red sm" onclick="App.closeModal('neoBugReportModal')">닫기</button>
        </div>
        <div class="field">
          <label for="neoBugKindSelect">접수 유형</label>
          <select id="neoBugKindSelect">
            <option value="bug">오류 신고 (로그 포함)</option>
            <option value="suggestion">건의 사항 (환경 정보만 포함)</option>
          </select>
        </div>
        <div class="field">
          <label id="neoBugNoteLabel" for="neoBugNoteInput">어떤 동작 중 오류가 발생했나요?</label>
          <textarea id="neoBugNoteInput" rows="3" maxlength="2000" placeholder="예: 예약 확정 후 목록에 반영되지 않음, QR 버튼 무반응 등"></textarea>
        </div>
        <div class="field">
          <label for="neoBugSnapshotPre">수집·전송 항목 미리보기 (이름·학번·세션·기기토큰 미수집, URL 민감정보 마스킹)</label>
          <pre id="neoBugSnapshotPre" class="neo-bug-pre"></pre>
        </div>
        <label style="display:flex;align-items:flex-start;gap:8px;font-size:0.8rem;font-weight:800;line-height:1.4;cursor:pointer;">
          <input type="checkbox" id="neoBugConsentChk" style="margin-top:2px;width:16px;height:16px;flex-shrink:0;" />
          <span>위 항목(마스킹된 페이지 정보, 환경 정보, 작성 내용, 오류 신고 시 최근 로그)을 <strong>익명</strong>으로 서버(Code.gs)를 통해 관리자 메일(nn80300@naver.com)로 전송하는 데 동의합니다. (※ "메일 앱 열기(백업)" 사용 시 본인 발신 메일 주소가 표시될 수 있습니다.)</span>
        </label>
        <div id="neoBugStatusBox" class="feedback-box"></div>
        <div class="row-actions" style="justify-content:flex-end;">
          <button type="button" class="btn white sm" id="neoBugCopyBtn">내용 복사</button>
          <button type="button" class="btn black sm" id="neoBugMailtoBtn" disabled>메일 앱 열기(백업)</button>
          <button type="button" class="btn red sm" id="neoBugSendBtn" disabled>익명 자동 전송</button>
        </div>
      </div>`;
    document.body.appendChild(md);

    const getCurrentSnap = () => {
      const kind = document.getElementById('neoBugKindSelect').value;
      const note = document.getElementById('neoBugNoteInput').value;
      return buildBugContextSnapshot(note, kind);
    };

    const refreshPreview = () => {
      const pre = document.getElementById('neoBugSnapshotPre');
      if (pre) pre.textContent = formatBugReportText(getCurrentSnap());
    };

    const checkConsentOrWarn = () => {
      const chk = document.getElementById('neoBugConsentChk');
      const box = document.getElementById('neoBugStatusBox');
      if (chk && chk.checked) return true;
      if (box) {
        box.className = 'feedback-box is-show is-error';
        box.textContent = '수집 항목 전송에 동의해야 보낼 수 있습니다.';
      }
      return false;
    };

    document.getElementById('neoBugKindSelect').addEventListener('change', (e) => {
      syncBugModalKindUi(e.target.value);
      refreshPreview();
    });

    document.getElementById('neoBugNoteInput').addEventListener('input', refreshPreview);
    document.getElementById('neoBugConsentChk').addEventListener('change', syncBugConsentUi);

    document.getElementById('neoBugCopyBtn').addEventListener('click', async () => {
      const text = formatBugReportText(getCurrentSnap());
      const box = document.getElementById('neoBugStatusBox');
      const copied = await copyTextWithFallback(text);
      if (copied) {
        box.className = 'feedback-box is-show is-ok';
        box.textContent = '내용을 클립보드에 복사했습니다.';
      } else {
        box.className = 'feedback-box is-show is-error';
        box.textContent = '클립보드 복사에 실패했습니다. 위 텍스트를 직접 선택해 복사해 주세요.';
      }
    });

    document.getElementById('neoBugMailtoBtn').addEventListener('click', () => {
      if (!checkConsentOrWarn()) return;
      openMailtoBugReport(getCurrentSnap());
    });

    document.getElementById('neoBugSendBtn').addEventListener('click', async () => {
      if (isSendingBugReport || !checkConsentOrWarn()) return;
      const snap = getCurrentSnap();
      const box = document.getElementById('neoBugStatusBox');
      isSendingBugReport = true;
      syncBugConsentUi();
      box.className = 'feedback-box is-show is-ok';
      box.textContent = 'Code.gs를 통해 익명으로 자동 전송 중입니다...';

      const res = await sendBugReportToGas(snap);
      isSendingBugReport = false;
      syncBugConsentUi();
      if (res.ok) {
        box.className = 'feedback-box is-show is-ok';
        box.textContent = `${getFeedbackKindLabel(snap.kind)}이(가) 익명으로 자동 접수되었습니다.`;
        return;
      }
      box.className = 'feedback-box is-show is-error';
      box.textContent = '자동 전송에 실패했습니다. 아래 "메일 앱 열기(백업)" 또는 "내용 복사"를 이용해 주세요.';
    });
  }

  function openBugReportModal(prefillNote = '', defaultKind = 'bug') {
    ensureThemeStyles();
    ensureBugReportModal();
    const kind = normalizeFeedbackKind(defaultKind);
    const kindEl = document.getElementById('neoBugKindSelect');
    const noteEl = document.getElementById('neoBugNoteInput');
    const preEl = document.getElementById('neoBugSnapshotPre');
    const boxEl = document.getElementById('neoBugStatusBox');
    const chkEl = document.getElementById('neoBugConsentChk');
    if (kindEl) kindEl.value = kind;
    if (noteEl) noteEl.value = typeof prefillNote === 'string' ? prefillNote.slice(0, 2000) : '';
    if (chkEl) chkEl.checked = false;
    if (boxEl) {
      boxEl.className = 'feedback-box';
      boxEl.textContent = '';
    }
    syncBugModalKindUi(kind);
    syncBugConsentUi();
    if (preEl) preEl.textContent = formatBugReportText(buildBugContextSnapshot(noteEl ? noteEl.value : '', kind));
    openModal('neoBugReportModal');
  }

  function openFeedbackModal(prefillNote = '') {
    return openBugReportModal(prefillNote, 'suggestion');
  }

  function openBugReportFromAlert() {
    const note = sanitizeLogText([lastSystemAlertContext.title, lastSystemAlertContext.message]
      .filter(Boolean)
      .join(' - '));
    closeModal('systemAlertModal');
    openBugReportModal(note, 'bug');
  }

  function ensureBugReportButton() {
    if (!document.body) return;
    ensureThemeStyles();
    let btn = document.getElementById('neoBugReportBtn');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'neoBugReportBtn';
      btn.className = 'neo-bug-report-btn';
      btn.textContent = 'BUG/건의';
      btn.title = '익명 오류 신고·건의 사항 접수';
      btn.addEventListener('click', () => openBugReportModal('', 'bug'));
      document.body.appendChild(btn);
    }
    syncThemeToggleLayout();
  }

  function applyThemeMode(mode, persist = true) {
    const normalized = normalizeTheme(mode) || 'light';
    ensureThemeStyles();
    document.documentElement.classList.toggle('neo-dark', normalized === 'dark');
    if (persist) writePersistedTheme(normalized);
    syncThemeToggleButton(normalized);
    syncThemeToggleLayout();
    return normalized;
  }

  function setThemeMode(mode) {
    return applyThemeMode(mode, true);
  }

  function toggleThemeMode() {
    const next = getThemeMode() === 'dark' ? 'light' : 'dark';
    return applyThemeMode(next, true);
  }

  function ensureThemeToggleButton() {
    if (!document.body) return;
    ensureThemeStyles();
    bindGlobalEscClose();
    let btn = document.getElementById('neoThemeToggleBtn');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'neoThemeToggleBtn';
      btn.className = 'neo-theme-toggle-btn';
      btn.addEventListener('click', () => toggleThemeMode());
      document.body.appendChild(btn);
    }
    ensureBugReportButton();
    ensureKaeruToggleButton();
    ensureQuickToolsDock();
    syncThemeToggleButton(getThemeMode());
    syncKaeruToggleButton();
    syncThemeToggleLayout();

    if (!themeLayoutObserver && typeof MutationObserver !== 'undefined') {
      themeLayoutObserver = new MutationObserver(() => {
        scheduleThemeLayoutSync();
      });
      themeLayoutObserver.observe(document.body, {
        attributes: true,
        childList: true,
        subtree: true,
        attributeFilter: ['class']
      });
    }
  }

  /* ───── GitHub 캐시 자동 갱신 ───── */
  async function getRemoteVersion() {
    try {
      const res = await fetch(CONFIG.REPO_API, { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        if (data && data.sha) return String(data.sha).slice(0, 12);
      }
    } catch (_) {}
    try {
      const head = await fetch('index.html?_=' + Date.now(), { method: 'HEAD', cache: 'no-store' });
      const ver = head.headers.get('etag') || head.headers.get('last-modified');
      if (ver) return ver.trim();
    } catch (_) {}
    return '';
  }

  async function clearBrowserCaches() {
    const preservedTheme = getThemeMode();
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map(k => caches.delete(k)));
    }
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map(r => r.update().catch(() => {})));
    }
    writePersistedTheme(preservedTheme);
  }

  async function checkAndRefresh() {
    const remoteVer = await getRemoteVersion();
    if (!remoteVer) return;
    const prevVer = safeStorageGet(localStorage, CONFIG.SHA_KEY, '');
    if (!prevVer) {
      safeStorageSet(localStorage, CONFIG.SHA_KEY, remoteVer);
      return;
    }
    const guardKey = `${prevVer}->${remoteVer}`;
    if (prevVer !== remoteVer && safeStorageGet(sessionStorage, CONFIG.RELOAD_GUARD_KEY, '') !== guardKey) {
      safeStorageSet(localStorage, CONFIG.SHA_KEY, remoteVer);
      safeStorageSet(sessionStorage, CONFIG.RELOAD_GUARD_KEY, guardKey);
      await clearBrowserCaches();
      const url = new URL(window.location.href);
      url.searchParams.set('v', remoteVer);
      window.location.replace(url.toString());
    }
  }

  function initAutoUpdate() {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', checkAndRefresh, { once: true });
    } else {
      checkAndRefresh();
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') checkAndRefresh();
    });
  }

  /* ───── 기본 유틸 & 시간대/정책 포맷터 ───── */
  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function normalizeRoomId(raw) {
    return String(raw || '').replace(/호$/, '').replace(/^ROOM_/i, '').trim();
  }
  function parseDaysOfWeek(raw) {
    if (Array.isArray(raw)) {
      return raw.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 6);
    }
    if (raw === null || raw === undefined) return [];
    const str = String(raw).trim();
    if (!str) return [];
    return str
      .split(',')
      .map(x => x.trim())
      .filter(x => x !== '')
      .map(Number)
      .filter(n => Number.isInteger(n) && n >= 0 && n <= 6);
  }
  function toMin(hhmm) {
    const [h, m] = String(hhmm || '').split(':').map(Number);
    return (h || 0) * 60 + (m || 0);
  }
  function normalizeEndMin(startTime, endTime) {
    const sMin = toMin(startTime);
    let eMin = toMin(endTime);
    // Google Sheets가 '24:00'을 '00:00'으로 변환하는 경우 보정
    if (eMin === 0 && sMin > 0) eMin = 24 * 60;
    return eMin;
  }
  function minsToHhmm(mins) {
    const c = Math.max(0, Math.min(24 * 60, Number(mins) || 0));
    return `${String(Math.floor(c / 60)).padStart(2, '0')}:${String(c % 60).padStart(2, '0')}`;
  }
  function formatTimeRange(startTime, endTime) {
    const s = String(startTime || '').trim();
    const eMin = normalizeEndMin(s, endTime);
    const e = Number.isFinite(eMin) && eMin > 0 ? minsToHhmm(eMin) : String(endTime || '').trim();
    return `${s} ~ ${e}`;
  }
  function formatDurationKo(minutes) {
    const m = Math.max(0, Math.round(Number(minutes) || 0));
    if (m === 0) return '0분';
    const h = Math.floor(m / 60);
    const rem = m % 60;
    if (h > 0 && rem > 0) return `${h}시간 ${rem}분`;
    if (h > 0) return `${h}시간`;
    return `${rem}분`;
  }
  function formatQuotaLine(quota) {
    if (!quota) return '';
    const initCountRemain = Math.max(0, Number(quota.initialMaxCount || 0) - Number(quota.initialCount || 0));
    return [
      `정규 잔여 ${initCountRemain}회(${formatDurationKo(quota.initialRemainingMinutes)})`,
      `당일추가 잔여 ${Math.max(0, Number(quota.appendMaxCount || 0) - Number(quota.appendCount || 0))}회(${formatDurationKo(quota.appendRemainingMinutes)})`,
      `단독개방 잔여 ${formatDurationKo(quota.peakRemainingMinutes)}`,
      `합산 잔여 ${formatDurationKo(quota.totalRemainingMinutes)}`
    ].join(' · ');
  }
  function setAllocationPolicy(policy) {
    if (policy && typeof policy === 'object') {
      Object.assign(runtimeAllocationPolicy, policy);
      if (Array.isArray(policy.roomPriority)) {
        runtimeAllocationPolicy.roomPriority = policy.roomPriority.map(normalizeRoomId).filter(Boolean);
      }
      global.IMYONG_POLICY = runtimeAllocationPolicy;
    }
    return getAllocationPolicy();
  }
  function getAllocationPolicy() {
    return Object.assign({}, runtimeAllocationPolicy, {
      roomPriority: Array.isArray(runtimeAllocationPolicy.roomPriority)
        ? runtimeAllocationPolicy.roomPriority.slice()
        : DEFAULT_ALLOCATION_POLICY.roomPriority.slice()
    });
  }
  function getPolicySummaryText(policy) {
    const p = policy || runtimeAllocationPolicy;
    return `정규 1일 ${p.dailyMaxReservations}회 · 총 ${formatDurationKo(p.dailyMaxInitialMinutes)} / 단독 개방 최대 ${formatDurationKo(p.peakSingleRoomMaxMinutes)} / 당일 추가 ${p.dailyMaxAppendSlots}회 · ${formatDurationKo(p.dailyMaxAppendMinutes)} (합산 ${formatDurationKo(p.dailyMaxTotalMinutes)})`;
  }
  function todayIso() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function addDaysIso(iso, days) {
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(y, m - 1, d + days);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  }
  function getDayOfWeek(iso) {
    const [y, m, d] = String(iso || '').split('-').map(Number);
    return new Date(y, (m || 1) - 1, d || 1).getDay();
  }
  function nowMinutes() { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); }
  function currentBlockHhmm() {
    const d = new Date();
    return `${String(d.getHours()).padStart(2, '0')}:${d.getMinutes() < 30 ? '00' : '30'}`;
  }
  function getCurrentAndNextTimeSlots() {
    const now = nowMinutes();
    let startSlot = TIME_SLOTS[0];
    if (now >= 24 * 60) startSlot = TIME_SLOTS[TIME_SLOTS.length - 1];
    else {
      for (let i = TIME_SLOTS.length - 1; i >= 0; i--) {
        if (now >= toMin(TIME_SLOTS[i])) { startSlot = TIME_SLOTS[i]; break; }
      }
    }
    return { startSlot, endSlot: minsToHhmm(Math.min(toMin(startSlot) + 60, 24 * 60)) };
  }
  function isReservationEnded(r) {
    if (!r || !r.date) return false;
    const today = todayIso();
    if (r.date < today) return true;
    if (r.date > today) return false;
    return normalizeEndMin(r.startTime, r.endTime) <= nowMinutes();
  }
  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  /* ───── UI 공용 오버레이 & 모달 ───── */
  function ensureSharedUI() {
    ensureThemeToggleButton();
    if (!document.getElementById('loadingOverlay')) {
      const ov = document.createElement('div');
      ov.id = 'loadingOverlay';
      ov.className = 'loading-overlay';
      ov.setAttribute('aria-live', 'polite');
      ov.setAttribute('aria-busy', 'true');
      ov.innerHTML = `<div class="loading-card"><div class="pie-spinner"></div><div class="loading-text" id="loadingText">서버와 통신 중입니다...</div></div>`;
      document.body.appendChild(ov);
    }
    if (!document.getElementById('systemAlertModal')) {
      const md = document.createElement('div');
      md.id = 'systemAlertModal';
      md.className = 'modal-backdrop';
      md.style.zIndex = '27000';
      md.innerHTML = `
        <div class="modal-card">
          <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:var(--border-md);padding-bottom:8px;">
            <strong id="systemAlertTitle">안내</strong>
            <div class="row-actions">
              <button type="button" class="btn red sm" id="systemAlertBugBtn" onclick="App.openBugReportFromAlert()">오류 신고</button>
              <button type="button" class="btn white sm" onclick="App.closeModal('systemAlertModal')">닫기</button>
            </div>
          </div>
          <div id="systemAlertMessage" style="background:var(--paper-soft);border:2px solid var(--black);border-radius:0;padding:12px;font-size:0.88rem;font-weight:800;line-height:1.55;white-space:pre-line;"></div>
          <div id="systemAlertContact" style="background:var(--neo-red-soft);border:2px solid var(--neo-red-line);border-radius:0;padding:9px 11px;font-size:0.78rem;font-weight:800;color:var(--neo-red-text);">
            오류 또는 이용 제한 관련 문의: <strong>관리자 문태양</strong>
          </div>
          <button type="button" class="btn yellow full" onclick="App.closeModal('systemAlertModal')">확인</button>
        </div>`;
      document.body.appendChild(md);
    }
    syncThemeToggleLayout();
  }

  function openModal(id) {
    const el = document.getElementById(id);
    if (el) el.classList.add('is-open');
    syncThemeToggleLayout();
  }
  function closeModal(id) {
    const el = document.getElementById(id);
    if (el) el.classList.remove('is-open');
    syncThemeToggleLayout();
  }

  function showLoading(msg = '서버와 통신 중입니다...') {
    ensureSharedUI();
    loadingCounter += 1;
    const t = document.getElementById('loadingText');
    if (t && msg) t.textContent = msg;
    document.getElementById('loadingOverlay').classList.add('is-active');
    syncThemeToggleLayout();
  }
  function hideLoading() {
    loadingCounter = Math.max(0, loadingCounter - 1);
    const el = document.getElementById('loadingOverlay');
    if (loadingCounter === 0 && el) el.classList.remove('is-active');
    syncThemeToggleLayout();
  }
  function showSystemAlert(message, title = '오류 및 제한 안내', showContact = true, showBugBtn) {
    ensureSharedUI();
    const safeTitle = String(title || '오류 및 제한 안내');
    const safeMessage = String(message || '요청을 처리하지 못했습니다.');
    const shouldShowBug = typeof showBugBtn === 'boolean' ? showBugBtn : !!showContact;
    lastSystemAlertContext = { title: safeTitle, message: safeMessage };
    if (shouldShowBug) pushBugLog('system.alert', safeMessage, safeTitle);
    document.getElementById('systemAlertTitle').textContent = safeTitle;
    document.getElementById('systemAlertMessage').textContent = safeMessage;
    document.getElementById('systemAlertContact').style.display = showContact ? 'block' : 'none';
    const bugBtn = document.getElementById('systemAlertBugBtn');
    if (bugBtn) bugBtn.style.display = shouldShowBug ? 'inline-flex' : 'none';
    openModal('systemAlertModal');
  }

  /* ───── 세션 / 권한 / 기기 지문(비활성) / 규칙 동의 ───── */
  function getSession() {
    try {
      const raw = safeStorageGet(localStorage, CONFIG.SESSION_KEY, 'null');
      return JSON.parse(raw || 'null');
    } catch (_) {
      return null;
    }
  }
  function saveSession(data) { safeStorageSet(localStorage, CONFIG.SESSION_KEY, JSON.stringify(data)); }
  function clearSession() { safeStorageRemove(localStorage, CONFIG.SESSION_KEY); }
  function isAdminUser(user) { return !!(user && String(user.role || '').toLowerCase() === 'admin'); }
  function getRulesConsentKey(userId) {
    return `imyong_rules_agreed_${getRulesVersion()}_${String(userId || '').trim().toLowerCase()}`;
  }
  function hasAgreedRulesCache(userId) {
    if (!userId) return false;
    return safeStorageGet(localStorage, getRulesConsentKey(userId), '') === '1';
  }
  function setAgreedRulesCache(userId) {
    if (!userId) return;
    safeStorageSet(localStorage, getRulesConsentKey(userId), '1');
  }

  function getOrCreateDeviceToken() {
    safeStorageRemove(localStorage, CONFIG.DEVICE_KEY);
    return '';
  }

  async function collectDeviceFingerprint() {
    safeStorageRemove(localStorage, CONFIG.DEVICE_KEY);
    return { deviceHash: '', deviceInfo: {} };
  }

  /* ───── API 통신 ───── */
  async function callApi(payload, opts = {}) {
    const {
      loadingMessage = '',
      includeToken = true,
      handleAuthError = true,
      cacheBust = false
    } = typeof opts === 'string' ? { loadingMessage: opts } : opts;
    if (loadingMessage) showLoading(loadingMessage);
    try {
      const s = getSession();
      const base = includeToken && s && s.token && !payload.token
        ? Object.assign({ token: s.token }, payload)
        : Object.assign({}, payload);
      const body = cacheBust && !base._ts ? Object.assign({ _ts: Date.now() }, base) : base;
      const res = await fetch(CONFIG.GAS_URL, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(body)
      });
      const text = await res.text();
      let json;
      try { json = JSON.parse(text); } catch (_) {
        pushBugLog('api.parse', '서버 응답 형식 오류', payload.action || '');
        return { ok: false, error: '서버 응답 형식 오류' };
      }
      if (json && json.ok !== false) {
        if (json.policy && typeof json.policy === 'object') {
          setAllocationPolicy(json.policy);
        } else if (json.allocation && json.allocation.policy && typeof json.allocation.policy === 'object') {
          setAllocationPolicy(json.allocation.policy);
        }
      }
      if (json && json.ok === false) {
        pushBugLog('api.error', json.error || '요청 실패', payload.action || '');
      }
      if (handleAuthError && json && json.authError) {
        clearSession();
        window.location.replace('index.html?expired=1');
      }
      return json;
    } catch (_) {
      pushBugLog('api.network', '네트워크 오류', payload.action || '');
      return { ok: false, error: '네트워크 오류가 발생했습니다.' };
    } finally {
      if (loadingMessage) hideLoading();
    }
  }

  async function fetchOptimalTimeSlots(date, durationMinutes = 90, preferredStart = '') {
    const payload = {
      action: 'getOptimalTimeSlots',
      date: String(date || todayIso()).trim(),
      durationMinutes: Number(durationMinutes || 90)
    };
    if (preferredStart) payload.preferredStart = String(preferredStart).trim();
    return callApi(payload, { includeToken: false, handleAuthError: false, cacheBust: true });
  }

  async function fetchMyDailyQuota(date) {
    const payload = {
      action: 'getMyDailyQuota',
      date: String(date || todayIso()).trim()
    };
    return callApi(payload, { includeToken: true, handleAuthError: true, cacheBust: true });
  }

  function classifyApiError(rawError, kind = 'reservation') {
    const msg = String(rawError || '요청을 처리하지 못했습니다.').trim();
    if (/자투리\s*30분/.test(msg)) {
      return { tag: '시간대 배치 경고', level: 'is-warn', detail: msg };
    }
    if (/동일 시간대에 이미|중복|이미 예약|이미 해당 시간대|겹치|충돌|conflict|overlap/i.test(msg)) {
      return { tag: '중복 예약', level: 'is-error', detail: msg };
    }
    if (/계절학기|대학원|차단|사용 불가|휴일|긴급|block/i.test(msg)) {
      return { tag: '이용 제한', level: 'is-error', detail: msg };
    }
    if (/비밀번호|학번|일치|틀렸|invalid|credential/i.test(msg)) {
      return { tag: '인증 불일치', level: 'is-error', detail: msg };
    }
    if (/입실 인증을 완료한|연장할 수 없/.test(msg)) {
      return { tag: '연장 제한', level: 'is-error', detail: msg };
    }
    if (/gps|위치|반경|거리|정확도|100m|location/i.test(msg)) {
      return { tag: 'GPS 검증 실패', level: 'is-error', detail: msg };
    }
    if (/단독 개방|혼잡|피크|이미 지난 시간대|현재 시간 블록|기간|최대|인원|횟수|잔여|제한|limit|quota/i.test(msg)) {
      return { tag: '규칙 제한', level: 'is-error', detail: msg };
    }
    if (/권한|세션|만료|인증|auth|token/i.test(msg)) {
      return { tag: '인증 오류', level: 'is-warn', detail: msg };
    }
    if (/네트워크|통신|시간 초과|timeout|fetch|서버/i.test(msg)) {
      return { tag: '서버/네트워크 오류', level: 'is-error', detail: msg };
    }
    return { tag: kind === 'qr' ? 'QR 처리 실패' : '예약 실패', level: 'is-error', detail: msg };
  }

  async function verifyByPolling(checkFn, retries = 2, delayMs = 800) {
    let last = null;
    for (let i = 0; i <= retries; i++) {
      if (i > 0) await sleep(delayMs);
      last = await checkFn(i);
      if (last && last.verified) return last;
    }
    return last || { verified: false };
  }

  async function verifyTokenOnServer(token) {
    if (!token) return { ok: false, valid: false };
    return callApi({ action: 'verifySession', token }, { includeToken: false, handleAuthError: false, cacheBust: true });
  }

  /* ───── 환경 감지 & 권한 가드 라우팅 ───── */
  function isMobileEnv() {
    const ua = navigator.userAgent || '';
    const mobileUa = /Android|iPhone|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i.test(ua);
    return mobileUa || window.innerWidth <= 820;
  }

  function getTargetUrl(target) {
    if (target === 'mobile') return 'mobile.html';
    if (target === 'pc') return 'room.html';
    if (target === 'admin') return 'admin.html';
    if (target === 'qr') return 'qr.html';
    if (target === 'rules') return 'rules.html';
    return isMobileEnv() ? 'mobile.html' : 'room.html';
  }

  function getDefaultTargetForEnv() {
    return isMobileEnv() ? 'mobile' : 'pc';
  }

  async function navigateWithGuard(target, options = {}) {
    const { query = '', sessionOverride = null, skipServerVerify = false } = options;
    const suffix = query ? (query.startsWith('?') ? query : `?${query}`) : '';

    if (target === 'rules' || target === 'qr') {
      window.location.href = getTargetUrl(target) + suffix;
      return true;
    }

    const s = sessionOverride || getSession();
    if (!s || !s.token) {
      showSystemAlert('로그인이 필요합니다.', '인증 필요', false);
      return false;
    }

    if (target === 'admin') {
      if (!isAdminUser(s.user)) {
        showSystemAlert('관리자 권한이 없는 계정입니다.\n관리자 페이지는 권한이 부여된 계정만 진입할 수 있습니다.', '접근 차단', false);
        return false;
      }
      if (!skipServerVerify) {
        showLoading('관리자 권한을 확인하는 중...');
        const v = await verifyTokenOnServer(s.token);
        hideLoading();
        if (!v || !v.ok || !v.valid || !isAdminUser(v.user)) {
          showSystemAlert('서버 권한 검증 결과 관리자 권한이 없습니다.', '접근 차단', false);
          return false;
        }
        saveSession({ token: s.token, user: v.user });
      }
    }

    window.location.href = getTargetUrl(target) + suffix;
    return true;
  }

  async function enforceMaintenanceFromIndex() {
    const params = new URLSearchParams(window.location.search);
    if (params.get('bypass') === '1' || safeStorageGet(sessionStorage, CONFIG.MAINT_BYPASS_KEY, '') === '1') return false;
    try {
      const res = await fetch(`index.html?t=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) return false;
      const html = await res.text();
      if (/const\s+MAINTENANCE_MODE\s*=\s*true\s*;/.test(html)) {
        clearSession();
        window.location.replace('index.html?maintenance=1');
        return true;
      }
    } catch (_) {}
    return false;
  }

  async function guardPage(opts = {}) {
    const { requireAdmin = false } = opts;
    if (await enforceMaintenanceFromIndex()) return null;
    const s = getSession();
    if (!s || !s.token || !s.user) {
      clearSession();
      window.location.replace('index.html?expired=1');
      return null;
    }
    if (requireAdmin) {
      if (!isAdminUser(s.user)) {
        showSystemAlert('관리자 권한이 없습니다. 이전 화면으로 이동합니다.', '접근 차단', false);
        setTimeout(() => window.location.replace(getTargetUrl(getDefaultTargetForEnv())), 1200);
        return null;
      }
      const v = await verifyTokenOnServer(s.token);
      if (!v || !v.ok || !v.valid || !isAdminUser(v.user)) {
        showSystemAlert('서버 검증 결과 관리자 권한이 없어 접근이 차단되었습니다.', '접근 차단', false);
        setTimeout(() => {
          if (!v || !v.valid) { clearSession(); window.location.replace('index.html?expired=1'); }
          else window.location.replace(getTargetUrl(getDefaultTargetForEnv()));
        }, 1400);
        return null;
      }
      const updated = { token: s.token, user: v.user };
      saveSession(updated);
      return updated;
    }
    return s;
  }

  async function logout() {
    try { await callApi({ action: 'logout' }, { loadingMessage: '로그아웃 중...', handleAuthError: false }); } catch (_) {}
    clearSession();
    window.location.replace('index.html?logout=1');
  }

  /* ───── 공휴일 / 차단 규칙 / 배분 추천 / 예약 유틸 ───── */
  function isKoreanHoliday(dateStr) {
    const s = String(dateStr || '').trim();
    if (!s) return false;
    return CONFIG.HOLIDAY_DATES.has(s) || CONFIG.FIXED_SOLAR_HOLIDAYS_MMDD.has(s.slice(5));
  }

  function getAllowedDateRange(meta, isAdminFlag) {
    const minDate = todayIso();
    if (isAdminFlag) return { minDate: '', maxDate: '', maxAdvanceDays: 999 };
    if (meta && meta.minDate === minDate && meta.maxDate) {
      return { minDate, maxDate: meta.maxDate, maxAdvanceDays: Number(meta.maxAdvanceDays || 0) };
    }
    const maxAdvanceDays = minDate <= CONFIG.SAME_DAY_BOOKING_CUTOFF_DATE ? 0 : CONFIG.DEFAULT_MAX_ADVANCE_DAYS;
    return { minDate, maxDate: addDaysIso(minDate, maxAdvanceDays), maxAdvanceDays };
  }

  function isDateWithinAllowedRange(iso, meta, isAdminFlag) {
    if (!iso) return false;
    if (isAdminFlag) return true;
    const { minDate, maxDate } = getAllowedDateRange(meta, false);
    return iso >= minDate && iso <= maxDate;
  }

  function getEffectiveBlocks(rawBlocks) {
    const list = Array.isArray(rawBlocks) ? rawBlocks.slice() : [];
    const hasSeasonal = list.some(b => String(b.ruleType || '') === 'seasonal' && normalizeRoomId(b.roomId) === '307');
    const hasGrad = list.some(b => normalizeRoomId(b.roomId) === '308' && String(b.startDate || '') === CONFIG.GRAD_SCHOOL_308_BLOCK.startDate);
    if (!hasSeasonal) list.push(CONFIG.SEASONAL_DEFAULT_RULE);
    if (!hasGrad) list.push(CONFIG.GRAD_SCHOOL_308_BLOCK);
    return list;
  }

  function doesBlockMatchDate(b, dateStr) {
    if (!b) return false;
    const ruleType = String(b.ruleType || '').trim();
    // 공휴일은 일반/수업 제한 해제, 관리자 긴급 폐쇄(force_block)만 유지
    if (isKoreanHoliday(dateStr) && ruleType !== 'force_block') return false;
    const rid = String(b.roomId || '').trim();
    const reason = String(b.reason || '').trim();
    const dow = getDayOfWeek(dateStr);
    const sDate = String(b.startDate || '').trim();
    const eDate = String(b.endDate || '').trim();
    if (sDate && dateStr < sDate) return false;
    if (eDate && dateStr > eDate) return false;
    if (((normalizeRoomId(rid) === '308' && /대학원/.test(reason)) || ruleType === 'grad_school') && dow === 0) return false;
    const days = parseDaysOfWeek(b.daysOfWeek);
    if (days.length > 0) {
      if (!days.includes(dow)) return false;
    } else if (ruleType === 'seasonal' && normalizeRoomId(rid) === '307' && dow === 0) {
      return false;
    }
    return true;
  }

  function getMatchingBlocks(rawBlocks, roomId, dateStr) {
    const rid = normalizeRoomId(roomId);
    return getEffectiveBlocks(rawBlocks).filter(b => {
      const brRaw = String(b.roomId || '').trim();
      const br = brRaw.toUpperCase() === 'ALL' ? 'ALL' : normalizeRoomId(brRaw);
      if (br && br !== 'ALL' && br !== rid) return false;
      return doesBlockMatchDate(b, dateStr);
    });
  }

  function findBlockReason(rawBlocks, roomId, date, slotStart = '', slotEnd = '') {
    const hits = getMatchingBlocks(rawBlocks, roomId, date);
    for (const b of hits) {
      const bs = String(b.startTime || '').trim();
      const be = String(b.endTime || '').trim();
      if (!bs || !be || !slotStart || !slotEnd) return String(b.reason || '사용 불가');
      const sMin = toMin(slotStart);
      const eMin = normalizeEndMin(slotStart, slotEnd);
      const bsMin = toMin(bs);
      const beMin = normalizeEndMin(bs, be);
      if (sMin < beMin && eMin > bsMin) return String(b.reason || '사용 불가');
    }
    return '';
  }

  function formatBlockLabel(reason) {
    const s = String(reason || '').trim();
    if (/계절학기/.test(s)) return '계절학기 운영 시간';
    if (/대학원/.test(s)) return '대학원 수업';
    return s || '사용 불가';
  }

  function isFullDayBlocked(rawBlocks, roomId, date) {
    const hits = getMatchingBlocks(rawBlocks, roomId, date);
    if (hits.some(b => !String(b.startTime || '').trim() || !String(b.endTime || '').trim())) return true;
    return TIME_SLOTS.every(s => !!findBlockReason(rawBlocks, roomId, date, s, minsToHhmm(toMin(s) + 30)));
  }

  function getDayBlockSummary(rawBlocks, roomId, date) {
    const hits = getMatchingBlocks(rawBlocks, roomId, date);
    return Array.from(new Set(hits.map(b => formatBlockLabel(b.reason)))).join(' · ');
  }

  function parseParticipantIds(res) {
    return String(res.participantStudentIds || '').split(',').map(s => s.trim()).filter(Boolean);
  }
  function getUserIdentifier_(user) {
    if (!user) return '';
    return String(user.userId || user.id || '').trim();
  }
  function isReservationOwner(res, user) {
    if (!res) return false;
    if (res.isOwner === true) return true;
    if (res.isMasked) return false;
    if (!user) return false;
    const uid = String(res.userId || '').trim();
    const myUid = getUserIdentifier_(user);
    return !!(uid && myUid && uid === myUid);
  }
  function isMyOrParticipantRes(res, user) {
    if (!res) return false;
    if (res.isOwner === true || res.isParticipant === true) return true;
    if (res.isMasked) return false;
    if (!user) return false;
    if (isReservationOwner(res, user)) return true;
    const mySid = String(user.studentId || '').trim();
    return !!(mySid && parseParticipantIds(res).includes(mySid));
  }

  function hasUserTimeConflict(reservations, user, date, startTime, endTime, excludeResId = '') {
    if (!Array.isArray(reservations) || !date || !startTime || !endTime) return null;
    const sMin = toMin(startTime);
    const eMin = normalizeEndMin(startTime, endTime);
    const uid = getUserIdentifier_(user);
    for (let i = 0; i < reservations.length; i++) {
      const r = reservations[i];
      if (!r || (excludeResId && String(r.resId) === String(excludeResId))) continue;
      if (r.status && /cancel|취소|reject|반려/i.test(String(r.status))) continue;
      if (String(r.date || '') !== String(date)) continue;
      const owned = isReservationOwner(r, user) || (uid && String(r.userId || '').trim() === uid);
      if (!owned) continue;
      const rs = toMin(r.startTime);
      const re = normalizeEndMin(r.startTime, r.endTime);
      if (sMin < re && eMin > rs) return r;
    }
    return null;
  }

  function parseLocalDateTimeMs(dateIso, hhmm, startTimeForEnd) {
    const d = String(dateIso || '').trim();
    if (!d) return NaN;
    const [y, m, day] = d.split('-').map(Number);
    if (![y, m, day].every(Number.isFinite)) return NaN;
    const mins = startTimeForEnd !== undefined ? normalizeEndMin(startTimeForEnd, hhmm) : toMin(hhmm);
    return new Date(y, m - 1, day, 0, mins, 0, 0).getTime();
  }

  function getExtendEligibility(r, rawBlocks, reservations, opts = {}) {
    const policy = getAllocationPolicy();
    const step = Number(policy.slotMinutes || 30);
    const beforeMin = Number(policy.extendBeforeEndMinutes || 30);
    const afterMin = Number(policy.extendAfterEndMinutes || 5);
    const isAdmin = typeof opts.isAdmin === 'boolean' ? opts.isAdmin : false;
    const enforceWindow = opts.enforceWindow === true;

    if (!r || !r.date || !r.startTime || !r.endTime) {
      return { canExtend: false, reason: '예약 정보 없음', nextEndTime: '', inWindow: false, graceActive: false, windowStartMs: NaN, windowEndMs: NaN };
    }

    const endMin = normalizeEndMin(r.startTime, r.endTime);
    const nextEndMin = endMin + step;
    const nextEndStr = nextEndMin <= 24 * 60 ? minsToHhmm(nextEndMin) : '';
    const endMs = parseLocalDateTimeMs(r.date, r.endTime, r.startTime);
    const windowStartMs = endMs - beforeMin * 60 * 1000;
    const windowEndMs = endMs + afterMin * 60 * 1000;
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const inWindow = Number.isFinite(endMs) && nowMs >= windowStartMs && nowMs <= windowEndMs;
    const graceActive = Number.isFinite(endMs) && nowMs > endMs && nowMs <= windowEndMs;

    if (!isAdmin && Number.isFinite(endMs) && nowMs > windowEndMs) {
      return { canExtend: false, reason: '종료된 예약', nextEndTime: nextEndStr, inWindow, graceActive, windowStartMs, windowEndMs };
    }
    if (!isAdmin && policy.requireCheckInForExtension && r.checkInStatus !== undefined && String(r.checkInStatus || 'pending').trim() !== 'checked_in') {
      return { canExtend: false, reason: '입실 후 연장 가능', nextEndTime: nextEndStr, inWindow, graceActive, windowStartMs, windowEndMs };
    }
    if (!isAdmin && enforceWindow && !inWindow) {
      return {
        canExtend: false,
        reason: nowMs < windowStartMs ? `종료 ${beforeMin}분 전부터 가능` : '연장 가능 시간 지남',
        nextEndTime: nextEndStr,
        inWindow,
        graceActive,
        windowStartMs,
        windowEndMs
      };
    }
    if (nextEndMin > 24 * 60) {
      return { canExtend: false, reason: '24:00 종료', nextEndTime: '', inWindow, graceActive, windowStartMs, windowEndMs };
    }

    const rEndDisplay = minsToHhmm(endMin);
    const blockReason = findBlockReason(rawBlocks, r.roomId, r.date, rEndDisplay, nextEndStr);
    if (blockReason) {
      return { canExtend: false, reason: formatBlockLabel(blockReason), nextEndTime: nextEndStr, inWindow, graceActive, windowStartMs, windowEndMs };
    }

    if (Array.isArray(reservations)) {
      const roomConflict = reservations.some(x => {
        if (!x || x.resId === r.resId) return false;
        if (x.status && /cancel|취소|reject|반려/i.test(String(x.status))) return false;
        if (normalizeRoomId(x.roomId) !== normalizeRoomId(r.roomId) || x.date !== r.date) return false;
        return toMin(x.startTime) < nextEndMin && normalizeEndMin(x.startTime, x.endTime) > endMin;
      });
      if (roomConflict) {
        return { canExtend: false, reason: '다음 시간대 예약 있음', nextEndTime: nextEndStr, inWindow, graceActive, windowStartMs, windowEndMs };
      }
      if (!isAdmin && (r.isOwner || r.userId)) {
        const ownerUser = opts.user || (r.userId ? { userId: r.userId } : null);
        const selfConflict = ownerUser ? hasUserTimeConflict(reservations, ownerUser, r.date, rEndDisplay, nextEndStr, r.resId) : null;
        if (selfConflict) {
          return {
            canExtend: false,
            reason: `타 호실 예약 중복 (${normalizeRoomId(selfConflict.roomId)}호)`,
            nextEndTime: nextEndStr,
            inWindow,
            graceActive,
            windowStartMs,
            windowEndMs
          };
        }
      }
    }

    return { canExtend: true, reason: '', nextEndTime: nextEndStr, inWindow, graceActive, windowStartMs, windowEndMs };
  }

  function canExtendReservation(r, rawBlocks, reservations, opts = {}) {
    return getExtendEligibility(r, rawBlocks, reservations, opts).canExtend;
  }

  function calcPeakMinutesFromAllocation(startTime, endTime, allocation) {
    if (!allocation || !Array.isArray(allocation.slots)) return 0;
    const sMin = toMin(startTime);
    const eMin = normalizeEndMin(startTime, endTime);
    const step = Number((allocation.policy && allocation.policy.slotMinutes) || runtimeAllocationPolicy.slotMinutes || 30);
    let peakMin = 0;
    for (let i = 0; i < allocation.slots.length; i++) {
      const sl = allocation.slots[i];
      const slStart = toMin(sl.startTime);
      const slEnd = normalizeEndMin(sl.startTime, sl.endTime);
      if (slStart >= sMin && slEnd <= eMin && sl.isSingleRoomPeak) {
        peakMin += step;
      }
    }
    return peakMin;
  }

  function isSingleRoomPeakRange(startTime, endTime, allocation) {
    return calcPeakMinutesFromAllocation(startTime, endTime, allocation) > 0;
  }

  function calcClientOrphanGap(roomId, startTime, endTime, allocation) {
    if (!allocation || !Array.isArray(allocation.slots) || !allocation.slots.length) {
      return { count: 0, orphanCount: 0, ranges: [], orphanRanges: [], isAdjacentPacked: false, recommendedRoomId: '', message: '' };
    }
    const rid = normalizeRoomId(roomId);
    const sMin = toMin(startTime);
    const eMin = normalizeEndMin(startTime, endTime);
    const policy = allocation.policy || runtimeAllocationPolicy;
    const step = Number(policy.slotMinutes || 30);
    const priority = Array.isArray(policy.roomPriority)
      ? policy.roomPriority.map(normalizeRoomId)
      : DEFAULT_ALLOCATION_POLICY.roomPriority.slice();

    const byStart = Object.create(null);
    for (let i = 0; i < allocation.slots.length; i++) {
      const sl = allocation.slots[i];
      byStart[toMin(sl.startTime)] = sl;
    }

    const isFree = (targetRoom, tMin) => {
      if (tMin < 0 || tMin >= 24 * 60) return false;
      const sl = byStart[tMin];
      if (!sl || !Array.isArray(sl.freeRoomIds)) return false;
      return sl.freeRoomIds.map(normalizeRoomId).includes(targetRoom);
    };

    const getOrphanForRoom = (targetRoom) => {
      const b1 = isFree(targetRoom, sMin - step);
      const b2 = isFree(targetRoom, sMin - step * 2);
      const a1 = isFree(targetRoom, eMin);
      const a2 = isFree(targetRoom, eMin + step);
      const ranges = [];
      if (b1 && !b2) ranges.push(`${minsToHhmm(sMin - step)}~${minsToHhmm(sMin)}`);
      if (a1 && !a2) ranges.push(`${minsToHhmm(eMin)}~${minsToHhmm(eMin + step)}`);
      return { orphanCount: ranges.length, orphanRanges: ranges, isAdjacentPacked: (!b1 || !a1) };
    };

    const canFitRoom = (targetRoom) => {
      if (eMin <= sMin) return false;
      for (let t = sMin; t < eMin; t += step) {
        if (!isFree(targetRoom, t)) return false;
      }
      return true;
    };

    const cur = getOrphanForRoom(rid);
    let altRoomId = '';
    if (cur.orphanCount > 0) {
      const alt = priority.find(cand => cand !== rid && canFitRoom(cand) && getOrphanForRoom(cand).orphanCount === 0);
      if (alt) altRoomId = alt;
    }

    const message = cur.orphanCount > 0
      ? `${rid}호 예약 시 자투리 ${step}분(${cur.orphanRanges.join(', ')})이 발생합니다.` +
        (altRoomId ? ` 대신 ${altRoomId}호를 선택하면 빈 시간 효율이 더 좋습니다.` : ' 가능하면 기존 예약이나 수업 경계에 붙여 예약해 주세요.')
      : '';

    return {
      count: cur.orphanCount,
      orphanCount: cur.orphanCount,
      ranges: cur.orphanRanges,
      orphanRanges: cur.orphanRanges,
      isAdjacentPacked: cur.isAdjacentPacked,
      recommendedRoomId: altRoomId,
      message
    };
  }

  function getRecommendedRoomCandidates(roomIds, startTime, endTime, allocation) {
    const policy = (allocation && allocation.policy) || runtimeAllocationPolicy;
    const priority = Array.isArray(policy.roomPriority)
      ? policy.roomPriority.map(normalizeRoomId)
      : DEFAULT_ALLOCATION_POLICY.roomPriority.slice();
    const list = (Array.isArray(roomIds) && roomIds.length ? roomIds : priority).map(normalizeRoomId);
    if (!allocation || !Array.isArray(allocation.slots) || !allocation.slots.length) {
      return list
        .slice()
        .sort((a, b) => priority.indexOf(a) - priority.indexOf(b))
        .map(rid => ({ roomId: rid, score: 0, orphanCount: 0, orphanRanges: [], isAdjacentPacked: false }));
    }

    const sMin = toMin(startTime);
    const eMin = normalizeEndMin(startTime, endTime);
    const step = Number(policy.slotMinutes || 30);
    if (!Number.isFinite(sMin) || !Number.isFinite(eMin) || eMin <= sMin) return [];

    const byStart = Object.create(null);
    allocation.slots.forEach(sl => { byStart[toMin(sl.startTime)] = sl; });

    const isFree = (targetRoom, tMin) => {
      if (tMin < 0 || tMin >= 24 * 60) return false;
      const sl = byStart[tMin];
      return !!(sl && Array.isArray(sl.freeRoomIds) && sl.freeRoomIds.map(normalizeRoomId).includes(targetRoom));
    };

    const candidates = [];
    for (let i = 0; i < list.length; i++) {
      const rid = list[i];
      let canFit = true;
      for (let t = sMin; t < eMin; t += step) {
        if (!isFree(rid, t)) { canFit = false; break; }
      }
      if (!canFit) continue;

      const gap = calcClientOrphanGap(rid, startTime, endTime, allocation);
      let score = 0;
      if (gap.orphanCount === 0) score += 30;
      else if (gap.orphanCount === 1) score += 10;
      else score -= 20;
      if (gap.isAdjacentPacked) score += 5;

      const prioIdx = priority.indexOf(rid);
      if (prioIdx === 0) score += 14;
      else if (prioIdx === 1) score += 12;
      else if (prioIdx > 1) score += Math.max(0, 10 - prioIdx * 2);

      candidates.push({
        roomId: rid,
        score,
        orphanCount: gap.orphanCount,
        orphanRanges: gap.orphanRanges,
        isAdjacentPacked: gap.isAdjacentPacked,
        isBufferRoomProtected: rid !== normalizeRoomId(policy.bufferRoomId || '306')
      });
    }

    candidates.sort((a, b) => b.score - a.score || priority.indexOf(a.roomId) - priority.indexOf(b.roomId));
    return candidates;
  }

  /* ───── 캘린더(.ics) & 공유 ───── */
  function formatIcsDateTime(dateIso, hhmm) {
    return `${String(dateIso || '').replace(/-/g, '')}T${String(hhmm || '').replace(/:/g, '').padEnd(4, '0')}00`;
  }
  function escapeIcsText(str) {
    return String(str || '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
  }
  function buildReservationShareText(res) {
    return [
      '[동계 스터디룸 예약]',
      `강의실: ${normalizeRoomId(res.roomId)}호 (우정연수관)`,
      `일시: ${res.date} ${formatTimeRange(res.startTime, res.endTime)}`,
      `예약자: ${res.userName} (${res.memberCount}명)`,
      '입실 인증: 시작 30분 전 ~ 30분 후 (위치 인증 필수)'
    ].join('\n');
  }
  function downloadReservationIcs(r) {
    if (!r) return;
    const endMin = normalizeEndMin(r.startTime, r.endTime);
    const endDate = endMin === 24 * 60 ? addDaysIso(r.date, 1) : r.date;
    const endClock = endMin === 24 * 60 ? '00:00' : minsToHhmm(endMin);
    const lines = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//WinterStudyRoom//Reservation//KO',
      'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
      'BEGIN:VTIMEZONE', 'TZID:Asia/Seoul',
      'BEGIN:STANDARD', 'TZOFFSETFROM:+0900', 'TZOFFSETTO:+0900', 'TZNAME:KST',
      'DTSTART:19700101T000000', 'END:STANDARD', 'END:VTIMEZONE',
      'BEGIN:VEVENT',
      `UID:${r.resId || Date.now()}@winter-studyroom`,
      `DTSTAMP:${new Date().toISOString().replace(/[-:]/g, '').split('.')[0]}Z`,
      `DTSTART;TZID=Asia/Seoul:${formatIcsDateTime(r.date, r.startTime)}`,
      `DTEND;TZID=Asia/Seoul:${formatIcsDateTime(endDate, endClock)}`,
      `SUMMARY:${escapeIcsText(`[스터디룸] ${normalizeRoomId(r.roomId)}호 예약 (${r.memberCount}명)`)}`,
      `LOCATION:${escapeIcsText(`공주대학교 우정연수관 ${normalizeRoomId(r.roomId)}호`)}`,
      'END:VEVENT', 'END:VCALENDAR'
    ];
    const blob = new Blob([lines.join('\r\n')], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `studyroom_${normalizeRoomId(r.roomId)}_${r.date}_${String(r.startTime).replace(':', '')}.ics`;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function openGoogleCalendar(r) {
    if (!r) return;
    const endMin = normalizeEndMin(r.startTime, r.endTime);
    const endDate = endMin === 24 * 60 ? addDaysIso(r.date, 1) : r.date;
    const endClock = endMin === 24 * 60 ? '00:00' : minsToHhmm(endMin);
    const start = formatIcsDateTime(r.date, r.startTime);
    const end = formatIcsDateTime(endDate, endClock);
    const text = encodeURIComponent(`[스터디룸] ${normalizeRoomId(r.roomId)}호 예약 (${r.memberCount}명)`);
    const loc = encodeURIComponent(`공주대학교 우정연수관 ${normalizeRoomId(r.roomId)}호`);
    window.open(`https://calendar.google.com/calendar/render?action=TEMPLATE&text=${text}&dates=${start}/${end}&ctz=Asia/Seoul&location=${loc}`, '_blank', 'noopener,noreferrer');
  }
  async function shareReservation(r) {
    if (!r) return;
    const text = buildReservationShareText(r);
    if (navigator.share) {
      try { await navigator.share({ title: `[스터디룸] ${normalizeRoomId(r.roomId)}호 예약`, text }); return 'shared'; }
      catch (err) { if (err && err.name === 'AbortError') return 'aborted'; }
    }
    const copied = await copyTextWithFallback(text);
    if (copied) return 'copied';
    window.prompt('아래 내용을 복사해 메신저에 붙여넣기 해주세요.', text);
    return 'prompt';
  }

  /* ───── GPS 위치 수집 ───── */
  function getGeoSample(timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) return reject(new Error('이 브라우저는 GPS 위치를 지원하지 않습니다.'));
      navigator.geolocation.getCurrentPosition(
        pos => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy }),
        () => reject(new Error('위치 권한이 거부되었거나 GPS 신호를 확인할 수 없습니다.')),
        { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 0 }
      );
    });
  }

  /* ───── 공지 유틸 ───── */
  function isNoticeWithinPeriod(notice, refDate = todayIso()) {
    if (!notice) return false;
    const s = String(notice.startDate || '').trim();
    const e = String(notice.endDate || '').trim();
    if (s && refDate < s) return false;
    if (e && refDate > e) return false;
    return true;
  }
  function getNoticeStatusInfo(notice) {
    const today = todayIso();
    if (!notice || (!notice.title && !notice.body)) return { visible: false, label: '저장된 공지 없음', badgeClass: 'blocked' };
    if (!notice.active) return { visible: false, label: '비활성화됨', badgeClass: 'blocked' };
    const s = String(notice.startDate || '').trim();
    const e = String(notice.endDate || '').trim();
    if (s && today < s) return { visible: false, label: `노출 예정 (${s} 시작)`, badgeClass: 'busy' };
    if (e && today > e) return { visible: false, label: '기간 만료 (자동 비활성)', badgeClass: 'blocked' };
    return { visible: true, label: '노출 중', badgeClass: 'ok' };
  }
  function formatNoticePeriodText(notice) {
    const s = String(notice.startDate || '').trim();
    const e = String(notice.endDate || '').trim();
    if (s && e) return `노출 기간: ${s} ~ ${e}`;
    if (s) return `노출 기간: ${s}부터 상시`;
    if (e) return `노출 기간: ~ ${e}까지`;
    return '노출 기간: 상시 노출';
  }

  /* ───── PWA 홈 화면에 추가 ───── */
  function isStandaloneMode() {
    return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  }
  function isIosDevice() {
    return /iPhone|iPad|iPod/i.test(navigator.userAgent || '') ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }
  function initPwaInstall(onStateChange) {
    if (!installedListenerBound) {
      installedListenerBound = true;
      window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        deferredInstallPrompt = e;
        if (typeof onStateChange === 'function') onStateChange('ready');
      });
      window.addEventListener('appinstalled', () => {
        deferredInstallPrompt = null;
        if (typeof onStateChange === 'function') onStateChange('installed');
      });
    }
    if (typeof onStateChange === 'function') {
      if (isStandaloneMode()) onStateChange('installed');
      else if (deferredInstallPrompt) onStateChange('ready');
      else onStateChange('manual');
    }
  }
  async function triggerPwaInstall() {
    if (isStandaloneMode()) {
      showSystemAlert('이미 홈 화면 앱 모드로 실행 중입니다.', '설치 완료', false);
      return;
    }
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      const { outcome } = await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      if (outcome === 'accepted') {
        showSystemAlert('홈 화면에 추가되었습니다.', '설치 완료', false);
      }
      return;
    }
    if (isIosDevice()) {
      showSystemAlert(
        'iOS Safari에서 홈 화면에 추가하는 방법:\n\n1. 화면 아래 공유 버튼(□↑)을 누릅니다.\n2. 목록을 내려 "홈 화면에 추가"를 선택합니다.\n3. 오른쪽 상단 "추가"를 누르면 아이콘이 생성됩니다.',
        '홈 화면에 추가 (iOS)',
        false
      );
      return;
    }
    showSystemAlert(
      '브라우저 메뉴(⋮)에서 "홈 화면에 추가" 또는 "앱 설치"를 선택하면 바로가기 아이콘이 추가됩니다.',
      '홈 화면에 추가 안내',
      false
    );
  }

  /* ───── 예약 데이터 일괄 조회 (하위 호환 + allocation / myQuota / policy 확장) ───── */
  async function fetchBoardData(opts = {}) {
    const ts = Date.now();
    const callOpts = {
      cacheBust: true,
      handleAuthError: opts.handleAuthError !== false,
      includeToken: opts.includeToken !== false
    };
    const resPayload = { action: 'listReservations', _ts: ts };
    if (opts.date) resPayload.date = String(opts.date).trim();
    if (Number.isFinite(Number(opts.durationMinutes))) {
      resPayload.durationMinutes = Number(opts.durationMinutes);
    }

    const promises = [
      callApi({ action: 'listRooms', _ts: ts }, callOpts),
      callApi({ action: 'listRoomBlocks', _ts: ts }, callOpts),
      callApi(resPayload, callOpts),
      callApi({ action: 'listSplitRequests', _ts: ts }, callOpts)
    ];

    // date 필터 없이 allocationDate만 지정하면 전체 예약 목록과 별개로 최적 시간대 정보 조회
    const needSeparateAllocation = !opts.date && !!opts.allocationDate;
    if (needSeparateAllocation) {
      promises.push(fetchOptimalTimeSlots(opts.allocationDate, opts.durationMinutes || 90, opts.preferredStart || ''));
    }
    const needSeparateQuota = !opts.date && !!opts.allocationDate && opts.includeQuota === true && callOpts.includeToken && !!getSession();
    if (needSeparateQuota) {
      promises.push(fetchMyDailyQuota(opts.allocationDate));
    }

    const results = await Promise.all(promises);
    const rRes = results[0];
    const bRes = results[1];
    const resRes = results[2];
    const sRes = results[3];
    const optRes = needSeparateAllocation ? results[4] : null;
    const quotaRes = needSeparateQuota ? results[needSeparateAllocation ? 5 : 4] : null;

    const policy = (rRes && rRes.ok && rRes.policy)
      ? setAllocationPolicy(rRes.policy)
      : (resRes && resRes.ok && resRes.allocation && resRes.allocation.policy
        ? setAllocationPolicy(resRes.allocation.policy)
        : getAllocationPolicy());

    return {
      rooms: (rRes && rRes.ok) ? (rRes.rooms || []) : [],
      blocks: (bRes && bRes.ok) ? (bRes.blocks || []) : [],
      reservations: (resRes && resRes.ok) ? (resRes.reservations || []) : [],
      splitRequests: (sRes && sRes.ok) ? (sRes.requests || []) : [],
      policy,
      allocation: (resRes && resRes.ok && resRes.allocation)
        ? resRes.allocation
        : (optRes && optRes.ok ? optRes : null),
      myQuota: (resRes && resRes.ok && resRes.myQuota)
        ? resRes.myQuota
        : (quotaRes && quotaRes.ok ? quotaRes.quota : null),
      allowedRangeMeta: (rRes && rRes.ok && rRes.minDate && rRes.maxDate)
        ? { minDate: String(rRes.minDate), maxDate: String(rRes.maxDate), maxAdvanceDays: Number(rRes.maxAdvanceDays || 0) }
        : { minDate: '', maxDate: '', maxAdvanceDays: 0 }
    };
  }

  /* ───── 확장 유틸: STUDY TOOLS + 일반 모드 크게 보기 + 별도 퇴실 체크/영수증 팝업 ───── */
  const CHECKOUT_ITEMS = [
    { key: 'power', label: '콘센트·멀티탭 정리' },
    { key: 'board', label: '화이트보드 지움' },
    { key: 'trash', label: '쓰레기 정리' },
    { key: 'door', label: '문단속 확인' }
  ];
  const CONDITION_TAGS = ['조용함', '냉난방 적당', '환기 필요', '조명 양호'];
  const LOCAL_EXT_KEY = 'imyong_ext_state_v1';
  const STUDY_MEMO_KEY = 'imyong_study_memo_v1';

  function readExtState() {
    try {
      return JSON.parse(safeStorageGet(localStorage, LOCAL_EXT_KEY, '{}')) || {};
    } catch (_) {
      return {};
    }
  }
  function writeExtState(state) {
    safeStorageSet(localStorage, LOCAL_EXT_KEY, JSON.stringify(state || {}));
  }

  function readStudyMemo() {
    return safeStorageGet(localStorage, STUDY_MEMO_KEY, '');
  }
  function writeStudyMemo(text) {
    safeStorageSet(localStorage, STUDY_MEMO_KEY, String(text || ''));
  }

  function simulateRoomConflict(rawBlocks, roomId, dateStr, startTime, endTime) {
    const reason = findBlockReason(rawBlocks, roomId, dateStr, startTime, endTime);
    return {
      hasConflict: !!reason,
      reason: reason ? formatBlockLabel(reason) : ''
    };
  }

  function buildPassReceiptText(r, purposeTag) {
    if (!r) return '';
    return [
      '==============================',
      '  IMYONG STUDYROOM PASS',
      '==============================',
      `호실: 우정연수관 ${normalizeRoomId(r.roomId) || '-'}호`,
      `일시: ${r.date || '-'} ${formatTimeRange(r.startTime || '-', r.endTime || '-')}`,
      `예약자: ${r.userName || '-'} (${r.memberCount || 1}명)`,
      `목적: ${purposeTag || '일반 스터디'}`,
      '------------------------------',
      '입실: 시작 30분 전 ~ 30분 후 GPS/QR',
      '퇴실: 콘센트·보드·쓰레기·문단속',
      '=============================='
    ].join('\n');
  }

  function isCheckoutPassWindow(r, opts = {}) {
    if (opts && opts.manualCheckout) return true;
    if (!r || !r.date || !r.startTime || !r.endTime) return false;
    const startMs = parseLocalDateTimeMs(r.date, r.startTime);
    const endMs = parseLocalDateTimeMs(r.date, r.endTime, r.startTime);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return false;
    const now = Date.now();
    return now >= startMs && now <= endMs + 60 * 60 * 1000;
  }

  function ensureQuickToolsDock() {
    if (!document.body || document.getElementById('neoExtToolsBtn')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'neoExtToolsBtn';
    btn.className = 'neo-ext-fab';
    btn.textContent = 'STUDY TOOLS';
    btn.title = '타이머(2분30초·10분) · 스톱워치 · 메모장';
    btn.addEventListener('click', openQuickToolsModal);
    document.body.appendChild(btn);
    syncThemeToggleLayout();
  }

  let neoTimerHandle = null;
  let neoTimerSec = 150;
  let neoTimerEndMs = 0;
  let neoStopwatchHandle = null;
  let neoStopwatchElapsedMs = 0;
  let neoStopwatchStartMs = 0;
  let neoStopwatchLaps = [];
  let activeFocusMode = null;
  let activeCheckoutReservation = null;

  function formatTimer(sec) {
    const s = Math.max(0, Number(sec) || 0);
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }

  function formatStopwatch(ms) {
    const totalCs = Math.max(0, Math.floor((Number(ms) || 0) / 10));
    const cs = totalCs % 100;
    const totalSec = Math.floor(totalCs / 100);
    const sec = totalSec % 60;
    const min = Math.floor(totalSec / 60);
    return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
  }

  function getCurrentStopwatchMs() {
    if (!neoStopwatchHandle) return neoStopwatchElapsedMs;
    return neoStopwatchElapsedMs + (Date.now() - neoStopwatchStartMs);
  }

  function syncClockToggleLabels() {
    const timerLabel = neoTimerHandle ? '정지' : '시작';
    const swLabel = neoStopwatchHandle ? '정지' : '시작';
    document.querySelectorAll('[data-neo-timer-toggle]').forEach((el) => {
      el.textContent = timerLabel;
    });
    document.querySelectorAll('[data-neo-sw-toggle]').forEach((el) => {
      el.textContent = swLabel;
    });
  }

  function syncClockDisplays() {
    const tText = formatTimer(neoTimerSec);
    const swText = formatStopwatch(getCurrentStopwatchMs());
    const tEl = document.getElementById('neoTimerDisplay');
    const swEl = document.getElementById('neoStopwatchDisplay');
    if (tEl) tEl.textContent = tText;
    if (swEl) swEl.textContent = swText;

    const focusDigits = document.getElementById('neoFocusDigits');
    if (focusDigits && activeFocusMode) {
      focusDigits.textContent = activeFocusMode === 'timer' ? tText : swText;
    }
    syncClockToggleLabels();
  }

  function renderStopwatchLaps() {
    const html = neoStopwatchLaps.length
      ? neoStopwatchLaps
          .map((lap, i) => `<li>LAP ${neoStopwatchLaps.length - i} · ${escapeHtml(lap.split)} (누적 ${escapeHtml(lap.total)})</li>`)
          .join('')
      : '<li>랩 기록 없음</li>';
    const list = document.getElementById('neoStopwatchLaps');
    if (list) list.innerHTML = html;
    const focusList = document.getElementById('neoFocusLaps');
    if (focusList) {
      focusList.style.display = activeFocusMode === 'stopwatch' ? 'block' : 'none';
      focusList.innerHTML = html;
    }
  }

  function ensureFocusClockOverlay() {
    if (document.getElementById('neoFocusClockOverlay')) return;
    const ov = document.createElement('div');
    ov.id = 'neoFocusClockOverlay';
    ov.className = 'neo-focus-overlay';
    ov.setAttribute('role', 'dialog');
    ov.setAttribute('aria-modal', 'true');
    ov.innerHTML = `
      <div class="neo-focus-top">
        <span id="neoFocusTitle">크게 보기</span>
        <button type="button" class="btn red sm" onclick="App.closeFocusClock()">${buildExpandIconSvg(true)}<span>닫기</span></button>
      </div>
      <div class="neo-focus-center">
        <div id="neoFocusDigits" class="neo-focus-digits">02:30</div>
        <div id="neoFocusActions" class="neo-focus-actions"></div>
        <ul id="neoFocusLaps" class="neo-lap-list neo-focus-laps" style="display:none;"></ul>
      </div>
      <div style="font-size:0.75rem;font-weight:800;text-align:center;opacity:0.78;">일반 모드 크게 보기 (주소창 유지)</div>`;
    document.body.appendChild(ov);
  }

  function openFocusClock(mode) {
    ensureThemeStyles();
    ensureFocusClockOverlay();
    activeFocusMode = mode === 'stopwatch' ? 'stopwatch' : 'timer';

    const titleEl = document.getElementById('neoFocusTitle');
    const actionsEl = document.getElementById('neoFocusActions');
    if (titleEl) {
      titleEl.textContent = activeFocusMode === 'timer' ? '타이머 크게 보기' : '스톱워치 크게 보기';
    }
    if (actionsEl) {
      actionsEl.innerHTML = activeFocusMode === 'timer'
        ? `
          <button type="button" class="btn white" onclick="App.setQuickTimer(150)">2분 30초</button>
          <button type="button" class="btn white" onclick="App.setQuickTimer(600)">10분</button>
          <button type="button" class="btn black" data-neo-timer-toggle onclick="App.toggleQuickTimer()">시작</button>
        `
        : `
          <button type="button" class="btn black" data-neo-sw-toggle onclick="App.toggleQuickStopwatch()">시작</button>
          <button type="button" class="btn yellow" onclick="App.lapQuickStopwatch()">랩</button>
          <button type="button" class="btn white" onclick="App.resetQuickStopwatch()">초기화</button>
        `;
    }

    syncClockDisplays();
    renderStopwatchLaps();
    const ov = document.getElementById('neoFocusClockOverlay');
    if (ov) ov.classList.add('is-open');
    syncThemeToggleLayout();
  }

  function closeFocusClock() {
    activeFocusMode = null;
    const ov = document.getElementById('neoFocusClockOverlay');
    if (ov) ov.classList.remove('is-open');
    syncThemeToggleLayout();
  }

  function openQuickToolsModal() {
    ensureThemeStyles();
    let md = document.getElementById('neoQuickToolsModal');
    if (!md) {
      md = document.createElement('div');
      md.id = 'neoQuickToolsModal';
      md.className = 'modal-backdrop';
      md.style.zIndex = '25500';
      md.innerHTML = `
        <div class="modal-card" style="max-width:520px;">
          <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:var(--border-md);padding-bottom:8px;">
            <strong>STUDY TOOLS</strong>
            <button type="button" class="btn red sm" onclick="App.closeModal('neoQuickToolsModal')">닫기</button>
          </div>
          <div class="field">
            <label>타이머 (2분 30초 · 10분)</label>
            <div class="neo-timer-box">
              <span id="neoTimerDisplay">${formatTimer(neoTimerSec)}</span>
              <div class="row-actions">
                <button type="button" class="btn white sm" onclick="App.setQuickTimer(150)">2분 30초</button>
                <button type="button" class="btn white sm" onclick="App.setQuickTimer(600)">10분</button>
                <button type="button" class="btn black sm" data-neo-timer-toggle onclick="App.toggleQuickTimer()">시작</button>
                <button type="button" class="btn yellow sm" title="크게 보기 (일반 모드)" aria-label="타이머 크게 보기" onclick="App.openFocusClock('timer')">${buildExpandIconSvg(false)}</button>
              </div>
            </div>
          </div>
          <div class="field">
            <label>스톱워치 &amp; 랩 기록</label>
            <div class="neo-timer-box">
              <span id="neoStopwatchDisplay">${formatStopwatch(neoStopwatchElapsedMs)}</span>
              <div class="row-actions">
                <button type="button" class="btn black sm" data-neo-sw-toggle onclick="App.toggleQuickStopwatch()">시작</button>
                <button type="button" class="btn yellow sm" onclick="App.lapQuickStopwatch()">랩</button>
                <button type="button" class="btn white sm" onclick="App.resetQuickStopwatch()">초기화</button>
                <button type="button" class="btn yellow sm" title="크게 보기 (일반 모드)" aria-label="스톱워치 크게 보기" onclick="App.openFocusClock('stopwatch')">${buildExpandIconSvg(false)}</button>
              </div>
            </div>
            <ul id="neoStopwatchLaps" class="neo-lap-list"></ul>
          </div>
          <div class="field">
            <label for="neoStudyMemoInput">임시 텍스트 메모장 (브라우저 저장)</label>
            <textarea id="neoStudyMemoInput" rows="5" placeholder="임시 메모를 입력하세요. 브라우저에 자동 저장됩니다."></textarea>
            <div class="row-actions" style="justify-content:space-between;margin-top:6px;">
              <span id="neoStudyMemoStatus" style="font-size:0.75rem;font-weight:800;">브라우저 저장됨</span>
              <button type="button" class="btn white sm" onclick="App.clearStudyMemo()">메모 지우기</button>
            </div>
          </div>
        </div>`;
      document.body.appendChild(md);

      const memoEl = document.getElementById('neoStudyMemoInput');
      if (memoEl) {
        memoEl.addEventListener('input', () => {
          writeStudyMemo(memoEl.value);
          const st = document.getElementById('neoStudyMemoStatus');
          if (st) st.textContent = '브라우저 저장됨';
        });
      }
    }

    syncClockDisplays();
    renderStopwatchLaps();

    const memoEl = document.getElementById('neoStudyMemoInput');
    if (memoEl) memoEl.value = readStudyMemo();
    const memoStatus = document.getElementById('neoStudyMemoStatus');
    if (memoStatus) memoStatus.textContent = '브라우저 저장됨';

    openModal('neoQuickToolsModal');
  }

  function setQuickTimer(sec) {
    if (neoTimerHandle) { clearInterval(neoTimerHandle); neoTimerHandle = null; }
    neoTimerEndMs = 0;
    neoTimerSec = Math.max(0, Number(sec) || 0);
    syncClockDisplays();
  }
  function toggleQuickTimer() {
    if (neoTimerHandle) {
      neoTimerSec = Math.max(0, Math.ceil((neoTimerEndMs - Date.now()) / 1000));
      clearInterval(neoTimerHandle);
      neoTimerHandle = null;
      neoTimerEndMs = 0;
      syncClockDisplays();
      return;
    }
    if (neoTimerSec <= 0) {
      showSystemAlert('먼저 타이머 시간(2분 30초 또는 10분)을 선택해 주세요.', '타이머 안내', false);
      return;
    }
    neoTimerEndMs = Date.now() + neoTimerSec * 1000;
    neoTimerHandle = setInterval(() => {
      const remain = Math.max(0, Math.ceil((neoTimerEndMs - Date.now()) / 1000));
      neoTimerSec = remain;
      syncClockDisplays();
      if (remain <= 0) {
        clearInterval(neoTimerHandle);
        neoTimerHandle = null;
        neoTimerEndMs = 0;
        syncClockDisplays();
        showSystemAlert('타이머가 종료되었습니다.', '타이머 알림', false);
      }
    }, 250);
    syncClockToggleLabels();
  }

  function toggleQuickStopwatch() {
    if (neoStopwatchHandle) {
      neoStopwatchElapsedMs = getCurrentStopwatchMs();
      clearInterval(neoStopwatchHandle);
      neoStopwatchHandle = null;
      syncClockDisplays();
      return;
    }
    neoStopwatchStartMs = Date.now();
    neoStopwatchHandle = setInterval(() => {
      syncClockDisplays();
    }, 50);
    syncClockToggleLabels();
  }
  function lapQuickStopwatch() {
    const totalMs = getCurrentStopwatchMs();
    if (!neoStopwatchHandle && totalMs === 0) return;
    const prevTotalMs = neoStopwatchLaps.length ? neoStopwatchLaps[0].rawTotalMs : 0;
    const splitMs = Math.max(0, totalMs - prevTotalMs);
    neoStopwatchLaps.unshift({
      rawTotalMs: totalMs,
      split: formatStopwatch(splitMs),
      total: formatStopwatch(totalMs)
    });
    renderStopwatchLaps();
  }
  function resetQuickStopwatch() {
    if (neoStopwatchHandle) { clearInterval(neoStopwatchHandle); neoStopwatchHandle = null; }
    neoStopwatchElapsedMs = 0;
    neoStopwatchStartMs = 0;
    neoStopwatchLaps = [];
    syncClockDisplays();
    renderStopwatchLaps();
  }
  function clearStudyMemo() {
    writeStudyMemo('');
    const memoEl = document.getElementById('neoStudyMemoInput');
    if (memoEl) memoEl.value = '';
    const st = document.getElementById('neoStudyMemoStatus');
    if (st) st.textContent = '초기화됨';
  }

  /* ───── 별도 팝업: 퇴실 체크리스트 & 영수증(PASS) ───── */
  function ensureCheckoutPassModal() {
    if (document.getElementById('neoCheckoutPassModal')) return;
    const md = document.createElement('div');
    md.id = 'neoCheckoutPassModal';
    md.className = 'modal-backdrop';
    md.style.zIndex = '25600';
    md.innerHTML = `
      <div class="modal-card" style="max-width:520px;">
        <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:var(--border-md);padding-bottom:8px;">
          <strong id="neoCheckoutPassTitle">퇴실 체크리스트 &amp; 영수증(PASS)</strong>
          <button type="button" class="btn red sm" onclick="App.closeModal('neoCheckoutPassModal')">닫기</button>
        </div>
        <div id="neoCheckoutWindowNotice" style="background:var(--neo-yellow-soft);border:2px solid var(--black);padding:8px 10px;font-size:0.78rem;font-weight:800;"></div>
        <div class="field">
          <label>퇴실 루틴 체크리스트 &amp; 익명 컨디션 태그</label>
          <div id="neoCheckoutChecks" style="display:grid;grid-template-columns:1fr 1fr;gap:6px;font-size:0.8rem;font-weight:800;">
            ${CHECKOUT_ITEMS.map(it => `<label style="display:flex;gap:6px;align-items:center;"><input type="checkbox" data-chk="${it.key}" />${it.label}</label>`).join('')}
          </div>
          <div id="neoConditionTags" style="margin-top:6px;">
            ${CONDITION_TAGS.map(t => `<span class="neo-tag-chip" data-tag="${t}" onclick="this.classList.toggle('is-active')">${t}</span>`).join('')}
          </div>
          <div class="row-actions" style="margin-top:6px;">
            <button type="button" class="btn yellow sm" onclick="App.saveQuickCheckout()">체크리스트 저장(로컬+서버)</button>
            <span id="neoCheckoutStatus" style="font-size:0.75rem;font-weight:800;"></span>
          </div>
        </div>
        <div class="field">
          <label>영수증형 출입증(PASS)</label>
          <div class="neo-pass-card">
            <div class="neo-pass-header"><span>IMYONG_ROOM PASS</span><span id="neoPassRoom">306·307·308</span></div>
            <pre id="neoPassPre" class="neo-bug-pre" style="max-height:160px;"></pre>
          </div>
          <div class="row-actions" style="justify-content:flex-end;margin-top:6px;">
            <button type="button" class="btn white sm" onclick="App.copyPassReceipt()">영수증 복사</button>
          </div>
        </div>
      </div>`;
    document.body.appendChild(md);
  }

  function openCheckoutPassModal(reservation = null, opts = {}) {
    const manualCheckout = !!(opts && opts.manualCheckout);
    const s = getSession();
    const userObj = (s && s.user) || {};
    const fallbackRes = {
      resId: '',
      roomId: '306',
      date: todayIso(),
      startTime: currentBlockHhmm(),
      endTime: minsToHhmm(toMin(currentBlockHhmm()) + 60),
      userName: userObj.name || userObj.userName || userObj.userId || '스터디원',
      memberCount: 2
    };
    const targetRes = Object.assign({}, fallbackRes, reservation || {});

    if (!isCheckoutPassWindow(targetRes, { manualCheckout })) {
      showSystemAlert(
        '퇴실 체크리스트와 영수증은 이용 시간 시작부터 퇴실 1시간 후 이내 또는 수동 퇴실 시에만 확인할 수 있습니다.',
        '이용 시간 외 안내',
        false
      );
      return false;
    }

    ensureThemeStyles();
    ensureCheckoutPassModal();
    activeCheckoutReservation = targetRes;

    const titleEl = document.getElementById('neoCheckoutPassTitle');
    if (titleEl) {
      titleEl.textContent = manualCheckout
        ? '수동 퇴실 · 체크리스트 & 영수증(PASS)'
        : '퇴실 체크리스트 & 영수증(PASS)';
    }
    const noticeEl = document.getElementById('neoCheckoutWindowNotice');
    if (noticeEl) {
      noticeEl.textContent = manualCheckout
        ? '수동 퇴실 확인 창입니다. 퇴실 항목을 점검하고 영수증을 보관하세요.'
        : `노출 조건 충족 (이용 ${targetRes.date} ${formatTimeRange(targetRes.startTime, targetRes.endTime)}, 퇴실 후 1시간 이내)`;
    }
    const roomEl = document.getElementById('neoPassRoom');
    if (roomEl) roomEl.textContent = `${normalizeRoomId(targetRes.roomId) || '-'}호`;
    const pre = document.getElementById('neoPassPre');
    if (pre) pre.textContent = buildPassReceiptText(targetRes, opts.purposeTag || '모의면접');

    const st = readExtState();
    const saved = st.lastCheckout && st.lastCheckout.checks ? st.lastCheckout.checks : {};
    document.querySelectorAll('#neoCheckoutChecks input[data-chk]').forEach(el => {
      el.checked = !!saved[el.getAttribute('data-chk')];
    });
    const savedTags = st.lastCheckout && Array.isArray(st.lastCheckout.tags) ? st.lastCheckout.tags : [];
    document.querySelectorAll('#neoConditionTags .neo-tag-chip').forEach(el => {
      el.classList.toggle('is-active', savedTags.includes(el.getAttribute('data-tag')));
    });

    const statusEl = document.getElementById('neoCheckoutStatus');
    if (statusEl) statusEl.textContent = '';

    openModal('neoCheckoutPassModal');
    return true;
  }

  async function copyPassReceipt() {
    const pre = document.getElementById('neoPassPre');
    const text = pre ? pre.textContent : '';
    if (!text) return;
    const statusEl = document.getElementById('neoCheckoutStatus');
    const copied = await copyTextWithFallback(text);
    if (copied) {
      if (statusEl) statusEl.textContent = '영수증 복사 완료';
    } else {
      global.prompt('영수증 내용을 복사해 주세요.', text);
    }
  }

  async function saveQuickCheckout() {
    const checks = {};
    document.querySelectorAll('#neoCheckoutChecks input[data-chk]').forEach(el => {
      checks[el.getAttribute('data-chk')] = !!el.checked;
    });
    const tags = Array.from(document.querySelectorAll('#neoConditionTags .neo-tag-chip.is-active'))
      .map(el => el.getAttribute('data-tag'));
    const st = readExtState();
    st.lastCheckout = {
      resId: (activeCheckoutReservation && activeCheckoutReservation.resId) || '',
      date: (activeCheckoutReservation && activeCheckoutReservation.date) || todayIso(),
      checks,
      tags,
      at: new Date().toISOString()
    };
    writeExtState(st);
    const statusEl = document.getElementById('neoCheckoutStatus');
    if (statusEl) statusEl.textContent = '로컬 저장 완료 (서버 전송 중...)';
    try {
      const res = await callApi({
        action: 'submitCheckout',
        resId: (activeCheckoutReservation && activeCheckoutReservation.resId) || '',
        date: (activeCheckoutReservation && activeCheckoutReservation.date) || todayIso(),
        checklist: checks,
        conditionTags: tags
      }, { handleAuthError: false });
      if (statusEl) {
        if (res && res.ok) statusEl.textContent = '서버 저장 완료';
        else if (res && /지원하지 않는 action/.test(String(res.error || ''))) {
          statusEl.textContent = '로컬 저장 완료 (서버 저장 API 미연동)';
        } else {
          statusEl.textContent = '로컬 저장 완료 (서버 미반영)';
        }
      }
    } catch (_) {
      if (statusEl) statusEl.textContent = '로컬 저장 완료 (서버 전송 실패)';
    }
  }

  // 개굴모드 활성 중 복사 시 원문으로 자동 복원
  document.addEventListener('copy', (ev) => {
    if (!kaeruModeEnabled || !ev.clipboardData) return;
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    const container = range.commonAncestorContainer;
    const texts = [];
    const walker = document.createTreeWalker(
      container.nodeType === 1 ? container : (container.parentNode || document.body),
      NodeFilter.SHOW_TEXT
    );
    let node;
    while ((node = walker.nextNode())) {
      if (!range.intersectsNode(node) || isKaeruSkipNode(node)) continue;
      texts.push(kaeruTextNodeOriginals.has(node) ? kaeruTextNodeOriginals.get(node) : node.nodeValue);
    }
    const restored = texts.join('');
    if (restored) {
      ev.clipboardData.setData('text/plain', restored);
      ev.preventDefault();
    }
  });

  safeStorageRemove(localStorage, CONFIG.DEVICE_KEY);
  bindBugTelemetry();
  applyThemeMode(getThemeMode(), true);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ensureThemeToggleButton, { once: true });
  } else {
    ensureThemeToggleButton();
  }
  window.addEventListener('resize', scheduleThemeLayoutSync);
  window.addEventListener('storage', (e) => {
    if (e && e.key === CONFIG.THEME_KEY) {
      const next = normalizeTheme(e.newValue) || readPersistedTheme();
      applyThemeMode(next, false);
    }
  });

  initAutoUpdate();

  global.App = {
    CONFIG, DEFAULT_ALLOCATION_POLICY, TIME_SLOTS, END_SLOTS,
    getAllocationPolicy, setAllocationPolicy, getPolicySummaryText,
    getRulesVersion, sanitizeBugUrl,
    getThemeMode, setThemeMode, toggleThemeMode, applyThemeMode, ensureThemeToggleButton, syncThemeToggleLayout,
    isKaeruMode: () => kaeruModeEnabled, toggleKaeruMode, ensureKaeruToggleButton,
    ensureBugReportButton, openBugReportModal, openFeedbackModal, openBugReportFromAlert, buildBugContextSnapshot, formatBugReportText,
    showToast, buildOrphanGapBannerHtml, showOrphanGapWarning,
    openQuickToolsModal, openFocusClock, closeFocusClock, setQuickTimer, toggleQuickTimer,
    toggleQuickStopwatch, lapQuickStopwatch, resetQuickStopwatch, clearStudyMemo,
    isCheckoutPassWindow, openCheckoutPassModal, copyPassReceipt,
    saveQuickCheckout, simulateRoomConflict, buildPassReceiptText,
    escapeHtml, normalizeRoomId, parseDaysOfWeek, toMin, normalizeEndMin, minsToHhmm,
    formatTimeRange, formatDurationKo, formatQuotaLine,
    todayIso, addDaysIso, getDayOfWeek, nowMinutes, currentBlockHhmm,
    getCurrentAndNextTimeSlots, isReservationEnded, sleep,
    ensureSharedUI, openModal, closeModal, showLoading, hideLoading, showSystemAlert,
    getSession, saveSession, clearSession, isAdminUser,
    getRulesConsentKey, hasAgreedRulesCache, setAgreedRulesCache,
    getOrCreateDeviceToken, collectDeviceFingerprint,
    callApi, fetchOptimalTimeSlots, fetchMyDailyQuota,
    classifyApiError, verifyByPolling, verifyTokenOnServer,
    isMobileEnv, getTargetUrl, getDefaultTargetForEnv, navigateWithGuard,
    enforceMaintenanceFromIndex, guardPage, logout,
    isKoreanHoliday, getAllowedDateRange, isDateWithinAllowedRange,
    getEffectiveBlocks, doesBlockMatchDate, getMatchingBlocks, findBlockReason,
    formatBlockLabel, isFullDayBlocked, getDayBlockSummary,
    parseParticipantIds, isReservationOwner, isMyOrParticipantRes,
    hasUserTimeConflict, getExtendEligibility, canExtendReservation,
    calcPeakMinutesFromAllocation, isSingleRoomPeakRange,
    calcClientOrphanGap, getRecommendedRoomCandidates,
    downloadReservationIcs, openGoogleCalendar, shareReservation,
    getGeoSample,
    isNoticeWithinPeriod, getNoticeStatusInfo, formatNoticePeriodText,
    isStandaloneMode, isIosDevice, initPwaInstall, triggerPwaInstall,
    fetchBoardData
  };
})(window);
