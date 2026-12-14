/**
 * School Dismissal Management System (SDMS) — Frontend Application
 * Hosted on GitHub Pages; communicates with Google Apps Script Web App (Code.gs).
 */

const CONFIG = {
  // Replace with your deployed Google Apps Script Web App URL:
  API_URL: 'https://script.google.com/macros/s/AKfycbwuhV1WDETx0R8-MMFaBiXjEkdDCq_jsGH49ALedQuhP6ALcibfC4i9-g6hCMHdCcWu/exec',
  STAFF_PIN: '2013',
  POLL_INTERVAL_MS: 5500, // 5.5s polling (<50 concurrent clients hit GAS 6s cache)
  DEFAULT_ALERT_THRESHOLD_SECONDS: 600, // 10 minutes
  INITIAL_BUS_SLOTS: 12,
  LONG_PRESS_DURATION_MS: 500,
  LONG_PRESS_MOVE_THRESHOLD_PX: 10,
  STORAGE_AUTH_KEY: 'sdms_auth_expires_at',
  STORAGE_LAYOUT_KEY: 'sdms_layout_override'
};

const STATE = {
  authenticated: false,
  pinBuffer: '',
  layoutMode: 'desktop', // 'desktop' | 'mobile'
  currentScreen: 'start', // 'start' | 'buses' | 'valet-entry' | 'pickup-entry' | 'valet-checkout' | 'pickup-checkout'
  checkoutSubTab: 'primary', // 'primary' | 'left' | 'other'
  alertThresholdSeconds: CONFIG.DEFAULT_ALERT_THRESHOLD_SECONDS,
  students: [],
  activeBuses: [],
  busStatuses: {}, // { [busName]: 'On Deck' | 'Loading Now' | string }
  mruBuses: [],
  busInputSlots: Array(CONFIG.INITIAL_BUS_SLOTS).fill(''),
  busSlotsDirty: false,
  selectedWaitingIds: new Set(),
  selectedCheckoutIds: new Set(),
  searchQueryWaiting: '',
  searchQueryCheckout: '',
  activeModalStudentRow: null,
  suppressWaitingClickRow: null,
  retryQueue: [],
  inFlightMutations: 0,
  mutationVersion: 0,
  lastMutationCompletedAt: 0,
  isFetchingState: false,
  pollIntervalId: null,
  busSyncInFlight: false,
  busSyncPending: null,
  busSyncDebounceTimer: null,
  lastRenderedBusesKey: '',
  isDemoMode: false
};

/* ==========================================================================
   INITIALIZATION & SESSION AUTHENTICATION
   ========================================================================== */
document.addEventListener('DOMContentLoaded', () => {
  initLayoutMode();
  bindPinEvents();
  bindNavigationEvents();
  bindBusEvents();
  bindNameEntryEvents();
  bindCheckoutEvents();
  bindModalEvents();
  bindShareModalEvents();

  if (checkSavedAuthSession()) {
    unlockApp();
  }

  // Live 1-second timer for 10-minute color gradient & modal elapsed counter
  setInterval(tickLiveTimers, 1000);
});

/**
 * Computes the timestamp of the next 1:00 AM local school time.
 */
function getNext1AMTimestamp() {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 1, 0, 0, 0);
  if (now >= next) {
    next.setDate(next.getDate() + 1);
  }
  return next.getTime();
}

function checkSavedAuthSession() {
  try {
    const expiresAt = Number(localStorage.getItem(CONFIG.STORAGE_AUTH_KEY) || 0);
    return expiresAt > Date.now();
  } catch (e) {
    return false;
  }
}

function saveAuthSession() {
  try {
    localStorage.setItem(CONFIG.STORAGE_AUTH_KEY, String(getNext1AMTimestamp()));
  } catch (e) {
    // Ignore storage quota errors
  }
}

function lockStation() {
  try {
    localStorage.removeItem(CONFIG.STORAGE_AUTH_KEY);
  } catch (e) {}
  STATE.authenticated = false;
  STATE.pinBuffer = '';
  updatePinDots();
  document.getElementById('pin-error').textContent = '';
  document.getElementById('share-modal').classList.add('hidden');
  document.getElementById('app-shell').classList.add('hidden');
  document.getElementById('pin-screen').classList.remove('hidden');
}

function bindPinEvents() {
  document.querySelectorAll('.pin-key[data-digit]').forEach((btn) => {
    btn.addEventListener('click', () => handlePinDigit(btn.dataset.digit));
  });

  document.getElementById('pin-clear').addEventListener('click', () => {
    STATE.pinBuffer = '';
    document.getElementById('pin-error').textContent = '';
    updatePinDots();
  });

  document.getElementById('pin-backspace').addEventListener('click', () => {
    STATE.pinBuffer = STATE.pinBuffer.slice(0, -1);
    document.getElementById('pin-error').textContent = '';
    updatePinDots();
  });

  document.addEventListener('keydown', (e) => {
    if (STATE.authenticated) return;
    if (/^[0-9]$/.test(e.key)) {
      e.preventDefault();
      handlePinDigit(e.key);
    } else if (e.key === 'Backspace') {
      e.preventDefault();
      STATE.pinBuffer = STATE.pinBuffer.slice(0, -1);
      updatePinDots();
    } else if (e.key === 'Escape') {
      STATE.pinBuffer = '';
      updatePinDots();
    }
  });
}

function handlePinDigit(digit) {
  if (STATE.pinBuffer.length >= 4) return;
  STATE.pinBuffer += digit;
  document.getElementById('pin-error').textContent = '';
  updatePinDots();

  if (STATE.pinBuffer.length === 4) {
    if (STATE.pinBuffer === CONFIG.STAFF_PIN) {
      saveAuthSession();
      unlockApp();
    } else {
      const card = document.getElementById('pin-card');
      card.classList.remove('shake');
      void card.offsetWidth; // Force reflow to restart animation
      card.classList.add('shake');
      document.getElementById('pin-error').textContent = 'Incorrect PIN. Please try again.';
      STATE.pinBuffer = '';
      setTimeout(updatePinDots, 150);
    }
  }
}

function updatePinDots() {
  const dots = document.querySelectorAll('#pin-dots .pin-dot');
  dots.forEach((dot, idx) => {
    dot.classList.toggle('filled', idx < STATE.pinBuffer.length);
  });
}

function unlockApp() {
  STATE.authenticated = true;
  document.getElementById('pin-screen').classList.add('hidden');
  document.getElementById('app-shell').classList.remove('hidden');

  if (!CONFIG.API_URL || CONFIG.API_URL === 'YOUR_GOOGLE_APPS_SCRIPT_WEB_APP_URL') {
    STATE.isDemoMode = true;
    document.getElementById('demo-banner').classList.remove('hidden');
    loadDemoData();
    renderAll();
  } else {
    fetchLatestState();
  }

  // Start single background polling loop (guard against lock/unlock duplicates)
  if (!STATE.pollIntervalId) {
    STATE.pollIntervalId = setInterval(() => {
      if (!STATE.authenticated || STATE.isDemoMode) return;
      flushRetryQueue();
      fetchLatestState();
    }, CONFIG.POLL_INTERVAL_MS);
  }
}

/* ==========================================================================
   DUAL-MODE RESPONSIVE LAYOUT ENGINE (DESKTOP HORIZONTAL VS MOBILE VERTICAL)
   ========================================================================== */
function initLayoutMode() {
  const savedOverride = sessionStorage.getItem(CONFIG.STORAGE_LAYOUT_KEY);
  if (savedOverride === 'desktop' || savedOverride === 'mobile') {
    setLayoutMode(savedOverride, false);
  } else {
    const autoMode = window.innerWidth >= 900 ? 'desktop' : 'mobile';
    setLayoutMode(autoMode, false);
  }

  document.getElementById('btn-layout-toggle').addEventListener('click', () => {
    const next = STATE.layoutMode === 'desktop' ? 'mobile' : 'desktop';
    setLayoutMode(next, true);
  });
}

