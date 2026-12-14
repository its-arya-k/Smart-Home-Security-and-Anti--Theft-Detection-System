/*
 * Smart Home Security and Anti-Theft Detection System
 * Hardware: ESP32 DevKit V1
 * Sensors:
 *   - A3144 Hall Effect Sensor on GPIO18 (Door open/close detection)
 *   - SW-420 Vibration Sensor on GPIO19 (Tamper/forced-entry vibration detection)
 * Output:
 *   - Existing 3V Passive Buzzer on GPIO26 (Tone/PWM control)
 *
 * Communication:
 *   - Wi-Fi HTTP REST client communicating with Flask backend (port 5001):
 *       GET  /api/esp32/command  -> poll pending ARM / DISARM commands
 *       POST /api/esp32/data     -> send live sensor telemetry & command ACKs
 *
 * Built-in ESP32 Libraries Required:
 *   - WiFi.h
 *   - HTTPClient.h
 */

#include <WiFi.h>
#include <HTTPClient.h>

// ============================================================================
// USER CONFIGURATION — Update Wi-Fi & Flask Server IP before uploading
// ============================================================================
const char* WIFI_SSID       = "YOUR_WIFI_SSID";
const char* WIFI_PASSWORD   = "YOUR_WIFI_PASSWORD";

// Base URL of the machine running app.py on port 5001 (no trailing slash)
const char* SERVER_BASE_URL = "http://192.168.0.107:5001";

// ============================================================================
// PIN DEFINITIONS (ESP32 DevKit V1)
// ============================================================================
constexpr int HALL_SENSOR_PIN = 18;   // A3144 output (active LOW when magnet is near)
constexpr int VIBRATION_PIN   = 19;   // SW-420 DO output (HIGH pulse on vibration)
constexpr int BUZZER_PIN      = 26;   // 3V passive buzzer (PWM / tone output)
constexpr int STATUS_LED_PIN  = 2;    // Onboard ESP32 LED

// Sensor logic polarity
constexpr int HALL_CLOSED_STATE      = LOW;   // Magnet near A3144 = LOW (CLOSED)
constexpr int VIBRATION_ACTIVE_STATE = HIGH;  // SW-420 vibration pulse = HIGH

// Timing & PWM constants
constexpr unsigned long COMMAND_POLL_INTERVAL_MS  = 250;
constexpr unsigned long TELEMETRY_INTERVAL_MS     = 500;
constexpr unsigned long WIFI_RECONNECT_INTERVAL_MS = 5000;
constexpr unsigned long ARM_SETTLE_GUARD_MS       = 400;
constexpr unsigned long DOOR_DEBOUNCE_MS          = 40;
constexpr unsigned long VIB_ISR_GUARD_US          = 15000UL;
constexpr int BUZZER_FREQ_HZ                      = 2500;

// ============================================================================
// SYSTEM STATE
// ============================================================================
enum SecurityMode {
  MODE_HOME = 0,
  MODE_AWAY = 1
};

SecurityMode currentMode     = MODE_HOME;
bool doorOpenState           = false;
bool lastReportedDoorOpen    = false;
bool doorAlertLatched        = false;
bool vibrationAlertLatched   = false;
bool buzzerSounding          = false;
bool wifiWasConnected        = false;

unsigned long armTimestampMs      = 0;
unsigned long lastCommandPollMs   = 0;
unsigned long lastTelemetryPostMs = 0;
unsigned long lastWifiAttemptMs   = 0;
unsigned long lastDoorDebounceMs  = 0;
int lastRawHallReading            = HIGH;
int stableHallReading             = HIGH;
int prevVibPinState               = LOW;

volatile bool armedMonitoringActive = false;
volatile bool vibrationEdgeDetected = false;
volatile unsigned long lastVibIsrUs = 0;

void IRAM_ATTR onVibrationISR() {
  if (!armedMonitoringActive) {
    return;
  }
  unsigned long nowUs = micros();
  if ((nowUs - lastVibIsrUs) >= VIB_ISR_GUARD_US) {
    vibrationEdgeDetected = true;
    lastVibIsrUs = nowUs;
  }
}

