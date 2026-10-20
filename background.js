// Background service worker — owns login execution, keep-alive alarms, and session management.
// Imports auth.js for the shared doLogin() / doLogout() functions.
importScripts("auth.js");

const log = (msg, ...args) => {
  const time = new Date().toLocaleTimeString();
  console.log(`[SkipHostelWifi ${time}] ${msg}`, ...args);
};

// ── Alarm names ──────────────────────────────────────────────
const PORTAL_ALARM   = "keepPortalAlive";
const HARD_CAP_ALARM = "hardCap";

// ── Constants ────────────────────────────────────────────────
const SESSION_DURATION_MS = 60 * 60 * 1000;   // 60 minutes
const INACTIVITY_LIMIT_MS = 10 * 60 * 1000;   // 10 minutes
const IDLE_THRESHOLD_SEC  = 600;               // 10 minutes

// Set idle detection interval for onStateChanged listener
chrome.idle.setDetectionInterval(IDLE_THRESHOLD_SEC);


// ── Single cleanup function ─────────────────────────────────
// Every exit path funnels through here.
// reason: "manual" | "inactive" | "cap" | "reauth_failed"
async function endSession(reason) {
  log(`endSession called — reason: ${reason}`);

  // Clear both alarms
  await chrome.alarms.clear(PORTAL_ALARM);
  await chrome.alarms.clear(HARD_CAP_ALARM);

  // Remove session timestamps — NEVER touch savedUID
  await chrome.storage.local.remove(["sessionStartedAt", "lastActivityTimestamp"]);

  // Only call doLogout on explicit manual sign-out
  if (reason === "manual") {
    const { savedUID } = await chrome.storage.local.get("savedUID");
    if (savedUID) {
      try {
        await doLogout(savedUID);
      } catch (err) {
        log("WARN: doLogout failed during manual sign-out:", err);
      }
    }
  }

  // Notify the popup (may be closed, so swallow errors)
  try {
    chrome.runtime.sendMessage({ type: "sessionEnded", reason });
  } catch (_) { /* popup closed */ }

  log(`Session ended (${reason}).`);
}


// ── Alarm creation helpers ──────────────────────────────────
async function createKeepAliveAlarm() {
  await chrome.alarms.clear(PORTAL_ALARM);
  chrome.alarms.create(PORTAL_ALARM, { periodInMinutes: 4 });
  log("Portal keep-alive alarm created.");
}

async function createHardCapAlarm(sessionStartedAt) {
  await chrome.alarms.clear(HARD_CAP_ALARM);
  chrome.alarms.create(HARD_CAP_ALARM, {
    when: sessionStartedAt + SESSION_DURATION_MS
  });
  log("Hard-cap alarm created.");
}


// ── Activity detection (poll) ───────────────────────────────
async function isUserActive() {
  // Audible tab → active regardless of screen lock
  try {
    const tabs = await chrome.tabs.query({ audible: true });
    if (tabs.length > 0) return true;
  } catch (_) {}

  // Idle API → "active" means user input within the threshold
  try {
    const state = await chrome.idle.queryState(IDLE_THRESHOLD_SEC);
    if (state === "active") return true;
  } catch (_) {}

  return false;
}


// ── Activity listeners (bonus — tick poll is source of truth) ─
chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
  if (changeInfo.audible === true) {
    chrome.storage.local.set({ lastActivityTimestamp: Date.now() });
  }
});

chrome.idle.onStateChanged.addListener((state) => {
  if (state === "active") {
    chrome.storage.local.set({ lastActivityTimestamp: Date.now() });
  }
});


// ── Alarm listener ───────────────────────────────────────────
chrome.alarms.onAlarm.addListener(async (alarm) => {

  // Hard-cap alarm → 60-minute session expired
  if (alarm.name === HARD_CAP_ALARM) {
    log("Hard-cap alarm fired.");
    await endSession("cap");
    return;
  }

  // Keep-alive tick (every 4 min)
  if (alarm.name === PORTAL_ALARM) {
    const data = await chrome.storage.local.get([
      "savedUID", "sessionStartedAt", "lastActivityTimestamp"
    ]);
    const { savedUID, sessionStartedAt, lastActivityTimestamp } = data;

    if (!savedUID || !sessionStartedAt) {
      log("WARN: Keep-alive tick — no savedUID or sessionStartedAt.");
      await endSession("cap");
      return;
    }

    const now = Date.now();

    // 1. Wall-clock 60-min cap check (catches late wake from sleep)
    if (now >= sessionStartedAt + SESSION_DURATION_MS) {
      log("Keep-alive tick — 60-min cap reached.");
      await endSession("cap");
      return;
    }

    // 2. Poll activity and update timestamp if active
    const active = await isUserActive();
    if (active) {
      await chrome.storage.local.set({ lastActivityTimestamp: now });
    }

    // 3. Inactivity check (>10 min since last activity)
    const lastActive = active ? now : (lastActivityTimestamp || sessionStartedAt);
    if (now - lastActive > INACTIVITY_LIMIT_MS) {
      log("Keep-alive tick — inactive for >10 min.");
      await endSession("inactive");
      return;
    }

    // 4. Re-authenticate
    log("Keep-alive tick — re-authenticating…");
    const result = await doLogin(savedUID);
    log("Keep-alive tick result:", result);

    if (!result || !result.ok) {
      log("Keep-alive tick — re-auth failed.");
      await endSession("reauth_failed");
    }
  }
});


// ── Message handlers ─────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {

  // --- Login: execute in the service worker so it survives the popup closing.
  if (msg.action === "login") {
    const userId = msg.userId && msg.userId.trim();
    if (!userId) {
      sendResponse({ ok: false, message: "No UID" });
      return true;
    }

    (async () => {
      try {
        const result = await doLogin(userId);
        if (result && result.ok) {
          const now = Date.now();
          await chrome.storage.local.set({
            savedUID: userId,
            sessionStartedAt: now,
            lastActivityTimestamp: now
          });
          await createKeepAliveAlarm();
          await createHardCapAlarm(now);
          sendResponse({
            ok: true,
            message: result.message,
            keepAlive: true,
            sessionStartedAt: now
          });
        } else {
          sendResponse(result || { ok: false, message: "Login failed." });
        }
      } catch (err) {
        log("ERROR: login failed:", err);
        sendResponse({ ok: false, message: err.message || String(err) });
      }
    })();
    return true; // keep message channel open for async response
  }

  // --- Logout (manual sign-out via popup button)
  if (msg.action === "logout") {
    (async () => {
      try {
        await endSession("manual");
        sendResponse({ ok: true, message: "Signed out" });
      } catch (err) {
        log("ERROR: logout failed:", err);
        sendResponse({ ok: false, message: err.message || String(err) });
      }
    })();
    return true;
  }

  // --- endSession request from popup (e.g. expired session detected on open)
  if (msg.action === "endSession") {
    (async () => {
      try {
        await endSession(msg.reason || "cap");
        sendResponse({ ok: true });
      } catch (err) {
        log("ERROR: endSession failed:", err);
        sendResponse({ ok: false, message: err.message || String(err) });
      }
    })();
    return true;
  }
});