function setLayoutMode(mode, persistOverride) {
  STATE.layoutMode = mode;
  document.body.setAttribute('data-layout', mode);
  if (persistOverride) {
    sessionStorage.setItem(CONFIG.STORAGE_LAYOUT_KEY, mode);
  }
  const btn = document.getElementById('btn-layout-toggle');
  btn.textContent = mode === 'desktop' ? 'Desktop Mode ⇄' : 'Mobile Mode ⇄';
  if (STATE.currentScreen === 'buses') {
    renderBusesScreen();
  }
}

/* ==========================================================================
   NAVIGATION & SCREEN ROUTING
   ========================================================================== */
function bindNavigationEvents() {
  document.getElementById('btn-back-start').addEventListener('click', () => {
    navigateTo('start');
  });

  document.getElementById('btn-lock').addEventListener('click', lockStation);

  document.querySelectorAll('.station-card[data-nav]').forEach((card) => {
    card.addEventListener('click', () => navigateTo(card.dataset.nav));
  });
}

function navigateTo(screenId) {
  STATE.currentScreen = screenId;
  STATE.selectedWaitingIds.clear();
  STATE.selectedCheckoutIds.clear();
  STATE.searchQueryWaiting = '';
  STATE.searchQueryCheckout = '';
  STATE.checkoutSubTab = 'primary';

  document.getElementById('ne-search-input').value = '';
  document.getElementById('ne-search-clear').classList.add('hidden');
  document.getElementById('co-search-input').value = '';
  document.getElementById('co-search-clear').classList.add('hidden');

  // Hide all screens
  document.querySelectorAll('.screen').forEach((el) => el.classList.add('hidden'));

  const backBtn = document.getElementById('btn-back-start');
  const titleEl = document.getElementById('header-title');

  if (screenId === 'start') {
    backBtn.classList.add('hidden');
    titleEl.textContent = 'DISMISSAL';
    document.getElementById('screen-start').classList.remove('hidden');
  } else if (screenId === 'buses') {
    backBtn.classList.remove('hidden');
    titleEl.textContent = 'Call Buses';
    STATE.busSlotsDirty = false;
    syncBusSlotsFromState();
    document.getElementById('screen-buses').classList.remove('hidden');
  } else if (screenId === 'valet-entry') {
    backBtn.classList.remove('hidden');
    titleEl.textContent = 'Valet - Name Entry';
    document.getElementById('ne-waiting-title').textContent = 'Students';
    document.getElementById('ne-active-title').textContent = 'Needed at Valet';
    document.getElementById('screen-name-entry').classList.remove('hidden');
  } else if (screenId === 'pickup-entry') {
    backBtn.classList.remove('hidden');
    titleEl.textContent = 'Pickup Door - Name Entry';
    document.getElementById('ne-waiting-title').textContent = 'Students';
    document.getElementById('ne-active-title').textContent = 'Needed at Pick Up Door';
    document.getElementById('screen-name-entry').classList.remove('hidden');
  } else if (screenId === 'valet-checkout') {
    backBtn.classList.remove('hidden');
    titleEl.textContent = 'Needed at Valet - Checkout';
    document.getElementById('screen-checkout').classList.remove('hidden');
  } else if (screenId === 'pickup-checkout') {
    backBtn.classList.remove('hidden');
    titleEl.textContent = 'Needed at Pickup Door - Checkout';
    document.getElementById('screen-checkout').classList.remove('hidden');
  }

  renderAll();
}

/* ==========================================================================
   BACKEND API SYNC, OPTIMISTIC UPDATES & RETRY QUEUE
   ========================================================================== */
function hasPendingLocalChanges() {
  return (
    STATE.inFlightMutations > 0 ||
    STATE.retryQueue.length > 0 ||
    STATE.busSyncInFlight ||
    STATE.busSyncPending !== null ||
    STATE.busSyncDebounceTimer !== null
  );
}

async function fetchLatestState() {
  if (STATE.isFetchingState || hasPendingLocalChanges()) {
    return;
  }

  // Brief cooldown after a completed write so GAS cache never flashes stale state
  if (Date.now() - STATE.lastMutationCompletedAt < 2500) {
    return;
  }

  const requestVersion = STATE.mutationVersion;
  STATE.isFetchingState = true;

  try {
    const url = `${CONFIG.API_URL}?pin=${encodeURIComponent(CONFIG.STAFF_PIN)}&action=state&t=${Date.now()}`;
    const res = await fetch(url, { method: 'GET' });
    const json = await res.json();

    // Discard response if a user mutation occurred while this GET was in flight
    if (requestVersion !== STATE.mutationVersion || hasPendingLocalChanges()) {
      return;
    }

    if (json && json.ok && json.data) {
      applyServerState(json.data, { preserveMruOrder: STATE.currentScreen === 'buses' });
      updateSyncBadge(true);
    } else {
      updateSyncBadge(false);
    }
  } catch (err) {
    if (!hasPendingLocalChanges()) {
      updateSyncBadge(false);
    }
  } finally {
    STATE.isFetchingState = false;
  }
}

function normalizeBusStatus(rawStatus) {
  const val = String(rawStatus || '').trim();
  if (!val) return 'On Deck';
  if (val.toLowerCase() === 'loading now') return 'Loading Now';
  if (val.toLowerCase() === 'on deck') return 'On Deck';
  return val;
}

function getBusStatus(busName) {
  const key = String(busName || '').trim();
  if (!key) return 'On Deck';
  return normalizeBusStatus(STATE.busStatuses[key]);
}

function syncBusStatusesFromServer(rawStatuses, activeBuses) {
  const nextStatuses = {};

  if (Array.isArray(rawStatuses)) {
    activeBuses.forEach((bus, idx) => {
      const key = String(bus || '').trim();
      if (key) {
        nextStatuses[key] = normalizeBusStatus(rawStatuses[idx]);
      }
    });
  } else if (rawStatuses && typeof rawStatuses === 'object') {
    Object.keys(rawStatuses).forEach((busKey) => {
      const key = String(busKey || '').trim();
      if (key) {
        nextStatuses[key] = normalizeBusStatus(rawStatuses[busKey]);
      }
    });
    activeBuses.forEach((bus) => {
      const key = String(bus || '').trim();
      if (key && !nextStatuses[key]) {
        nextStatuses[key] = 'On Deck';
      }
    });
  } else {
    activeBuses.forEach((bus) => {
      const key = String(bus || '').trim();
      if (key) {
        nextStatuses[key] = normalizeBusStatus(STATE.busStatuses[key]);
      }
    });
  }

  STATE.busStatuses = nextStatuses;
}

function applyServerState(data, { preserveMruOrder = false } = {}) {
  STATE.students = Array.isArray(data.students) ? data.students : [];
  STATE.activeBuses = Array.isArray(data.activeBuses) ? data.activeBuses : [];
  syncBusStatusesFromServer(data.busStatuses, STATE.activeBuses);

  const serverMru = Array.isArray(data.mruBuses) ? data.mruBuses : [];
  if (preserveMruOrder && STATE.mruBuses.length > 0) {
    // Keep existing Recent Buses in their current grid positions while on the Buses screen
    // so checkboxes never jump out from under the user's cursor during selection
    const serverSet = new Set(serverMru);
    const kept = STATE.mruBuses.filter((b) => serverSet.has(b));
    const added = serverMru.filter((b) => !kept.includes(b));
    STATE.mruBuses = [...added, ...kept].slice(0, 30);
  } else {
    STATE.mruBuses = serverMru;
  }

  if (data.alertThresholdSeconds) {
    STATE.alertThresholdSeconds = Number(data.alertThresholdSeconds);
  }

  if (!STATE.busSlotsDirty && !STATE.busSyncInFlight && STATE.busSyncPending === null) {
    syncBusSlotsFromState();
  }

  if (STATE.activeModalStudentRow !== null) {
    const openStudent = STATE.students.find((s) => s.rowIndex === STATE.activeModalStudentRow);
    if (openStudent) {
      renderModalContactsList(openStudent);
    }
  }

  renderAll();
}

function updateSyncBadge(isHealthy) {
  const badge = document.getElementById('sync-badge');
  if (!badge) return;
  if (!isHealthy || STATE.retryQueue.length > 0) {
    badge.classList.remove('hidden', 'sync-live');
    badge.classList.add('sync-warn');
    badge.textContent = STATE.retryQueue.length > 0
      ? `Retrying (${STATE.retryQueue.length})...`
      : 'Sync Delay';
  } else {
    badge.classList.add('hidden'); // Stay clean when healthy, only appear on problems
  }
}