// ============================================================================
// HARDWARE HELPERS
// ============================================================================
bool readDoorOpenRaw() {
  return digitalRead(HALL_SENSOR_PIN) != HALL_CLOSED_STATE;
}

// Authoritative debounced door check executed when ARM is requested
bool checkDoorOpenAuthoritative() {
  int openSamples = 0;
  const int totalSamples = 5;
  for (int i = 0; i < totalSamples; i++) {
    if (readDoorOpenRaw()) {
      openSamples++;
    }
    delay(6);
  }
  doorOpenState = (openSamples > (totalSamples / 2));
  return doorOpenState;
}

void startBuzzer() {
  if (!buzzerSounding) {
    tone(BUZZER_PIN, BUZZER_FREQ_HZ);
    buzzerSounding = true;
  }
}

void stopBuzzer() {
  noTone(BUZZER_PIN);
  digitalWrite(BUZZER_PIN, LOW);
  buzzerSounding = false;
}

const char* getAlarmLabel() {
  if (doorAlertLatched && vibrationAlertLatched) return "SECURITY ALERT";
  if (doorAlertLatched) return "DOOR OPEN ALERT";
  if (vibrationAlertLatched) return "VIBRATION ALERT";
  return "SYSTEM SECURE";
}

// ============================================================================
// MINIMAL JSON FIELD EXTRACTOR
// ============================================================================
String extractJsonString(const String& json, const String& key) {
  String pattern = "\"" + key + "\"";
  int keyIdx = json.indexOf(pattern);
  if (keyIdx < 0) return "";

  int colonIdx = json.indexOf(':', keyIdx + pattern.length());
  if (colonIdx < 0) return "";

  int i = colonIdx + 1;
  while (i < (int)json.length() && (json[i] == ' ' || json[i] == '\t')) {
    i++;
  }
  if (i >= (int)json.length()) return "";

  if (json.substring(i, i + 4) == "null") {
    return "";
  }
  if (json[i] != '"') {
    return "";
  }

  int start = i + 1;
  int end = json.indexOf('"', start);
  if (end < 0) return "";
  return json.substring(start, end);
}

// ============================================================================
// HTTP REST COMMUNICATION WITH FLASK BACKEND
// ============================================================================
bool postTelemetry(
  const String& ackId = "",
  const String& ackStatus = "",
  const String& ackMessage = ""
) {
  if (WiFi.status() != WL_CONNECTED) {
    return false;
  }

  HTTPClient http;
  String url = String(SERVER_BASE_URL) + "/api/esp32/data";
  http.begin(url);
  http.setTimeout(2500);
  http.addHeader("Content-Type", "application/json");

  String payload = "{";
  payload += "\"mode\":\"";
  payload += (currentMode == MODE_AWAY ? "AWAY" : "HOME");
  payload += "\",";

  payload += "\"door\":\"";
  payload += (doorOpenState ? "OPEN" : "CLOSED");
  payload += "\",";

  payload += "\"vibration\":\"";
  payload += (vibrationAlertLatched ? "VIBRATION DETECTED" : "NORMAL");
  payload += "\",";

  payload += "\"door_alert\":";
  payload += (doorAlertLatched ? "true" : "false");
  payload += ",";

  payload += "\"vibration_alert\":";
  payload += (vibrationAlertLatched ? "true" : "false");
  payload += ",";

  payload += "\"alarm\":\"";
  payload += getAlarmLabel();
  payload += "\",";

  payload += "\"buzzer\":\"";
  payload += (buzzerSounding ? "ON" : "OFF");
  payload += "\",";

  payload += "\"wifi_rssi\":";
  payload += String(WiFi.RSSI());
  payload += ",";

  payload += "\"ip\":\"";
  payload += WiFi.localIP().toString();
  payload += "\"";

  if (ackId.length() > 0) {
    payload += ",\"ack_id\":\"";
    payload += ackId;
    payload += "\",\"ack_status\":\"";
    payload += ackStatus;
    payload += "\"";
    if (ackMessage.length() > 0) {
      payload += ",\"ack_message\":\"";
      payload += ackMessage;
      payload += "\"";
    }
  }

  payload += "}";

  int httpCode = http.POST(payload);
  http.end();

  lastTelemetryPostMs = millis();
  return (httpCode >= 200 && httpCode < 300);
}

