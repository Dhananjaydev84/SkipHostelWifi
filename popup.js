// ============================================================
// popup.js — UI logic for the SkipHostelWifi extension popup
// Responsibilities:
//   • Restore saved UID on popup open
//   • Handle Connect / Sign Out button (single button, transforms)
//   • Display login status, keep-alive feedback, and session timer
// ============================================================

document.addEventListener("DOMContentLoaded", () => {

  // ---------------------------------------------------------------------------
  // Display the extension version from manifest.json in the footer badge.
  // ---------------------------------------------------------------------------
  const manifest = chrome.runtime.getManifest();
  document.getElementById("versionBadge").textContent = `v${manifest.version}`;

  // ---------------------------------------------------------------------------
  // Element references
  // ---------------------------------------------------------------------------
  const uidInput    = document.getElementById("uid");
  const actionBtn   = document.getElementById("submit");
  const actionLabel = actionBtn.querySelector("span");
  const output      = document.getElementById("output");
  const keepAliveEl = document.getElementById("keepAliveStatus");
  const timerEl     = document.getElementById("sessionTimer");
  const timerTimeEl = document.getElementById("timerTime");

  // ---------------------------------------------------------------------------
  // Constants & state
  // ---------------------------------------------------------------------------
  const SESSION_DURATION_MS = 60 * 60 * 1000; // 60 minutes
  let isConnected = false;
  let timerInterval = null;

  // ---------------------------------------------------------------------------
  // UI state helpers
  // ---------------------------------------------------------------------------
  function setConnectedUI(connected) {
    isConnected = connected;
    if (connected) {
      actionLabel.textContent = "Sign Out";
      actionBtn.classList.remove("primary");
      actionBtn.classList.add("signout-mode");
      uidInput.disabled = true;
    } else {
      actionLabel.textContent = "Connect";
      actionBtn.classList.remove("signout-mode");
      actionBtn.classList.add("primary");
      uidInput.disabled = false;
      stopTimer();
    }
  }

  // ---------------------------------------------------------------------------
  // Session countdown timer
  // ---------------------------------------------------------------------------
  function startTimer(sessionStartedAt) {
    stopTimer(); // never have more than one interval
    timerEl.classList.add("visible");
    let lastDisplayed = "";

    timerInterval = setInterval(() => {
      const remaining = (sessionStartedAt + SESSION_DURATION_MS) - Date.now();

      if (remaining <= 0) {
        timerTimeEl.textContent = "00:00";
        stopTimer();
        setConnectedUI(false);
        output.innerText = "Session ended. Reconnect to continue.";
        output.classList.remove("error");
        keepAliveEl.textContent = "";
        keepAliveEl.classList.remove("visible");
        return;
      }

      const mins = Math.floor(remaining / 60000);
      const secs = Math.floor((remaining % 60000) / 1000);
      const display = `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;

      // Only touch the DOM when the displayed second changes
      if (display !== lastDisplayed) {
        timerTimeEl.textContent = display;
        lastDisplayed = display;
      }
    }, 250);
  }

  function stopTimer() {
    if (timerInterval !== null) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
    timerEl.classList.remove("visible");
  }

  // ---------------------------------------------------------------------------
  // On popup open: restore saved UID and connection state.
  // ---------------------------------------------------------------------------
  chrome.storage.local.get(["savedUID", "sessionStartedAt"], (data) => {
    // Always prefill the UID field
    if (data.savedUID) {
      uidInput.value = data.savedUID;
    }

    if (data.sessionStartedAt) {
      const remaining = (data.sessionStartedAt + SESSION_DURATION_MS) - Date.now();

      if (remaining > 0) {
        // Session still active
        setConnectedUI(true);
        output.innerText = "Connected";
        output.classList.remove("error");
        keepAliveEl.textContent = "Keep alive active";
        keepAliveEl.classList.add("visible");
        startTimer(data.sessionStartedAt);
      } else {
        // Session expired — tell background to clean up
        chrome.runtime.sendMessage({ action: "endSession", reason: "cap" });
      }
    }
  });

  // ---------------------------------------------------------------------------
  // Listen for session-end signals from the background service worker.
  // ---------------------------------------------------------------------------
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === "sessionEnded") {
      setConnectedUI(false);
      stopTimer();
      output.innerText = "Session ended. Reconnect to continue.";
      output.classList.remove("error");
      keepAliveEl.textContent = "";
      keepAliveEl.classList.remove("visible");
    }
  });

  // ============================================================
  // Single button click — Connect or Sign Out based on state
  // ============================================================
  actionBtn.onclick = () => {
    if (isConnected) {
      handleSignOut();
    } else {
      handleConnect();
    }
  };

  // ---------------------------------------------------------------------------
  // Connect flow
  // ---------------------------------------------------------------------------
  function handleConnect() {
    keepAliveEl.textContent = "";
    keepAliveEl.classList.remove("visible");
    stopTimer();

    const userId = uidInput.value.trim();

    if (userId === "") {
      output.innerText = "Error: Enter your UID";
      output.classList.add("error");
      return;
    }

    output.innerText = "Connecting...";
    output.classList.remove("error");

    chrome.runtime.sendMessage({ action: "login", userId }, (result) => {
      if (chrome.runtime.lastError) {
        output.innerText = "Extension error. Try reloading.";
        return;
      }

      if (result && result.ok) {
        output.innerText = result.message || "Connected successfully!";
        output.classList.remove("error");
        setConnectedUI(true);
        keepAliveEl.textContent = "Keep alive active";
        keepAliveEl.classList.add("visible");
        if (result.sessionStartedAt) {
          startTimer(result.sessionStartedAt);
        }
      } else {
        output.innerText = (result && result.message) || "Login failed.";
        output.classList.add("error");
        setConnectedUI(false);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Sign Out flow
  // ---------------------------------------------------------------------------
  function handleSignOut() {
    output.innerText = "Signing out...";
    stopTimer();
    keepAliveEl.textContent = "";
    keepAliveEl.classList.remove("visible");

    chrome.runtime.sendMessage({ action: "logout" }, (result) => {
      if (chrome.runtime.lastError) {
        output.innerText = "Extension error. Try reloading.";
        return;
      }

      if (result && result.ok) {
        output.innerText = result.message || "Signed out";
        setConnectedUI(false);
      } else {
        output.innerText = (result && result.message) || "Sign-out failed.";
      }
    });
  }
});