async function sendMutation(payload) {
  STATE.mutationVersion++;
  if (STATE.isDemoMode) {
    return;
  }

  const fullPayload = Object.assign({ pin: CONFIG.STAFF_PIN }, payload);
  const sentVersion = STATE.mutationVersion;
  STATE.inFlightMutations++;
  updateSyncBadge(true);

  try {
    const res = await fetch(CONFIG.API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(fullPayload)
    });
    const json = await res.json();
    STATE.inFlightMutations = Math.max(0, STATE.inFlightMutations - 1);
    STATE.lastMutationCompletedAt = Date.now();

    if (json && json.ok) {
      if (json.data && sentVersion === STATE.mutationVersion && !hasPendingLocalChanges()) {
        applyServerState(json.data, { preserveMruOrder: STATE.currentScreen === 'buses' });
      }
      updateSyncBadge(true);
    } else {
      throw new Error((json && json.error) || 'Write failed');
    }
  } catch (err) {
    STATE.inFlightMutations = Math.max(0, STATE.inFlightMutations - 1);
    if (!fullPayload._queuedAt) fullPayload._queuedAt = Date.now();
    if (Date.now() - fullPayload._queuedAt < 20000) {
      STATE.retryQueue.push(fullPayload);
    } else {
      console.warn('Dropped stale mutation after 20s:', fullPayload);
    }
    updateSyncBadge(false);
  }
}

/**
 * Coalesces and serializes 'saveBuses' mutations so rapid checkbox toggles
 * never race out-of-order or overwrite newer selections.
 */
function queueBusSync(cleanedActiveBuses) {
  STATE.mutationVersion++;
  if (STATE.isDemoMode) {
    return;
  }

  STATE.busSyncPending = cleanedActiveBuses.slice();
  updateSyncBadge(true);

  if (STATE.busSyncDebounceTimer) {
    clearTimeout(STATE.busSyncDebounceTimer);
  }

  STATE.busSyncDebounceTimer = setTimeout(() => {
    STATE.busSyncDebounceTimer = null;
    flushBusSyncQueue();
  }, 120);
}

async function flushBusSyncQueue() {
  if (STATE.busSyncInFlight || STATE.busSyncPending === null) {
    return;
  }

  const busesToSave = STATE.busSyncPending;
  STATE.busSyncPending = null;
  STATE.busSyncInFlight = true;
  const sentVersion = STATE.mutationVersion;
  updateSyncBadge(true);

  try {
    const res = await fetch(CONFIG.API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        pin: CONFIG.STAFF_PIN,
        action: 'saveBuses',
        activeBuses: busesToSave
      })
    });
    const json = await res.json();
    STATE.busSyncInFlight = false;
    STATE.lastMutationCompletedAt = Date.now();

    if (json && json.ok) {
      // If more clicks happened while saving, immediately flush the latest snapshot
      if (STATE.busSyncPending !== null) {
        flushBusSyncQueue();
        return;
      }

      if (json.data && sentVersion === STATE.mutationVersion && !hasPendingLocalChanges()) {
        applyServerState(json.data, { preserveMruOrder: STATE.currentScreen === 'buses' });
      }
      updateSyncBadge(true);
    } else {
      throw new Error((json && json.error) || 'Bus save failed');
    }
  } catch (err) {
    STATE.busSyncInFlight = false;
    // Preserve latest bus snapshot if user hasn't already queued a newer one
    if (STATE.busSyncPending === null) {
      STATE.busSyncPending = busesToSave;
    }
    updateSyncBadge(false);
  }
}

function waitForBusSyncIdle(timeoutMs = 5000) {
  return new Promise((resolve) => {
    const start = Date.now();
    const check = () => {
      if (!STATE.busSyncInFlight || Date.now() - start >= timeoutMs) {
        resolve();
      } else {
        setTimeout(check, 50);
      }
    };
    check();
  });
}

async function flushRetryQueue() {
  if (STATE.busSyncPending !== null && !STATE.busSyncInFlight && !STATE.busSyncDebounceTimer) {
    flushBusSyncQueue();
  }

  STATE.retryQueue = STATE.retryQueue.filter((p) => !p._queuedAt || Date.now() - p._queuedAt < 20000);
  if (STATE.retryQueue.length === 0 || STATE.inFlightMutations > 0) return;

  const nextPayload = STATE.retryQueue.shift();
  updateSyncBadge(false);
  await sendMutation(nextPayload);
}

/* ==========================================================================
   SCREEN 2: CALL BUSES LOGIC
   ========================================================================== */
function syncBusSlotsFromState() {
  const count = Math.max(CONFIG.INITIAL_BUS_SLOTS, STATE.activeBuses.length + 2);
  const slots = Array(count).fill('');
  STATE.activeBuses.forEach((bus, idx) => {
    slots[idx] = bus;
  });
  STATE.busInputSlots = slots;
}

function bindBusEvents() {
  document.getElementById('btn-add-bus-slot').addEventListener('click', () => {
    STATE.busSlotsDirty = true;
    STATE.busInputSlots.push('');
    renderBusesScreen(true);
  });

  document.getElementById('btn-clear-all-buses').addEventListener('click', () => {
    STATE.busSlotsDirty = false;
    STATE.busInputSlots = Array(CONFIG.INITIAL_BUS_SLOTS).fill('');
    commitBusSlots({ reorderMru: false });
  });

  document.getElementById('btn-save-buses').addEventListener('click', () => {
    STATE.busSlotsDirty = false;
    commitBusSlots({ reorderMru: true });
  });
}

function commitBusSlots({ reorderMru = false } = {}) {
  const cleaned = STATE.busInputSlots.map((s) => s.trim()).filter(Boolean);
  STATE.activeBuses = cleaned;

  // Preserve existing Column C statuses for buses still active; default new buses to 'On Deck'
  const nextStatuses = {};
  cleaned.forEach((bus) => {
    nextStatuses[bus] = normalizeBusStatus(STATE.busStatuses[bus]);
  });
  STATE.busStatuses = nextStatuses;

  if (reorderMru) {
    // When explicitly saving typed buses, prepend any new or saved entries to MRU
    const nextMru = [];
    cleaned.forEach((b) => {
      if (!nextMru.includes(b)) nextMru.push(b);
    });
    STATE.mruBuses.forEach((b) => {
      if (nextMru.length < 30 && !nextMru.includes(b)) nextMru.push(b);
    });
    STATE.mruBuses = nextMru.slice(0, 30);
  } else {
    // Keep existing Recent Buses stable in place; only add genuinely new items if any
    const missing = cleaned.filter((b) => !STATE.mruBuses.includes(b));
    if (missing.length > 0) {
      STATE.mruBuses = [...missing, ...STATE.mruBuses].slice(0, 30);
    }
  }

  syncBusSlotsFromState();
  renderAll({ forceBusesRender: true });
  queueBusSync(cleaned);
}

async function toggleBusStatus(busName) {
  const trimmed = String(busName || '').trim();
  if (!trimmed) return;

  const currentStatus = getBusStatus(trimmed);
  const nextStatus = currentStatus === 'Loading Now' ? 'On Deck' : 'Loading Now';

  // Bump mutationVersion immediately so any in-flight poll or saveBuses response
  // does not overwrite this optimistic toggle
  STATE.mutationVersion++;
  STATE.busStatuses[trimmed] = nextStatus;
  renderBusesScreen(true);

  if (STATE.isDemoMode) {
    return;
  }

  // Ensure any debounced/pending bus list write finishes first so the bus exists in Col A
  if (STATE.busSyncDebounceTimer) {
    clearTimeout(STATE.busSyncDebounceTimer);
    STATE.busSyncDebounceTimer = null;
  }
  if (STATE.busSyncPending !== null && !STATE.busSyncInFlight) {
    await flushBusSyncQueue();
  } else if (STATE.busSyncInFlight) {
    await waitForBusSyncIdle();
  }

  sendMutation({
    action: 'updateBusStatus',
    busName: trimmed, // Changed 'bus' to 'busName'
    status: nextStatus
  });
}