void executeCommand(const String& cmd, const String& cmdId) {
  if (cmd == "ARM") {
    bool isOpen = checkDoorOpenAuthoritative();
    if (isOpen) {
      // Door is OPEN: refuse activation, remain in HOME MODE
      armedMonitoringActive = false;
      vibrationEdgeDetected = false;
      currentMode = MODE_HOME;
      doorAlertLatched = false;
      vibrationAlertLatched = false;
      stopBuzzer();
      digitalWrite(STATUS_LED_PIN, LOW);

      Serial.println(F("[ARM REJECTED] Door is OPEN -> PLEASE CLOSE THE DOOR"));
      postTelemetry(cmdId, "REJECTED", "PLEASE CLOSE THE DOOR");
      return;
    }

    // Door is CLOSED: activate AWAY MODE monitoring
    armedMonitoringActive = false;  // Enabled after ARM_SETTLE_GUARD_MS
    vibrationEdgeDetected = false;
    prevVibPinState = digitalRead(VIBRATION_PIN);
    doorAlertLatched = false;
    vibrationAlertLatched = false;
    currentMode = MODE_AWAY;
    armTimestampMs = millis();
    stopBuzzer();  // Buzzer MUST remain OFF upon arming
    digitalWrite(STATUS_LED_PIN, HIGH);

    Serial.println(F("[ARMED] AWAY MODE active. Monitoring Hall & SW-420 sensors."));
    postTelemetry(cmdId, "OK", "");
  } else if (cmd == "DISARM") {
    // Immediately stop buzzer, clear latched alerts, disable monitoring
    armedMonitoringActive = false;
    vibrationEdgeDetected = false;
    stopBuzzer();
    doorAlertLatched = false;
    vibrationAlertLatched = false;
    currentMode = MODE_HOME;
    digitalWrite(STATUS_LED_PIN, LOW);

    Serial.println(F("[DISARMED] HOME MODE active. Buzzer OFF, alerts cleared."));
    postTelemetry(cmdId, "OK", "");
  }
}

void pollServerCommand() {
  if (WiFi.status() != WL_CONNECTED) {
    return;
  }

  HTTPClient http;
  String url = String(SERVER_BASE_URL) + "/api/esp32/command";
  http.begin(url);
  http.setTimeout(2000);

  int httpCode = http.GET();
  if (httpCode == 200) {
    String body = http.getString();
    String cmd = extractJsonString(body, "command");
    String cmdId = extractJsonString(body, "command_id");
    if (cmd.length() > 0 && cmd != "NONE" && cmdId.length() > 0) {
      executeCommand(cmd, cmdId);
    }
  }
  http.end();
  lastCommandPollMs = millis();
}

// Non-blocking Wi-Fi state machine so sensor monitoring & alarm never stall
void handleWifiNonBlocking() {
  if (WiFi.status() == WL_CONNECTED) {
    if (!wifiWasConnected) {
      wifiWasConnected = true;
      Serial.print(F("[WIFI] Connected. ESP32 IP: "));
      Serial.println(WiFi.localIP());
      postTelemetry();
    }
    return;
  }

  if (wifiWasConnected) {
    wifiWasConnected = false;
    Serial.println(F("[WIFI] Connection lost. Reconnecting non-blockingly..."));
  }

  unsigned long now = millis();
  if ((now - lastWifiAttemptMs) >= WIFI_RECONNECT_INTERVAL_MS) {
    lastWifiAttemptMs = now;
    Serial.println(F("[WIFI] Attempting reconnect..."));
    WiFi.disconnect(false, false);
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  }
}

