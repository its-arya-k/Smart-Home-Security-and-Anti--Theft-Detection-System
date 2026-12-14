/**
 * Smart Home Security Dashboard Client
 * Communicates with Flask REST API (/api/status, /api/arm, /api/disarm).
 * Never fabricates or simulates sensor readings.
 */

(function () {
  "use strict";

  const POLL_INTERVAL_MS = 1000;
  const REQUEST_TIMEOUT_MS = 6500;

  let latestState = null;
  let activeFilter = "all";
  let commandInFlight = false;
  let pollInFlight = false;
  let lastConnectedState = null;

  const els = {
    esp32Pill: document.getElementById("esp32-pill"),
    esp32StatusText: document.getElementById("esp32-status-text"),
    wifiPill: document.getElementById("wifi-pill"),
    wifiStatusText: document.getElementById("wifi-status-text"),
    currentTime: document.getElementById("current-time"),
    currentDate: document.getElementById("current-date"),

    disconnectBanner: document.getElementById("disconnect-banner"),
    disconnectDetail: document.getElementById("disconnect-detail"),
    actionWarningBanner: document.getElementById("action-warning-banner"),
    actionWarningTitle: document.getElementById("action-warning-title"),
    actionWarningSubtitle: document.getElementById("action-warning-subtitle"),
    dismissWarningBtn: document.getElementById("dismiss-warning-btn"),

    heroCard: document.getElementById("security-hero-card"),
    modeIconWrap: document.getElementById("mode-icon-wrap"),
    modeBadge: document.getElementById("mode-indicator-badge"),
    oledIndicator: document.getElementById("oled-indicator"),
    modeHeading: document.getElementById("mode-heading"),
    modeDescription: document.getElementById("mode-description"),
    esp32Ip: document.getElementById("esp32-ip"),
    lastSeen: document.getElementById("last-seen"),

    btnEnable: document.getElementById("btn-enable"),
    btnDisable: document.getElementById("btn-disable"),

    doorCard: document.getElementById("door-card"),
    doorIconBox: document.getElementById("door-icon-box"),
    doorMonitorBadge: document.getElementById("door-monitor-badge"),
    doorIndicatorDot: document.getElementById("door-indicator-dot"),
    doorStatusValue: document.getElementById("door-status-value"),
    doorStatusHint: document.getElementById("door-status-hint"),

    vibrationCard: document.getElementById("vibration-card"),
    vibrationIconBox: document.getElementById("vibration-icon-box"),
    vibrationMonitorBadge: document.getElementById("vibration-monitor-badge"),
    vibrationIndicatorDot: document.getElementById("vibration-indicator-dot"),
    vibrationStatusValue: document.getElementById("vibration-status-value"),
    vibrationStatusHint: document.getElementById("vibration-status-hint"),

    alarmCard: document.getElementById("alarm-card"),
    alarmIconBox: document.getElementById("alarm-icon-box"),
    alarmLatchBadge: document.getElementById("alarm-latch-badge"),
    alarmIndicatorDot: document.getElementById("alarm-indicator-dot"),
    alarmStatusValue: document.getElementById("alarm-status-value"),
    alarmStatusHint: document.getElementById("alarm-status-hint"),

    buzzerCard: document.getElementById("buzzer-card"),
    buzzerIconBox: document.getElementById("buzzer-icon-box"),
    buzzerChip: document.getElementById("buzzer-chip"),
    buzzerIndicatorDot: document.getElementById("buzzer-indicator-dot"),
    buzzerStatusValue: document.getElementById("buzzer-status-value"),
    buzzerStatusHint: document.getElementById("buzzer-status-hint"),

    eventList: document.getElementById("event-list"),
    filterBtns: document.querySelectorAll(".filter-btn"),

    confirmModal: document.getElementById("confirm-modal"),
    modalCancelBtn: document.getElementById("modal-cancel-btn"),
    modalConfirmBtn: document.getElementById("modal-confirm-btn"),
    toastContainer: document.getElementById("toast-container"),

    pushIconBox: document.getElementById("push-icon-box"),
    pushStatusChip: document.getElementById("push-status-chip"),
    pushStatusDetail: document.getElementById("push-status-detail"),
    btnPushEnable: document.getElementById("btn-push-enable"),
    btnPushTest: document.getElementById("btn-push-test"),
    btnPushDisable: document.getElementById("btn-push-disable"),
  };

  const FCM_TOKEN_STORAGE_KEY = "smart_home_fcm_token";
  let fcmState = {
    config: null,
    messaging: null,
    swRegistration: null,
    token: localStorage.getItem(FCM_TOKEN_STORAGE_KEY) || null,
    busy: false,
  };

  function updateClock() {
    const now = new Date();
    els.currentTime.textContent = now.toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    els.currentDate.textContent = now.toLocaleDateString([], {
      weekday: "short",
      year: "numeric",
      month: "short",
      day: "numeric",
    });
  }

  function showToast(message, variant = "info") {
    const toast = document.createElement("div");
    toast.className = `toast toast--${variant}`;
    toast.textContent = message;
    els.toastContainer.appendChild(toast);

    window.setTimeout(() => {
      toast.style.opacity = "0";
      toast.style.transition = "opacity 220ms ease";
      window.setTimeout(() => toast.remove(), 240);
    }, 4200);
  }

  function showDoorWarning(title, subtitle) {
    els.actionWarningTitle.textContent = title;
    els.actionWarningSubtitle.textContent = subtitle;
    els.actionWarningBanner.classList.remove("hidden");
  }

  function hideDoorWarning() {
    els.actionWarningBanner.classList.add("hidden");
  }

  async function fetchJson(url, options = {}) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const response = await fetch(url, {
        ...options,
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          ...(options.headers || {}),
        },
      });
      const body = await response.json().catch(() => ({}));
      return { ok: response.ok, status: response.status, body };
    } finally {
      window.clearTimeout(timer);
    }
  }

  function setClassVariant(el, prefix, variant) {
    el.classList.remove(
      `${prefix}--neutral`,
      `${prefix}--green`,
      `${prefix}--amber`,
      `${prefix}--red`,
      `${prefix}--success`,
      `${prefix}--danger`
    );
    if (variant) {
      el.classList.add(`${prefix}--${variant}`);
    }
  }

  function formatLastSeen(data) {
    if (!data.ever_connected || data.last_seen_seconds_ago === null) {
      return "Never connected";
    }
    if (data.esp32_connected) {
      return `${data.last_seen_seconds_ago.toFixed(1)}s ago`;
    }
    return `Lost (${Math.round(data.last_seen_seconds_ago)}s ago)`;
  }

  function renderHeader(data) {
    const connected = Boolean(data.esp32_connected);

    if (lastConnectedState !== null && lastConnectedState !== connected) {
      if (connected) {
        showToast("ESP32 controller connected.", "success");
      } else {
        showToast("ESP32 controller disconnected!", "danger");
      }
    }
    lastConnectedState = connected;

    setClassVariant(els.esp32Pill, "status-pill", connected ? "success" : "danger");
    els.esp32StatusText.textContent = connected ? "ESP32 Connected" : "ESP32 Disconnected";

    setClassVariant(els.wifiPill, "status-pill", connected ? "success" : "danger");
    if (connected) {
      const rssiText = typeof data.wifi_rssi === "number" ? ` (${data.wifi_rssi} dBm)` : "";
      els.wifiStatusText.textContent = `Wi-Fi Connected${rssiText}`;
      els.disconnectBanner.classList.add("hidden");
    } else {
      els.wifiStatusText.textContent = "Wi-Fi Disconnected";
      els.disconnectBanner.classList.remove("hidden");
      els.disconnectDetail.textContent = data.ever_connected
        ? `Connection to ESP32 (${data.esp32_ip || "unknown IP"}) timed out. Last telemetry was ${Math.round(data.last_seen_seconds_ago || 0)}s ago.`
        : "Waiting for live telemetry from ESP32 DevKit V1 over Wi-Fi. Security commands require an active controller connection.";
    }
  }

  function renderHeroAndControls(data) {
    const isAway = data.mode === "AWAY";
    const isAlarm = data.alarm_status !== "SYSTEM SECURE";

    els.heroCard.classList.remove("hero-card--home", "hero-card--away", "hero-card--alert");
    els.modeIconWrap.classList.remove("mode-icon-wrap--home", "mode-icon-wrap--away", "mode-icon-wrap--alert");
    els.modeBadge.classList.remove("mode-badge--home", "mode-badge--away", "mode-badge--alert");

    if (!isAway) {
      els.heroCard.classList.add("hero-card--home");
      els.modeIconWrap.classList.add("mode-icon-wrap--home");
      els.modeBadge.classList.add("mode-badge--home");
      els.modeBadge.textContent = "STANDBY";
      els.modeHeading.textContent = "HOME MODE";
      els.modeDescription.textContent = "Security monitoring is disabled.";
    } else if (isAlarm) {
      els.heroCard.classList.add("hero-card--alert");
      els.modeIconWrap.classList.add("mode-icon-wrap--alert");
      els.modeBadge.classList.add("mode-badge--alert");
      els.modeBadge.textContent = "ALERT ACTIVE";
      els.modeHeading.textContent = "AWAY MODE";
      els.modeDescription.textContent = "Intrusion detected! Alarm is active until disabled.";
    } else {
      els.heroCard.classList.add("hero-card--away");
      els.modeIconWrap.classList.add("mode-icon-wrap--away");
      els.modeBadge.classList.add("mode-badge--away");
      els.modeBadge.textContent = "ARMED";
      els.modeHeading.textContent = "AWAY MODE";
      els.modeDescription.textContent = "Your home is being monitored.";
    }

    els.oledIndicator.textContent = data.oled_active ? "OLED: ON" : "OLED: OFF";
    els.oledIndicator.classList.toggle("oled-chip--on", Boolean(data.oled_active));

    els.esp32Ip.textContent = data.esp32_ip || "--";
    els.lastSeen.textContent = formatLastSeen(data);

    const disableAll = commandInFlight || !data.esp32_connected;
    els.btnEnable.disabled = disableAll || isAway;
    els.btnDisable.disabled = disableAll || (!isAway && !isAlarm && data.buzzer_status === "OFF");

    const enableLabel = els.btnEnable.querySelector(".btn-label");
    const disableLabel = els.btnDisable.querySelector(".btn-label");
    if (!commandInFlight) {
      enableLabel.textContent = isAway ? "SENSORS ENABLED" : "ENABLE SENSORS";
      disableLabel.textContent = "DISABLE SENSORS";
    }
  }

  function renderDoorCard(data) {
    const isAway = data.mode === "AWAY";
    const door = data.door_status;
    const online = Boolean(data.esp32_connected);

    els.doorCard.classList.remove("card--danger-active", "card--amber-active");

    if (!online && door === "UNKNOWN") {
      setClassVariant(els.doorIconBox, "sensor-icon", "neutral");
      setClassVariant(els.doorMonitorBadge, "chip", "neutral");
      setClassVariant(els.doorIndicatorDot, "indicator-dot", "neutral");
      setClassVariant(els.doorStatusValue, "readout-value", "neutral");
      els.doorMonitorBadge.textContent = "No Hardware Link";
      els.doorStatusValue.textContent = "WAITING";
      els.doorStatusHint.textContent = "Waiting for real Hall Effect sensor reading from ESP32.";
      return;
    }

    if (door === "CLOSED") {
      hideDoorWarning();
      setClassVariant(els.doorIconBox, "sensor-icon", "green");
      setClassVariant(els.doorIndicatorDot, "indicator-dot", "green");
      setClassVariant(els.doorStatusValue, "readout-value", "green");
      els.doorStatusValue.textContent = "CLOSED";

      if (data.door_alert_latched) {
        setClassVariant(els.doorMonitorBadge, "chip", "red");
        els.doorMonitorBadge.textContent = "Breach Latched";
        els.doorCard.classList.add("card--danger-active");
        els.doorStatusHint.textContent = "Door was opened while armed. Press DISABLE SENSORS to reset.";
      } else if (isAway) {
        setClassVariant(els.doorMonitorBadge, "chip", "green");
        els.doorMonitorBadge.textContent = "Monitoring Active";
        els.doorStatusHint.textContent = "Magnet detected near A3144 sensor — door is secure.";
      } else {
        setClassVariant(els.doorMonitorBadge, "chip", "neutral");
        els.doorMonitorBadge.textContent = "Monitoring Off";
        els.doorStatusHint.textContent = "Magnet detected near sensor (HOME MODE standby).";
      }
    } else if (door === "OPEN") {
      const severity = isAway || data.door_alert_latched ? "red" : "amber";
      setClassVariant(els.doorIconBox, "sensor-icon", severity);
      setClassVariant(els.doorIndicatorDot, "indicator-dot", severity);
      setClassVariant(els.doorStatusValue, "readout-value", severity);
      els.doorStatusValue.textContent = "OPEN";

      if (isAway || data.door_alert_latched) {
        setClassVariant(els.doorMonitorBadge, "chip", "red");
        els.doorMonitorBadge.textContent = "Door Breach";
        els.doorCard.classList.add("card--danger-active");
        els.doorStatusHint.textContent = "Magnet away from sensor while armed — alarm triggered!";
      } else {
        setClassVariant(els.doorMonitorBadge, "chip", "amber");
        els.doorMonitorBadge.textContent = "Monitoring Off";
        els.doorCard.classList.add("card--amber-active");
        els.doorStatusHint.textContent = "Door is open. Close the door before enabling sensors.";
      }
    }
  }

  function renderVibrationCard(data) {
    const isAway = data.mode === "AWAY";
    const online = Boolean(data.esp32_connected);
    const vib = data.vibration_status;

    els.vibrationCard.classList.remove("card--danger-active");

    if (!online && vib === "UNKNOWN") {
      setClassVariant(els.vibrationIconBox, "sensor-icon", "neutral");
      setClassVariant(els.vibrationMonitorBadge, "chip", "neutral");
      setClassVariant(els.vibrationIndicatorDot, "indicator-dot", "neutral");
      setClassVariant(els.vibrationStatusValue, "readout-value", "neutral");
      els.vibrationMonitorBadge.textContent = "No Hardware Link";
      els.vibrationStatusValue.textContent = "WAITING";
      els.vibrationStatusHint.textContent = "Waiting for real SW-420 sensor reading from ESP32.";
      return;
    }

    if (vib === "VIBRATION DETECTED" || data.vibration_alert_latched) {
      setClassVariant(els.vibrationIconBox, "sensor-icon", "red");
      setClassVariant(els.vibrationMonitorBadge, "chip", "red");
      setClassVariant(els.vibrationIndicatorDot, "indicator-dot", "red");
      setClassVariant(els.vibrationStatusValue, "readout-value", "red");
      els.vibrationCard.classList.add("card--danger-active");
      els.vibrationMonitorBadge.textContent = "Latched Alert";
      els.vibrationStatusValue.textContent = "VIBRATION DETECTED";
      els.vibrationStatusHint.textContent = "Vibration event latched. Remains active until DISABLE SENSORS is pressed.";
      return;
    }

    setClassVariant(els.vibrationIconBox, "sensor-icon", isAway ? "green" : "neutral");
    setClassVariant(els.vibrationIndicatorDot, "indicator-dot", "green");
    setClassVariant(els.vibrationStatusValue, "readout-value", "green");
    els.vibrationStatusValue.textContent = "NORMAL";

    if (isAway) {
      setClassVariant(els.vibrationMonitorBadge, "chip", "green");
      els.vibrationMonitorBadge.textContent = "Monitoring Active";
      els.vibrationStatusHint.textContent = "No vibration detected. Monitoring SW-420 in real time.";
    } else {
      setClassVariant(els.vibrationMonitorBadge, "chip", "neutral");
      els.vibrationMonitorBadge.textContent = "Monitoring Off";
      els.vibrationStatusHint.textContent = "Vibration sensor monitoring is disabled in HOME MODE.";
    }
  }

  function renderAlarmAndBuzzer(data) {
    const alarm = data.alarm_status || "SYSTEM SECURE";
    const buzzerOn = data.buzzer_status === "ON";
    const isAlert = alarm !== "SYSTEM SECURE";

    els.alarmCard.classList.remove("card--danger-active");
    if (isAlert) {
      els.alarmCard.classList.add("card--danger-active");
      setClassVariant(els.alarmIconBox, "sensor-icon", "red");
      setClassVariant(els.alarmLatchBadge, "chip", "red");
      setClassVariant(els.alarmIndicatorDot, "indicator-dot", "red");
      setClassVariant(els.alarmStatusValue, "readout-value", "red");
      els.alarmLatchBadge.textContent = "Latched Alert";
      els.alarmStatusValue.textContent = alarm;
      els.alarmStatusHint.textContent = `Buzzer: ${data.buzzer_status} • Press DISABLE SENSORS to clear alarm.`;
    } else {
      setClassVariant(els.alarmIconBox, "sensor-icon", "green");
      setClassVariant(els.alarmLatchBadge, "chip", "green");
      setClassVariant(els.alarmIndicatorDot, "indicator-dot", "green");
      setClassVariant(els.alarmStatusValue, "readout-value", "green");
      els.alarmLatchBadge.textContent = "Secure";
      els.alarmStatusValue.textContent = "SYSTEM SECURE";
      els.alarmStatusHint.textContent = "Buzzer: OFF • No active intrusion alerts.";
    }

    els.buzzerCard.classList.remove("card--danger-active");
    if (buzzerOn) {
      els.buzzerCard.classList.add("card--danger-active");
      setClassVariant(els.buzzerIconBox, "sensor-icon", "red");
      setClassVariant(els.buzzerChip, "chip", "red");
      setClassVariant(els.buzzerIndicatorDot, "indicator-dot", "red");
      setClassVariant(els.buzzerStatusValue, "readout-value", "red");
      els.buzzerChip.textContent = "Sounding";
      els.buzzerStatusValue.textContent = "BUZZER: ON";
      els.buzzerStatusHint.textContent = "3V passive buzzer sounding continuously until DISABLE SENSORS.";
    } else {
      setClassVariant(els.buzzerIconBox, "sensor-icon", "green");
      setClassVariant(els.buzzerChip, "chip", "green");
      setClassVariant(els.buzzerIndicatorDot, "indicator-dot", "green");
      setClassVariant(els.buzzerStatusValue, "readout-value", "green");
      els.buzzerChip.textContent = "Silent";
      els.buzzerStatusValue.textContent = "BUZZER: OFF";
      els.buzzerStatusHint.textContent = "Siren remains off until a confirmed alert in AWAY MODE.";
    }
  }

  function renderEvents(events) {
    const filtered = (events || []).filter((ev) => {
      if (activeFilter === "alerts") {
        return ev.severity === "danger" || ev.severity === "warning";
      }
      if (activeFilter === "system") {
        return ev.severity === "info" || ev.severity === "success";
      }
      return true;
    });

    els.eventList.textContent = "";

    if (filtered.length === 0) {
      const empty = document.createElement("li");
      empty.className = "event-empty";
      empty.textContent = activeFilter === "all"
        ? "No events recorded yet. Waiting for ESP32 telemetry."
        : "No events match the selected filter.";
      els.eventList.appendChild(empty);
      return;
    }

    for (const ev of filtered) {
      const li = document.createElement("li");
      li.className = "event-item";

      const left = document.createElement("div");
      left.className = "event-left";

      const dot = document.createElement("span");
      dot.className = `event-dot event-dot--${ev.severity || "info"}`;

      const msg = document.createElement("span");
      msg.className = "event-message";
      msg.textContent = ev.message;

      left.appendChild(dot);
      left.appendChild(msg);

      const time = document.createElement("span");
      time.className = "event-time";
      time.textContent = ev.display_time || ev.timestamp || "";

      li.appendChild(left);
      li.appendChild(time);
      els.eventList.appendChild(li);
    }
  }

  function renderDashboard(data) {
    latestState = data;
    renderHeader(data);
    renderHeroAndControls(data);
    renderDoorCard(data);
    renderVibrationCard(data);
    renderAlarmAndBuzzer(data);
    renderEvents(data.events);
  }

  async function pollStatus() {
    if (pollInFlight) return;
    pollInFlight = true;
    try {
      const { ok, body } = await fetchJson("/api/status");
      if (ok && body && body.data) {
        renderDashboard(body.data);
      }
    } catch (_err) {
      // Network hiccup to Flask server
    } finally {
      pollInFlight = false;
    }
  }

  async function handleEnableSensors() {
    if (commandInFlight) return;
    commandInFlight = true;
    hideDoorWarning();

    const enableLabel = els.btnEnable.querySelector(".btn-label");
    enableLabel.textContent = "CHECKING DOOR...";
    if (latestState) renderHeroAndControls(latestState);

    try {
      const { ok, body } = await fetchJson("/api/arm", { method: "POST" });
      if (body && body.data) {
        renderDashboard(body.data);
      }

      if (ok && body.success) {
        showToast(body.message || "Security monitoring enabled.", "success");
      } else if (body && body.code === "DOOR_OPEN") {
        showDoorWarning(
          "PLEASE CLOSE THE DOOR",
          "Hall Effect sensor detected the door is OPEN. Close the door securely before enabling security."
        );
        showToast("PLEASE CLOSE THE DOOR", "warning");
      } else {
        showToast((body && body.message) || "Failed to enable security monitoring.", "danger");
      }
    } catch (_err) {
      showToast("Unable to reach Flask server to enable security.", "danger");
    } finally {
      commandInFlight = false;
      if (latestState) renderHeroAndControls(latestState);
    }
  }

  function openConfirmModal() {
    if (commandInFlight) return;
    els.confirmModal.classList.remove("hidden");
    els.modalConfirmBtn.focus();
  }

  function closeConfirmModal() {
    els.confirmModal.classList.add("hidden");
  }

  async function handleDisableSensorsConfirmed() {
    closeConfirmModal();
    if (commandInFlight) return;
    commandInFlight = true;
    hideDoorWarning();

    const disableLabel = els.btnDisable.querySelector(".btn-label");
    disableLabel.textContent = "DISABLING...";
    if (latestState) renderHeroAndControls(latestState);

    try {
      const { ok, body } = await fetchJson("/api/disarm", { method: "POST" });
      if (body && body.data) {
        renderDashboard(body.data);
      }

      if (ok && body.success) {
        showToast(body.message || "Security disabled. System returned to HOME MODE.", "success");
      } else {
        showToast((body && body.message) || "Failed to disable security monitoring.", "danger");
      }
    } catch (_err) {
      showToast("Unable to reach Flask server to disable security.", "danger");
    } finally {
      commandInFlight = false;
      if (latestState) renderHeroAndControls(latestState);
    }
  }

  function bindEvents() {
    els.btnEnable.addEventListener("click", handleEnableSensors);
    els.btnDisable.addEventListener("click", openConfirmModal);

    els.modalCancelBtn.addEventListener("click", closeConfirmModal);
    els.modalConfirmBtn.addEventListener("click", handleDisableSensorsConfirmed);

    els.confirmModal.addEventListener("click", (e) => {
      if (e.target === els.confirmModal) {
        closeConfirmModal();
      }
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !els.confirmModal.classList.contains("hidden")) {
        closeConfirmModal();
      }
    });

    els.dismissWarningBtn.addEventListener("click", hideDoorWarning);

    els.filterBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        els.filterBtns.forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        activeFilter = btn.dataset.filter || "all";
        if (latestState) {
          renderEvents(latestState.events);
        }
      });
    });

    if (els.btnPushEnable) {
      els.btnPushEnable.addEventListener("click", handleEnablePush);
    }
    if (els.btnPushTest) {
      els.btnPushTest.addEventListener("click", handleTestPush);
    }
    if (els.btnPushDisable) {
      els.btnPushDisable.addEventListener("click", handleDisablePush);
    }
  }

  function loadExternalScript(src) {
    return new Promise((resolve, reject) => {
      if (document.querySelector(`script[src="${src}"]`)) {
        resolve();
        return;
      }
      const script = document.createElement("script");
      script.src = src;
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error(`Failed to load ${src}`));
      document.head.appendChild(script);
    });
  }

  function setPushUi(variant, chipText, detailText, { canEnable = false, isRegistered = false, serverReady = false } = {}) {
    setClassVariant(els.pushIconBox, "sensor-icon", variant);
    setClassVariant(els.pushStatusChip, "chip", variant);
    els.pushStatusChip.textContent = chipText;
    els.pushStatusDetail.textContent = detailText;

    els.btnPushEnable.classList.toggle("hidden", isRegistered);
    els.btnPushEnable.disabled = !canEnable || fcmState.busy;

    els.btnPushTest.classList.toggle("hidden", !isRegistered);
    els.btnPushTest.disabled = !isRegistered || !serverReady || fcmState.busy;

    els.btnPushDisable.classList.toggle("hidden", !isRegistered);
    els.btnPushDisable.disabled = !isRegistered || fcmState.busy;
  }

  async function ensureFirebaseClientReady() {
    if (fcmState.messaging && fcmState.swRegistration) {
      return;
    }
    const cfg = fcmState.config;
    if (!cfg || !cfg.client_configured) {
      throw new Error("Firebase Web App configuration is not set on the server.");
    }

    await loadExternalScript("https://www.gstatic.com/firebasejs/10.13.2/firebase-app-compat.js");
    await loadExternalScript("https://www.gstatic.com/firebasejs/10.13.2/firebase-messaging-compat.js");

    if (!window.firebase) {
      throw new Error("Firebase SDK failed to initialize.");
    }

    if (!window.firebase.apps.length) {
      window.firebase.initializeApp(cfg.firebase_config);
    }

    const swReg = await navigator.serviceWorker.register("/firebase-messaging-sw.js", { scope: "/" });
    await navigator.serviceWorker.ready;
    const messaging = window.firebase.messaging();

    messaging.onMessage((payload) => {
      const data = (payload && payload.data) || {};
      const msg = data.title ? `${data.title}: ${data.body || ""}` : "Security alert received.";
      showToast(msg, "danger");
    });

    fcmState.swRegistration = swReg;
    fcmState.messaging = messaging;
  }

  async function syncPushStatus() {
    if (!els.pushStatusChip) return;

    const pushSupported =
      "Notification" in window && "serviceWorker" in navigator && "PushManager" in window;

    if (!window.isSecureContext) {
      setPushUi(
        "amber",
        "HTTPS Required",
        "Android Chrome requires HTTPS for background Service Workers and Web Push. Open this dashboard over HTTPS (localhost or a TLS reverse proxy/tunnel).",
        { canEnable: false }
      );
      return;
    }

    if (!pushSupported) {
      setPushUi(
        "neutral",
        "Unsupported",
        "This browser does not support Service Worker Web Push notifications.",
        { canEnable: false }
      );
      return;
    }

    let cfg = null;
    try {
      const { ok, body } = await fetchJson("/api/notifications/config");
      if (ok && body && body.data) {
        cfg = body.data;
        fcmState.config = cfg;
      }
    } catch (_err) {
      setPushUi("amber", "Server Offline", "Unable to fetch notification configuration from Flask.", { canEnable: false });
      return;
    }

    if (!cfg || !cfg.client_configured) {
      setPushUi(
        "amber",
        "Setup Pending",
        "Set FIREBASE_API_KEY, FIREBASE_PROJECT_ID, FIREBASE_MESSAGING_SENDER_ID, FIREBASE_APP_ID, and FIREBASE_VAPID_KEY in server environment variables.",
        { canEnable: false }
      );
      return;
    }

    if (Notification.permission === "denied") {
      setPushUi(
        "red",
        "Blocked",
        "Notifications are blocked in your browser site settings. Allow notifications for this site in Chrome settings and reload.",
        { canEnable: false }
      );
      return;
    }

    if (Notification.permission === "granted" && fcmState.token) {
      try {
        await ensureFirebaseClientReady();
        const freshToken = await fcmState.messaging.getToken({
          vapidKey: cfg.vapid_key,
          serviceWorkerRegistration: fcmState.swRegistration,
        });
        if (freshToken) {
          fcmState.token = freshToken;
          localStorage.setItem(FCM_TOKEN_STORAGE_KEY, freshToken);
          await fetchJson("/api/notifications/register", {
            method: "POST",
            body: JSON.stringify({
              token: freshToken,
              device_name: /Android/i.test(navigator.userAgent) ? "Android Chrome" : "Web Browser",
            }),
          });
          const readyNote = cfg.server_ready
            ? `Active on this device (${cfg.registered_devices} device(s) registered). Background alerts will be pushed when AWAY MODE detects door open or vibration.`
            : `Device token registered, but server credentials are not ready yet: ${cfg.server_status_message}`;
          setPushUi(cfg.server_ready ? "green" : "amber", cfg.server_ready ? "Enabled" : "Server Setup Needed", readyNote, {
            isRegistered: true,
            serverReady: Boolean(cfg.server_ready),
          });
          return;
        }
      } catch (_err) {
        // Fall through to allow manual re-enable
      }
    }

    const detail = cfg.server_ready
      ? "Grant notification permission to receive background alerts on this phone even when the dashboard is closed or the screen is locked."
      : `Client ready; server Admin SDK status: ${cfg.server_status_message}.`;
    setPushUi("neutral", "Not Enabled", detail, { canEnable: true });
  }

  async function handleEnablePush() {
    if (fcmState.busy) return;
    fcmState.busy = true;
    els.btnPushEnable.disabled = true;

    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        showToast("Notification permission was not granted.", "warning");
        await syncPushStatus();
        return;
      }

      await ensureFirebaseClientReady();
      const token = await fcmState.messaging.getToken({
        vapidKey: fcmState.config.vapid_key,
        serviceWorkerRegistration: fcmState.swRegistration,
      });

      if (!token) {
        throw new Error("Unable to obtain FCM registration token.");
      }

      const { ok, body } = await fetchJson("/api/notifications/register", {
        method: "POST",
        body: JSON.stringify({
          token,
          device_name: /Android/i.test(navigator.userAgent) ? "Android Chrome" : "Web Browser",
        }),
      });

      if (!ok || !body.success) {
        throw new Error((body && body.message) || "Failed to register FCM token on server.");
      }

      fcmState.token = token;
      localStorage.setItem(FCM_TOKEN_STORAGE_KEY, token);
      showToast("Push notifications enabled on this device.", "success");
    } catch (err) {
      showToast(err.message || "Failed to enable push notifications.", "danger");
    } finally {
      fcmState.busy = false;
      await syncPushStatus();
    }
  }

  async function handleDisablePush() {
    if (fcmState.busy) return;
    fcmState.busy = true;
    try {
      if (fcmState.messaging && typeof fcmState.messaging.deleteToken === "function") {
        await fcmState.messaging.deleteToken().catch(() => {});
      }
      if (fcmState.token) {
        await fetchJson("/api/notifications/unregister", {
          method: "POST",
          body: JSON.stringify({ token: fcmState.token }),
        });
      }
      fcmState.token = null;
      localStorage.removeItem(FCM_TOKEN_STORAGE_KEY);
      showToast("Push notifications disabled on this device.", "info");
    } catch (_err) {
      showToast("Failed to disable push notifications cleanly.", "danger");
    } finally {
      fcmState.busy = false;
      await syncPushStatus();
    }
  }

  async function handleTestPush() {
    if (fcmState.busy) return;
    fcmState.busy = true;
    els.btnPushTest.disabled = true;
    try {
      const { ok, body } = await fetchJson("/api/notifications/test", { method: "POST" });
      if (ok && body.success) {
        showToast("Test push sent via FCM! Check your device notification tray.", "success");
      } else {
        showToast((body && body.message) || "Failed to send test push notification.", "danger");
      }
    } catch (_err) {
      showToast("Unable to reach Flask server for test push.", "danger");
    } finally {
      fcmState.busy = false;
      await syncPushStatus();
    }
  }

  function init() {
    updateClock();
    window.setInterval(updateClock, 1000);
    bindEvents();
    pollStatus();
    window.setInterval(pollStatus, POLL_INTERVAL_MS);
    syncPushStatus();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