function renderBusesScreen(force = false) {
  const slotsContainer = document.getElementById('bus-slots-container');
  const mruContainer = document.getElementById('bus-mru-list');

  // Avoid disrupting active typing inside a bus slot during background polling
  if (!force && slotsContainer.contains(document.activeElement)) {
    return;
  }

  const renderKey = JSON.stringify({
    layout: STATE.layoutMode,
    slots: STATE.busInputSlots,
    statuses: STATE.busStatuses,
    mru: STATE.mruBuses
  });

  if (!force && renderKey === STATE.lastRenderedBusesKey) {
    return;
  }
  STATE.lastRenderedBusesKey = renderKey;

  const prevSlotsScroll = slotsContainer.scrollTop;
  const prevMruScroll = mruContainer.scrollTop;

  slotsContainer.style.setProperty('--slot-count', Math.max(1, STATE.busInputSlots.length));
  slotsContainer.innerHTML = '';

  STATE.busInputSlots.forEach((val, idx) => {
    const group = document.createElement('div');
    group.className = 'bus-slot-group';

    const row = document.createElement('div');
    row.className = 'bus-slot-row';

    const num = document.createElement('span');
    num.className = 'bus-slot-num';
    num.textContent = `${idx + 1}.`;

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'bus-slot-input';
    input.value = val;
    input.placeholder = 'Enter bus # or note (e.g., 74-GYM)...';

    input.addEventListener('input', (e) => {
      STATE.busSlotsDirty = true;
      STATE.busInputSlots[idx] = e.target.value;
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        STATE.busSlotsDirty = false;
        commitBusSlots({ reorderMru: true });
      }
    });

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'btn-slot-clear';
    clearBtn.textContent = '×';
    clearBtn.title = 'Remove this bus';
    clearBtn.addEventListener('click', () => {
      STATE.busInputSlots.splice(idx, 1);
      STATE.busInputSlots.push('');
      STATE.busSlotsDirty = false;
      commitBusSlots({ reorderMru: false });
    });

    row.append(num, input, clearBtn);
    group.appendChild(row);

    // Attach Column C status toggle switch to the right-hand side of populated bus slots
    const trimmedVal = val.trim();
    if (trimmedVal) {
      const status = getBusStatus(trimmedVal);
      const isLoadingNow = status === 'Loading Now';

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = `bus-status-toggle ${isLoadingNow ? 'is-loading loading-now' : 'on-deck'}`;
      toggleBtn.setAttribute('role', 'switch');
      toggleBtn.setAttribute('aria-checked', String(isLoadingNow));
      toggleBtn.setAttribute('aria-pressed', String(isLoadingNow));
      toggleBtn.dataset.status = status;
      toggleBtn.textContent = status;
      toggleBtn.title = isLoadingNow
        ? 'Currently Loading Now — click to switch back to On Deck'
        : `Currently ${status} — click to switch to Loading Now`;

      toggleBtn.addEventListener('click', () => {
        const currentBusName = (STATE.busInputSlots[idx] || '').trim();
        if (!currentBusName) return;

        if (STATE.busSlotsDirty) {
          STATE.busSlotsDirty = false;
          commitBusSlots({ reorderMru: true });
        }

        toggleBusStatus(currentBusName);
      });

      group.appendChild(toggleBtn);
    }

    slotsContainer.appendChild(group);
  });

  // Render Recent Buses/Transportation Checklist (Column B)
  const mruRowCount = Math.max(1, Math.ceil(STATE.mruBuses.length / 2));
  mruContainer.style.setProperty('--mru-rows', mruRowCount);
  mruContainer.innerHTML = '';

  if (STATE.mruBuses.length === 0) {
    mruContainer.innerHTML = '<div class="empty-state">No recent buses yet. Type a bus above and save to build your recent list.</div>';
    slotsContainer.scrollTop = prevSlotsScroll;
    return;
  }

  const activeSet = new Set(STATE.busInputSlots.map((s) => s.trim()).filter(Boolean));

  STATE.mruBuses.forEach((busStr) => {
    const isChecked = activeSet.has(busStr);
    const label = document.createElement('label');
    label.className = `mru-item ${isChecked ? 'checked' : ''}`;
    label.title = busStr;

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = isChecked;

    checkbox.addEventListener('change', () => {
      if (checkbox.checked) {
        const emptyIdx = STATE.busInputSlots.findIndex((s) => s.trim() === '');
        if (emptyIdx !== -1) {
          STATE.busInputSlots[emptyIdx] = busStr;
        } else {
          STATE.busInputSlots.push(busStr);
        }
      } else {
        STATE.busInputSlots = STATE.busInputSlots.filter((s) => s.trim() !== busStr);
        while (STATE.busInputSlots.length < CONFIG.INITIAL_BUS_SLOTS) {
          STATE.busInputSlots.push('');
        }
      }
      STATE.busSlotsDirty = false;
      commitBusSlots({ reorderMru: false });
    });

    const textSpan = document.createElement('span');
    textSpan.className = 'mru-label';
    textSpan.textContent = busStr;

    label.append(checkbox, textSpan);
    mruContainer.appendChild(label);
  });

  slotsContainer.scrollTop = prevSlotsScroll;
  mruContainer.scrollTop = prevMruScroll;
}

/* ==========================================================================
   SCREENS 3 & 4: NAME ENTRY (VALET & PICKUP DOOR)
   ========================================================================== */
function bindNameEntryEvents() {
  const searchInput = document.getElementById('ne-search-input');
  const clearBtn = document.getElementById('ne-search-clear');
  const submitBtn = document.getElementById('ne-submit-btn');

  searchInput.addEventListener('input', (e) => {
    STATE.searchQueryWaiting = e.target.value;
    clearBtn.classList.toggle('hidden', !STATE.searchQueryWaiting);
    renderNameEntryScreen();
  });

  clearBtn.addEventListener('click', () => {
    STATE.searchQueryWaiting = '';
    searchInput.value = '';
    clearBtn.classList.add('hidden');
    searchInput.focus();
    renderNameEntryScreen();
  });

  submitBtn.addEventListener('click', () => {
    if (STATE.selectedWaitingIds.size === 0) return;

    const targetStatus = STATE.currentScreen === 'valet-entry'
      ? 'Needed at Valet'
      : 'Needed at Pick Up Door';

    const nowIso = getLocalIsoTimestamp();
    const updates = [];

    STATE.students.forEach((st) => {
      if (STATE.selectedWaitingIds.has(st.rowIndex)) {
        st.status = targetStatus;
        st.time = nowIso;
        updates.push({ rowIndex: st.rowIndex, status: targetStatus, time: nowIso });
      }
    });

    STATE.selectedWaitingIds.clear();
    STATE.searchQueryWaiting = '';
    searchInput.value = '';
    clearBtn.classList.add('hidden');

    renderAll();
    sendMutation({ action: 'updateStudents', updates });
  });

  const waitingGrid = document.getElementById('ne-waiting-grid');
  let longPressTimer = null;
  let longPressPointerId = null;
  let longPressStartX = 0;
  let longPressStartY = 0;

  const cancelLongPress = () => {
    if (longPressTimer !== null) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
    longPressPointerId = null;
  };

  waitingGrid.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const btn = e.target.closest('.student-btn[data-row-index]');
    if (!btn) return;

    cancelLongPress();
    STATE.suppressWaitingClickRow = null;

    const rowIndex = Number(btn.dataset.rowIndex);
    longPressPointerId = e.pointerId;
    longPressStartX = e.clientX;
    longPressStartY = e.clientY;

    longPressTimer = setTimeout(() => {
      longPressTimer = null;
      longPressPointerId = null;
      STATE.suppressWaitingClickRow = rowIndex;
      if (navigator.vibrate) {
        navigator.vibrate(20);
      }
      openStudentDetailModal(rowIndex);
    }, CONFIG.LONG_PRESS_DURATION_MS);
  });

  window.addEventListener('pointermove', (e) => {
    if (longPressTimer === null || e.pointerId !== longPressPointerId) return;
    const dist = Math.hypot(e.clientX - longPressStartX, e.clientY - longPressStartY);
    if (dist > CONFIG.LONG_PRESS_MOVE_THRESHOLD_PX) {
      cancelLongPress();
    }
  });

  window.addEventListener('pointerup', (e) => {
    if (e.pointerId === longPressPointerId) {
      cancelLongPress();
    }
  });

  window.addEventListener('pointercancel', (e) => {
    if (e.pointerId === longPressPointerId) {
      cancelLongPress();
    }
  });

  waitingGrid.addEventListener('scroll', cancelLongPress, { passive: true });

  waitingGrid.addEventListener('contextmenu', (e) => {
    if (e.target.closest('.student-btn[data-row-index]')) {
      e.preventDefault();
    }
  });

  waitingGrid.addEventListener('click', (e) => {
    const btn = e.target.closest('.student-btn[data-row-index]');
    if (!btn) return;

    const rowIndex = Number(btn.dataset.rowIndex);
    if (STATE.suppressWaitingClickRow === rowIndex) {
      STATE.suppressWaitingClickRow = null;
      e.preventDefault();
      return;
    }

    if (STATE.selectedWaitingIds.has(rowIndex)) {
      STATE.selectedWaitingIds.delete(rowIndex);
    } else {
      STATE.selectedWaitingIds.add(rowIndex);
    }
    renderNameEntryScreen();
  });
}