// ============================================================================
// SETUP & MAIN LOOP
// ============================================================================
void setup() {
  Serial.begin(115200);
  delay(200);

  pinMode(HALL_SENSOR_PIN, INPUT_PULLUP);
  pinMode(VIBRATION_PIN, INPUT);
  pinMode(BUZZER_PIN, OUTPUT);
  pinMode(STATUS_LED_PIN, OUTPUT);

  stopBuzzer();
  digitalWrite(STATUS_LED_PIN, LOW);

  // Initialize Hall sensor baseline
  stableHallReading = digitalRead(HALL_SENSOR_PIN);
  lastRawHallReading = stableHallReading;
  doorOpenState = (stableHallReading != HALL_CLOSED_STATE);
  lastReportedDoorOpen = doorOpenState;

  // Initialize SW-420 baseline and attach rising-edge interrupt
  prevVibPinState = digitalRead(VIBRATION_PIN);
  attachInterrupt(digitalPinToInterrupt(VIBRATION_PIN), onVibrationISR, RISING);

  // Start Wi-Fi non-blockingly
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  lastWifiAttemptMs = millis();
  Serial.print(F("[WIFI] Connecting to "));
  Serial.println(WIFI_SSID);
}

void loop() {
  handleWifiNonBlocking();

  unsigned long now = millis();
  bool immediatePushNeeded = false;

  // 1. Debounced Hall Effect sensor reading (GPIO18)
  int rawHall = digitalRead(HALL_SENSOR_PIN);
  if (rawHall != lastRawHallReading) {
    lastDoorDebounceMs = now;
    lastRawHallReading = rawHall;
  }
  if ((now - lastDoorDebounceMs) >= DOOR_DEBOUNCE_MS && rawHall != stableHallReading) {
    stableHallReading = rawHall;
    doorOpenState = (stableHallReading != HALL_CLOSED_STATE);
    if (doorOpenState != lastReportedDoorOpen) {
      lastReportedDoorOpen = doorOpenState;
      immediatePushNeeded = true;
      Serial.print(F("[DOOR] "));
      Serial.println(doorOpenState ? F("OPEN") : F("CLOSED"));
    }
  }

  // 2. Active monitoring logic in AWAY MODE
  if (currentMode == MODE_AWAY) {
    bool prevDoorAlert = doorAlertLatched;
    bool prevVibAlert  = vibrationAlertLatched;

    // Door opening breach check
    if (doorOpenState && !doorAlertLatched) {
      doorAlertLatched = true;
      Serial.println(F("[ALERT] Door opened while ARMED!"));
    }

    // Enable vibration edge detection after brief post-arm settling guard
    if ((now - armTimestampMs) >= ARM_SETTLE_GUARD_MS) {
      if (!armedMonitoringActive) {
        prevVibPinState = digitalRead(VIBRATION_PIN);
        vibrationEdgeDetected = false;
        armedMonitoringActive = true;
      }

      int currentVibState = digitalRead(VIBRATION_PIN);
      bool softwareRisingEdge = (currentVibState == VIBRATION_ACTIVE_STATE && prevVibPinState != VIBRATION_ACTIVE_STATE);
      prevVibPinState = currentVibState;

      if (vibrationEdgeDetected || softwareRisingEdge) {
        vibrationEdgeDetected = false;
        if (!vibrationAlertLatched) {
          vibrationAlertLatched = true;
          Serial.println(F("[ALERT] Vibration edge detected on GPIO19!"));
        }
      }
    } else {
      armedMonitoringActive = false;
      vibrationEdgeDetected = false;
    }

    // Latch alarm & drive passive buzzer (GPIO26) continuously until DISARM
    if (doorAlertLatched || vibrationAlertLatched) {
      startBuzzer();
    } else {
      stopBuzzer();
    }

    if (doorAlertLatched != prevDoorAlert || vibrationAlertLatched != prevVibAlert) {
      immediatePushNeeded = true;
    }
  } else {
    // HOME MODE: monitoring disabled, buzzer OFF
    armedMonitoringActive = false;
    vibrationEdgeDetected = false;
    doorAlertLatched = false;
    vibrationAlertLatched = false;
    stopBuzzer();
  }

  // 3. Poll Flask server for pending ARM / DISARM commands
  if ((now - lastCommandPollMs) >= COMMAND_POLL_INTERVAL_MS) {
    pollServerCommand();
  }

  // 4. Send live telemetry immediately on state change or at regular heartbeat
  if (immediatePushNeeded || (now - lastTelemetryPostMs) >= TELEMETRY_INTERVAL_MS) {
    postTelemetry();
  }
}