function renderNameEntryScreen() {
  const isValet = STATE.currentScreen === 'valet-entry';
  const targetStatus = isValet ? 'Needed at Valet' : 'Needed at Pick Up Door';
  const otherNeededStatus = isValet ? 'Needed at Pick Up Door' : 'Needed at Valet';

  // Include targetStatus in eligible IDs so selection pruning preserves all 4 Zone A groups
  const eligibleIds = new Set(
    STATE.students
      .filter(
        (st) =>
          st.status === 'waiting' ||
          st.status === targetStatus ||
          st.status === otherNeededStatus ||
          st.status === 'Left the Building'
      )
      .map((st) => st.rowIndex)
  );
  STATE.selectedWaitingIds.forEach((id) => {
    if (!eligibleIds.has(id)) {
      STATE.selectedWaitingIds.delete(id);
    }
  });

  const query = STATE.searchQueryWaiting.trim().toLowerCase();
  const matchesQuery = (st) => {
    if (!query) return true;
    return (
      st.first.toLowerCase().includes(query) ||
      st.last.toLowerCase().includes(query)
    );
  };

  // Group 1 (Top, no header): 'waiting'
  const waitingStudents = STATE.students
    .filter((st) => st.status === 'waiting' && matchesQuery(st))
    .sort(compareStudentsByLastThenFirst);

  // Group 2 (Below waiting): Current Exit Queue ("Needed at Valet" or "Needed at Pick Up Door")
  const targetNeededStudents = STATE.students
    .filter((st) => st.status === targetStatus && matchesQuery(st))
    .sort(compareStudentsByLastThenFirst);

  // Group 3 (Below current exit queue): Opposite Exit Queue
  const otherNeededStudents = STATE.students
    .filter((st) => st.status === otherNeededStatus && matchesQuery(st))
    .sort(compareStudentsByLastThenFirst);

  // Group 4 (Bottom): 'Left the Building'
  const leftStudents = STATE.students
    .filter((st) => st.status === 'Left the Building' && matchesQuery(st))
    .sort(compareStudentsByLastThenFirst);

  const totalShown =
    waitingStudents.length +
    targetNeededStudents.length +
    otherNeededStudents.length +
    leftStudents.length;

  document.getElementById('ne-waiting-count').textContent = totalShown;
  document.getElementById('ne-selected-count').textContent = STATE.selectedWaitingIds.size;
  document.getElementById('ne-submit-btn').disabled = STATE.selectedWaitingIds.size === 0;

  const waitingGrid = document.getElementById('ne-waiting-grid');
  waitingGrid.innerHTML = '';

  const appendStudentGroup = (
    students,
    { headingText = '', extraBaseClass = '', useElapsedGradient = false } = {}
  ) => {
    if (students.length === 0) return;

    if (headingText) {
      const headerEl = document.createElement('div');
      headerEl.className = 'ne-group-header';
      headerEl.textContent = headingText;
      waitingGrid.appendChild(headerEl);
    }

    students.forEach((st) => {
      const isSelected = STATE.selectedWaitingIds.has(st.rowIndex);
      const classes = [
        extraBaseClass,
        useElapsedGradient ? 'active-gradient-btn' : '',
        isSelected ? 'selected' : ''
      ]
        .filter(Boolean)
        .join(' ');
      const btn = createStudentButtonElement(st, { extraClass: classes });
      btn.dataset.rowIndex = st.rowIndex;

      if (useElapsedGradient) {
        applyGradientStyleToButton(btn, st.time);
      }

      waitingGrid.appendChild(btn);
    });
  };

  if (totalShown === 0) {
    waitingGrid.innerHTML = '<div class="empty-state">No students match your search.</div>';
  } else {
    appendStudentGroup(waitingStudents);
    appendStudentGroup(targetNeededStudents, {
      headingText: targetStatus,
      extraBaseClass: 'ne-target-needed',
      useElapsedGradient: true
    });
    appendStudentGroup(otherNeededStudents, {
      headingText: otherNeededStatus,
      extraBaseClass: 'ne-other-needed',
      useElapsedGradient: true
    });
    appendStudentGroup(leftStudents, {
      headingText: 'Left the Building',
      extraBaseClass: 'ne-left-building'
    });
  }

  // Zone B: Active Queue Monitor (10-minute color gradient only; no timer counter on buttons)
  const activeStudents = STATE.students
    .filter((st) => st.status === targetStatus)
    .sort(compareStudentsByLastThenFirst);

  document.getElementById('ne-active-count').textContent = activeStudents.length;

  const activeGrid = document.getElementById('ne-active-grid');
  activeGrid.innerHTML = '';

  if (activeStudents.length === 0) {
    activeGrid.innerHTML = `<div class="empty-state">No students currently in "${targetStatus}".</div>`;
  } else {
    activeStudents.forEach((st) => {
      const btn = createStudentButtonElement(st, {
        extraClass: 'active-gradient-btn'
      });
      btn.dataset.rowIndex = st.rowIndex;
      applyGradientStyleToButton(btn, st.time);

      btn.addEventListener('click', () => openStudentDetailModal(st.rowIndex));
      activeGrid.appendChild(btn);
    });
  }
}

/* ==========================================================================
   SCREENS 5 & 6: CHECKOUT SCREENS (VALET & PICKUP DOOR)
   ========================================================================== */
function bindCheckoutEvents() {
  document.getElementById('co-tab-primary').addEventListener('click', () => {
    STATE.checkoutSubTab = 'primary';
    STATE.selectedCheckoutIds.clear();
    renderCheckoutScreen();
  });

  document.getElementById('co-tab-left').addEventListener('click', () => {
    STATE.checkoutSubTab = 'left';
    STATE.selectedCheckoutIds.clear();
    renderCheckoutScreen();
  });

  document.getElementById('co-tab-other').addEventListener('click', () => {
    STATE.checkoutSubTab = 'other';
    STATE.selectedCheckoutIds.clear();
    renderCheckoutScreen();
  });

  const coSearch = document.getElementById('co-search-input');
  const coClear = document.getElementById('co-search-clear');

  coSearch.addEventListener('input', (e) => {
    STATE.searchQueryCheckout = e.target.value;
    coClear.classList.toggle('hidden', !STATE.searchQueryCheckout);
    renderCheckoutScreen();
  });

  coClear.addEventListener('click', () => {
    STATE.searchQueryCheckout = '';
    coSearch.value = '';
    coClear.classList.add('hidden');
    coSearch.focus();
    renderCheckoutScreen();
  });

  // 'Mark as Gone' Batch Action — Immediate write with NO confirmation prompt
  document.getElementById('btn-mark-gone').addEventListener('click', () => {
    if (STATE.selectedCheckoutIds.size === 0) return;

    const nowIso = getLocalIsoTimestamp();
    const updates = [];

    STATE.students.forEach((st) => {
      if (STATE.selectedCheckoutIds.has(st.rowIndex)) {
        st.status = 'Left the Building';
        st.time = nowIso;
        updates.push({ rowIndex: st.rowIndex, status: 'Left the Building', time: nowIso });
      }
    });

    STATE.selectedCheckoutIds.clear();
    renderAll();
    sendMutation({ action: 'updateStudents', updates });
  });

  // Restore Selected Students from 'Left the Building' Recall View
  document.getElementById('btn-restore-selected').addEventListener('click', () => {
    if (STATE.selectedCheckoutIds.size === 0) return;

    const restoreStatus = STATE.currentScreen === 'valet-checkout'
      ? 'Needed at Valet'
      : 'Needed at Pick Up Door';
    const nowIso = getLocalIsoTimestamp();
    const updates = [];

    STATE.students.forEach((st) => {
      if (STATE.selectedCheckoutIds.has(st.rowIndex)) {
        st.status = restoreStatus;
        st.time = nowIso;
        updates.push({ rowIndex: st.rowIndex, status: restoreStatus, time: nowIso });
      }
    });

    STATE.selectedCheckoutIds.clear();
    renderAll();
    sendMutation({ action: 'updateStudents', updates });
  });
}

function renderCheckoutScreen() {
  const isValet = STATE.currentScreen === 'valet-checkout';
  const primaryStatus = isValet ? 'Needed at Valet' : 'Needed at Pick Up Door';
  const otherStatus = isValet ? 'Needed at Pick Up Door' : 'Needed at Valet';

  const primaryList = STATE.students.filter((s) => s.status === primaryStatus);
  const leftList = STATE.students.filter((s) => s.status === 'Left the Building');
  const otherList = STATE.students.filter((s) => s.status === otherStatus);

  // Update Sub-Navigation Tab Labels & Active States
  const tabPrimary = document.getElementById('co-tab-primary');
  const tabLeft = document.getElementById('co-tab-left');
  const tabOther = document.getElementById('co-tab-other');

  tabPrimary.textContent = `${primaryStatus} (${primaryList.length})`;
  tabLeft.textContent = `Left the Building (${leftList.length})`;
  tabOther.textContent = `${otherStatus} (${otherList.length})`;

  tabPrimary.classList.toggle('active', STATE.checkoutSubTab === 'primary');
  tabLeft.classList.toggle('active', STATE.checkoutSubTab === 'left');
  tabOther.classList.toggle('active', STATE.checkoutSubTab === 'other');

  const isReadOnly = STATE.checkoutSubTab === 'other';
  document.getElementById('co-readonly-banner').classList.toggle('hidden', !isReadOnly);
  document.getElementById('co-action-bar').classList.toggle('hidden', isReadOnly);

  const btnMarkGone = document.getElementById('btn-mark-gone');
  const btnRestore = document.getElementById('btn-restore-selected');

  if (STATE.checkoutSubTab === 'primary') {
    btnMarkGone.classList.remove('hidden');
    btnRestore.classList.add('hidden');
    btnMarkGone.disabled = STATE.selectedCheckoutIds.size === 0;
    btnMarkGone.textContent = `Mark as Gone (${STATE.selectedCheckoutIds.size} Selected)`;
  } else if (STATE.checkoutSubTab === 'left') {
    btnMarkGone.classList.add('hidden');
    btnRestore.classList.remove('hidden');
    btnRestore.disabled = STATE.selectedCheckoutIds.size === 0;
    btnRestore.textContent = `Restore to ${primaryStatus} (${STATE.selectedCheckoutIds.size} Selected)`;
  }

  // Filter & sort current sub-view list:
  // 'Left the Building' -> Most recently marked at top; others -> A->Z by First Name
  let sourceList = primaryList;
  if (STATE.checkoutSubTab === 'left') sourceList = leftList;
  if (STATE.checkoutSubTab === 'other') sourceList = otherList;

  const sortComparator = STATE.checkoutSubTab === 'left'
    ? compareStudentsByMostRecent
    : compareStudentsByFirstThenLast;

  const query = STATE.searchQueryCheckout.trim().toLowerCase();
  const filteredList = sourceList
    .filter((st) => {
      if (!query) return true;
      return st.first.toLowerCase().includes(query) || st.last.toLowerCase().includes(query);
    })
    .sort(sortComparator);

  const grid = document.getElementById('co-grid');
  grid.innerHTML = '';

  if (filteredList.length === 0) {
    grid.innerHTML = '<div class="empty-state">No students in this view.</div>';
    return;
  }

  filteredList.forEach((st) => {
    const isSelected = STATE.selectedCheckoutIds.has(st.rowIndex);
    let extraClass = 'co-primary';
    if (STATE.checkoutSubTab === 'left') extraClass = 'co-left';
    if (isReadOnly) extraClass = 'readonly-card';
    if (!isReadOnly && isSelected) extraClass += ' selected';

    const btn = createStudentButtonElement(st, {
      extraClass,
      isReadOnly
    });

    if (!isReadOnly) {
      btn.addEventListener('click', () => {
        if (STATE.selectedCheckoutIds.has(st.rowIndex)) {
          STATE.selectedCheckoutIds.delete(st.rowIndex);
        } else {
          STATE.selectedCheckoutIds.add(st.rowIndex);
        }
        renderCheckoutScreen();
      });
    }

    grid.appendChild(btn);
  });
}

/* ==========================================================================
   STUDENT DETAIL MODAL POPUP (ZONE B)
   ========================================================================== */
function bindModalEvents() {
  document.getElementById('modal-btn-close').addEventListener('click', closeStudentDetailModal);

  const studentModal = document.getElementById('student-modal');
  let modalBackdropPointerDown = false;

  studentModal.addEventListener('pointerdown', (e) => {
    modalBackdropPointerDown = e.target.id === 'student-modal';
  });

  studentModal.addEventListener('click', (e) => {
    if (e.target.id === 'student-modal' && modalBackdropPointerDown) {
      closeStudentDetailModal();
    }
    modalBackdropPointerDown = false;
  });

  // Toggle Add Contact inline form
  const addContactBtn = document.getElementById('modal-btn-add-contact');
  const addContactForm = document.getElementById('add-contact-form');
  const firstInput = document.getElementById('add-contact-first');
  const lastInput = document.getElementById('add-contact-last');
  const cancelContactBtn = document.getElementById('add-contact-cancel');
  const errorEl = document.getElementById('add-contact-error');

  addContactBtn.addEventListener('click', () => {
    errorEl.classList.add('hidden');
    errorEl.textContent = '';
    addContactForm.classList.remove('hidden');
    addContactBtn.classList.add('hidden');
    firstInput.focus();
  });

  cancelContactBtn.addEventListener('click', () => {
    resetAddContactForm();
  });

  addContactForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const st = STATE.students.find((s) => s.rowIndex === STATE.activeModalStudentRow);
    if (!st) return;

    const firstName = firstInput.value.trim();
    const lastName = lastInput.value.trim();

    if (!firstName || !lastName) {
      errorEl.textContent = 'Please enter both a first and last name.';
      errorEl.classList.remove('hidden');
      if (!firstName) {
        firstInput.focus();
      } else {
        lastInput.focus();
      }
      return;
    }

    const fullName = `${firstName} ${lastName}`;
    if (!Array.isArray(st.contacts)) {
      st.contacts = [];
    }
    st.contacts.push(fullName);

    renderModalContactsList(st);
    resetAddContactForm();

    sendMutation({
      action: 'addContact',
      rowIndex: st.rowIndex,
      firstName,
      lastName
    });
  });

  // Action 2: Remove from List -> reverts status to 'waiting', clears Column F timestamp
  document.getElementById('modal-btn-remove').addEventListener('click', () => {
    const st = STATE.students.find((s) => s.rowIndex === STATE.activeModalStudentRow);
    closeStudentDetailModal();
    if (!st) return;

    st.status = 'waiting';
    st.time = '';
    renderAll();
    sendMutation({
      action: 'updateStudents',
      updates: [{ rowIndex: st.rowIndex, status: 'waiting', time: '' }]
    });
  });

  // Action 3: Left the Building -> immediate update (no confirmation)
  document.getElementById('modal-btn-left').addEventListener('click', () => {
    const st = STATE.students.find((s) => s.rowIndex === STATE.activeModalStudentRow);
    closeStudentDetailModal();
    if (!st) return;

    const nowIso = getLocalIsoTimestamp();

    st.status = 'Left the Building';
    st.time = nowIso;
    renderAll();
    sendMutation({
      action: 'updateStudents',
      updates: [{ rowIndex: st.rowIndex, status: 'Left the Building', time: nowIso }]
    });
  });
}

function resetAddContactForm() {
  const addContactBtn = document.getElementById('modal-btn-add-contact');
  const addContactForm = document.getElementById('add-contact-form');
  const firstInput = document.getElementById('add-contact-first');
  const lastInput = document.getElementById('add-contact-last');
  const errorEl = document.getElementById('add-contact-error');

  firstInput.value = '';
  lastInput.value = '';
  errorEl.textContent = '';
  errorEl.classList.add('hidden');
  addContactForm.classList.add('hidden');
  addContactBtn.classList.remove('hidden');
}

function renderModalContactsList(st) {
  const contactsUl = document.getElementById('modal-contacts-list');
  contactsUl.innerHTML = '';
  if (st.contacts && st.contacts.length > 0) {
    st.contacts.forEach((c) => {
      const li = document.createElement('li');
      li.textContent = c;
      contactsUl.appendChild(li);
    });
  } else {
    const li = document.createElement('li');
    li.textContent = 'No authorized contacts listed';
    li.style.color = '#64748b';
    contactsUl.appendChild(li);
  }
}

function openStudentDetailModal(rowIndex) {
  const st = STATE.students.find((s) => s.rowIndex === rowIndex);
  if (!st) return;

  STATE.activeModalStudentRow = rowIndex;
  resetAddContactForm();

  document.getElementById('modal-student-name').textContent = `${st.first} ${st.last}`;
  document.getElementById('modal-student-grade').textContent = `Grade ${st.grade || '—'}`;

  // Parse Column C ('<Teacher> - <Ext>')
  const classParts = st.classInfo.split(' - ');
  document.getElementById('modal-teacher').textContent = classParts[0] || '—';
  document.getElementById('modal-ext').textContent = classParts[1] || '—';
  document.getElementById('modal-bus').textContent = st.mode ? `Bus ${st.mode}` : 'None';
  document.getElementById('modal-location').textContent = normalizeStudentLocation(st.location) || '—';

  renderModalContactsList(st);

  updateModalElapsedText(st);
  document.getElementById('student-modal').classList.remove('hidden');
}

function closeStudentDetailModal() {
  STATE.activeModalStudentRow = null;
  STATE.suppressWaitingClickRow = null;
  resetAddContactForm();
  document.getElementById('student-modal').classList.add('hidden');
}

function updateModalElapsedText(st) {
  const secs = getElapsedSeconds(st.time);
  document.getElementById('modal-elapsed').textContent = `Elapsed Wait: ${formatMMSS(secs)}`;
}

/* ==========================================================================
   SHARE APP QR CODE MODAL
   ========================================================================== */
function bindShareModalEvents() {
  const shareBtn = document.getElementById('btn-share-app');
  const shareModal = document.getElementById('share-modal');
  const closeBtn = document.getElementById('share-modal-close');

  const closeShareModal = () => shareModal.classList.add('hidden');

  shareBtn.addEventListener('click', () => {
    shareModal.classList.remove('hidden');
  });

  closeBtn.addEventListener('click', closeShareModal);

  shareModal.addEventListener('click', (e) => {
    if (e.target === shareModal) closeShareModal();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !shareModal.classList.contains('hidden')) {
      closeShareModal();
    }
  });
}

/* ==========================================================================
   SHARED UI HELPERS & CONTINUOUS 10-MINUTE COLOR GRADIENT ENGINE
   ========================================================================== */
function normalizeStudentLocation(rawLocation) {
  const val = String(rawLocation || '').trim().toLowerCase();
  if (val === 'on the way') return 'On the Way';
  if (val === 'bus') return 'Bus';
  if (val === 'aftercare') return 'Aftercare';
  if (val === 'absent') return 'Absent';
  if (val === 'safety patrol') return 'Safety Patrol';
  return '';
}

function isNeededAtStatus(status) {
  return /^needed at\b/i.test(String(status || '').trim());
}

function createStudentButtonElement(student, { extraClass = '', isReadOnly = false } = {}) {
  const btn = document.createElement(isReadOnly ? 'div' : 'button');
  if (!isReadOnly) btn.type = 'button';
  btn.className = `student-btn ${extraClass}`.trim();

  const namesWrap = document.createElement('div');
  namesWrap.className = 'student-btn-names';

  // Top-Left: Column B ('last') in BOLD BLACK text
  const lastEl = document.createElement('span');
  lastEl.className = 'student-last';
  lastEl.textContent = student.last;

  // Bottom-Left: Column A ('first') in WHITE text
  const firstEl = document.createElement('span');
  firstEl.className = 'student-first';
  firstEl.textContent = student.first;

  namesWrap.append(lastEl, firstEl);

  // Right Side: Column E ('grade') small pill/badge
  const rightMeta = document.createElement('div');
  rightMeta.className = 'student-right-meta';

  const gradeBadge = document.createElement('span');
  gradeBadge.className = 'grade-badge';
  gradeBadge.textContent = student.grade || '—';
  rightMeta.appendChild(gradeBadge);

  btn.append(namesWrap, rightMeta);

  // Column M ('location') visual indicators for students with a 'Needed At' status
  if (isNeededAtStatus(student.status)) {
    const loc = normalizeStudentLocation(student.location);
    if (loc === 'On the Way') {
      btn.classList.add('location-on-the-way');
      btn.title = 'Location: On the Way';
    } else if (loc === 'Bus' || loc === 'Aftercare' || loc === 'Absent' || loc === 'Safety Patrol') {
      btn.classList.add('location-flash-alert');
      btn.title = `Location: ${loc}`;
      const flashOverlay = document.createElement('span');
      flashOverlay.className = 'location-flash-overlay';
      flashOverlay.setAttribute('aria-hidden', 'true');
      flashOverlay.textContent = loc;
      btn.appendChild(flashOverlay);
    }
  }

  return btn;
}

/**
 * Smoothly interpolates RGB color across 4 stops over 0–10 minutes (configurable):
 * 0% (0:00)  -> RGB(22, 163, 74)  Emerald Green (#16A34A)
 * 40% (4:00) -> RGB(234, 179, 8)  Warm Yellow (#EAB308)
 * 75% (7:30) -> RGB(249, 115, 22) Vivid Orange (#F97316)
 * 100% (10m+)-> RGB(220, 38, 38)  Full Alert Red (#DC2626)
 */
function computeEscalationColor(elapsedSeconds) {
  const threshold = Math.max(1, STATE.alertThresholdSeconds);
  const t = Math.max(0, Math.min(1, elapsedSeconds / threshold));

  const stops = [
    { pos: 0.0, rgb: [22, 163, 74] },
    { pos: 0.4, rgb: [234, 179, 8] },
    { pos: 0.75, rgb: [249, 115, 22] },
    { pos: 1.0, rgb: [220, 38, 38] }
  ];

  for (let i = 0; i < stops.length - 1; i++) {
    const start = stops[i];
    const end = stops[i + 1];
    if (t >= start.pos && t <= end.pos) {
      const localT = (t - start.pos) / (end.pos - start.pos);
      const r = Math.round(start.rgb[0] + (end.rgb[0] - start.rgb[0]) * localT);
      const g = Math.round(start.rgb[1] + (end.rgb[1] - start.rgb[1]) * localT);
      const b = Math.round(start.rgb[2] + (end.rgb[2] - start.rgb[2]) * localT);
      return `rgb(${r}, ${g}, ${b})`;
    }
  }
  return 'rgb(220, 38, 38)';
}

function applyGradientStyleToButton(btn, isoTime) {
  const secs = getElapsedSeconds(isoTime);
  btn.style.backgroundColor = computeEscalationColor(secs);
}

function tickLiveTimers() {
  if (!STATE.authenticated) return;

  if (STATE.currentScreen === 'valet-entry' || STATE.currentScreen === 'pickup-entry') {
    document.querySelectorAll('.active-gradient-btn').forEach((btn) => {
      const rowIdx = Number(btn.dataset.rowIndex);
      const st = STATE.students.find((s) => s.rowIndex === rowIdx);
      if (st) {
        applyGradientStyleToButton(btn, st.time);
      }
    });
  }

  if (STATE.activeModalStudentRow !== null) {
    const st = STATE.students.find((s) => s.rowIndex === STATE.activeModalStudentRow);
    if (st) updateModalElapsedText(st);
  }
}

function renderAll({ forceBusesRender = false } = {}) {
  // Update Start Screen Live Badges
  const valetCount = STATE.students.filter((s) => s.status === 'Needed at Valet').length;
  const pickupCount = STATE.students.filter((s) => s.status === 'Needed at Pick Up Door').length;

  document.getElementById('badge-buses-count').textContent = `${STATE.activeBuses.length} active`;
  document.getElementById('badge-valet-count').textContent = `${valetCount} in queue`;
  document.getElementById('badge-pickup-count').textContent = `${pickupCount} in queue`;
  document.getElementById('badge-valet-co-count').textContent = `${valetCount} ready`;
  document.getElementById('badge-pickup-co-count').textContent = `${pickupCount} ready`;

  if (STATE.currentScreen === 'buses') {
    renderBusesScreen(forceBusesRender);
  } else if (STATE.currentScreen === 'valet-entry' || STATE.currentScreen === 'pickup-entry') {
    renderNameEntryScreen();
  } else if (STATE.currentScreen === 'valet-checkout' || STATE.currentScreen === 'pickup-checkout') {
    renderCheckoutScreen();
  }
}

function compareStudentsByLastThenFirst(a, b) {
  const lastCmp = a.last.localeCompare(b.last, undefined, { sensitivity: 'base' });
  if (lastCmp !== 0) return lastCmp;
  return a.first.localeCompare(b.first, undefined, { sensitivity: 'base' });
}

function compareStudentsByFirstThenLast(a, b) {
  const firstCmp = a.first.localeCompare(b.first, undefined, { sensitivity: 'base' });
  if (firstCmp !== 0) return firstCmp;
  return a.last.localeCompare(b.last, undefined, { sensitivity: 'base' });
}

function compareStudentsByMostRecent(a, b) {
  const timeDiff = getTimestampMs(b.time) - getTimestampMs(a.time);
  if (timeDiff !== 0) return timeDiff;
  return compareStudentsByLastThenFirst(a, b);
}

function getTimestampMs(isoString) {
  if (!isoString) return 0;
  const str = String(isoString).trim();

  // Fix Safari/iOS failing on "YYYY-MM-DD HH:MM:SS" (space instead of 'T')
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(str)
    ? str.replace(' ', 'T')
    : str;

  const parsed = Date.parse(normalized);
  if (!isNaN(parsed)) return parsed;

  // Fallback for time-only strings (e.g. "3:15:22 PM" or "15:15:22")
  const match = str.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i);
  if (match) {
    let hours = Number(match[1]);
    const mins = Number(match[2]);
    const secs = Number(match[3] || 0);
    const meridiem = (match[4] || '').toUpperCase();
    if (meridiem === 'PM' && hours < 12) hours += 12;
    if (meridiem === 'AM' && hours === 12) hours = 0;
    const d = new Date();
    d.setHours(hours, mins, secs, 0);
    return d.getTime();
  }

  return 0;
}

function getElapsedSeconds(isoString) {
  const parsed = getTimestampMs(isoString);
  if (!parsed) return 0;

  const startDate = new Date(parsed);
  const year = startDate.getFullYear();
  const month = startDate.getMonth();
  const day = startDate.getDate();

  // 2:00:00 PM cutoff determines Half-Day (< 2:00 PM) vs. Full-Day (>= 2:00 PM) schedule
  const twoPmMs = new Date(year, month, day, 14, 0, 0, 0).getTime();

  const scheduleStartMs = parsed < twoPmMs
    ? new Date(year, month, day, 12, 5, 0, 0).getTime() // 12:05:00 PM (Half-day)
    : new Date(year, month, day, 15, 5, 0, 0).getTime(); // 3:05:00 PM (Full-day)

  // If added before the applicable dismissal start time, wait until that time to count up
  const effectiveStartMs = Math.max(parsed, scheduleStartMs);

  return Math.max(0, Math.floor((Date.now() - effectiveStartMs) / 1000));
}

function formatMMSS(totalSeconds) {
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function getLocalIsoTimestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const tzOffsetMin = -d.getTimezoneOffset();
  const sign = tzOffsetMin >= 0 ? '+' : '-';
  const absOffset = Math.abs(tzOffsetMin);
  const offsetH = pad(Math.floor(absOffset / 60));
  const offsetM = pad(absOffset % 60);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${offsetH}:${offsetM}`;
}

/* ==========================================================================
   DEMO SANDBOX DATA (USED ONLY BEFORE GOOGLE APPS SCRIPT URL IS CONFIGURED)
   ========================================================================== */
function loadDemoData() {
  const now = Date.now();
  const isoAgo = (sec) => new Date(now - sec * 1000).toISOString();

  STATE.activeBuses = ['74-GYM', '81-CAFE'];
  STATE.busStatuses = {
    '74-GYM': 'On Deck',
    '81-CAFE': 'Loading Now'
  };
  STATE.mruBuses = [
    '74-GYM', '81-CAFE', '77-SPANISH/O204', '78-DESIGN/RED Maker',
    'Reign- Valet', '76-CAFE', 'AC-pk/k-ART', '82-GYM'
  ];
  STATE.students = [
    { rowIndex: 2, first: 'Noah', last: 'Adams', classInfo: 'Miller - 4108', status: 'waiting', grade: '2', time: '', mode: '74', contacts: ['Sarah Adams (Mom)', 'David Adams (Dad)'] },
    { rowIndex: 3, first: 'Lily', last: 'Allen', classInfo: 'Davis - 4112', status: 'waiting', grade: 'K', time: '', mode: '', contacts: ['Grace Allen'] },
    { rowIndex: 4, first: 'Mia', last: 'Baker', classInfo: 'Clark - 4201', status: 'waiting', grade: '4', time: '', mode: '81', contacts: ['Tom Baker', 'Aunt Linda'] },
    { rowIndex: 5, first: 'Ethan', last: 'Carter', classInfo: 'Lopez - 4105', status: 'waiting', grade: '1', time: '', mode: '', contacts: ['Elena Carter'] },
    { rowIndex: 6, first: 'Sofia', last: 'Chen', classInfo: 'White - 4302', status: 'waiting', grade: '3', time: '', mode: '', contacts: ['Wei Chen', 'Mei Lin'] },
    { rowIndex: 7, first: 'Lucas', last: 'Davis', classInfo: 'Hall - 4101', status: 'waiting', grade: 'preK', time: '', mode: '', contacts: ['Hannah Davis'] },
    { rowIndex: 8, first: 'Ava', last: 'Miller', classInfo: 'Young - 4110', status: 'Needed at Valet', grade: '1', time: isoAgo(75), mode: '', location: 'On the Way', contacts: ['Claire Miller'] },
    { rowIndex: 9, first: 'Jaytzael', last: 'Ortiz P', classInfo: 'King - 4209', status: 'Needed at Valet', grade: '3', time: isoAgo(410), mode: '', location: 'Aftercare', contacts: ['Maria Ortiz', 'Carlos Ortiz'] },
    { rowIndex: 10, first: 'Leo', last: 'Smith', classInfo: 'Scott - 4310', status: 'Needed at Valet', grade: '5', time: isoAgo(645), mode: '77', location: 'Bus', contacts: ['Rachel Smith'] },
    { rowIndex: 11, first: 'Emma', last: 'Wang', classInfo: 'Adams - 4204', status: 'Needed at Pick Up Door', grade: '2', time: isoAgo(190), mode: '', location: 'On the Way', contacts: ['Jun Wang'] },
    { rowIndex: 12, first: 'Maya', last: 'Patel', classInfo: 'Brown - 4206', status: 'Left the Building', grade: '3', time: isoAgo(120), mode: '', contacts: ['Priya Patel'] }
  ];
  syncBusSlotsFromState();
}
