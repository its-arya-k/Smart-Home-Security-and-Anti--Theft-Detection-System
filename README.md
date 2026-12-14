# Smart Home Security and Anti-Theft Detection System

A full-stack IoT Smart Home Security and Anti-Theft Detection System built with **ESP32 DevKit V1**, **Python Flask**, and a **responsive dark-navy web dashboard** designed for desktop and mobile browsers.

All sensor states, arming checks, and alarm latches are driven exclusively by live ESP32 hardware telemetry over Wi-Fi HTTP REST APIs—no simulated or synthetic readings are used.

---

## Project Structure

```text
smart_home_security/
├── app.py                     # Flask REST API & thread-safe state coordinator
├── esp32_code/
│   └── security_system.ino    # ESP32 DevKit V1 firmware (Hall, SW-420, Buzzer)
├── templates/
│   └── index.html             # Responsive commercial security dashboard UI
├── static/
│   ├── css/
│   │   └── style.css          # Dark navy IoT styling, animations & mobile breakpoints
│   └── js/
│       └── script.js          # Live polling, command locking, modal & event filtering
├── requirements.txt           # Python dependencies
└── README.md                  # Hardware wiring, setup, and API guide
```

---

## Hardware Wiring (ESP32 DevKit V1)

| Component | ESP32 Pin | Notes |
| --- | --- | --- |
| **A3144 Hall Effect Sensor** | `GPIO 18` | Uses internal `INPUT_PULLUP` (magnet near = `LOW` / `CLOSED`; away = `HIGH` / `OPEN`). Power VCC from `3.3V` (or `5V` if module requires `4.5V+`, with level-safe output). |
| **SW-420 Vibration Sensor** | `GPIO 19` | Digital output `DO` (`HIGH` pulse on vibration). Power VCC from `3.3V`, GND to `GND`. Adjust onboard potentiometer to tune sensitivity. |
| **3V Passive Buzzer** | `GPIO 26` | Uses your existing passive buzzer arrangement on `GPIO 26`, driven with `2500 Hz` tone/PWM (`tone()` / `noTone()`). |

---

## Quick Start

### 1. Run the Flask Backend

```bash
cd smart_home_security
pip install -r requirements.txt
python app.py
```

The server listens on `http://0.0.0.0:5001` by default so both your computer and mobile phone on the same Wi-Fi network can open the dashboard at:

```text
http://<YOUR_PC_LOCAL_IP>:5001
```

> **Windows Firewall note:** Allow inbound TCP port `5001` on your private network profile so the ESP32 and mobile devices on your Wi-Fi can reach Flask.

### 2. Flash the ESP32 Firmware

1. Open `esp32_code/security_system.ino` in the Arduino IDE (with ESP32 board support installed; uses built-in `WiFi.h` and `HTTPClient.h`, no extra libraries needed).
2. Update `WIFI_SSID`, `WIFI_PASSWORD`, and `SERVER_BASE_URL` (set to `http://<YOUR_PC_LOCAL_IP>:5001`).
3. Select **DOIT ESP32 DEVKIT V1** and upload at `115200` baud.
4. Open Serial Monitor at `115200` baud to verify Wi-Fi IP and HTTP telemetry.

---

## REST API Reference

| Method | Endpoint | Purpose |
| --- | --- | --- |
| `GET` | `/api/status` | Returns current mode (`HOME`/`AWAY`), ESP32 & Wi-Fi connection status, door status, vibration status, alarm status, buzzer status, and timestamped event history. |
| `POST` | `/api/arm` | Queues an `ARM` command for ESP32. ESP32 reads the A3144 Hall sensor: rejects with HTTP `409` (`"PLEASE CLOSE THE DOOR"`) if `OPEN`, or enters `AWAY MODE` if `CLOSED`. |
| `POST` | `/api/disarm` | Queues a `DISARM` command for ESP32. Immediately silences the buzzer, clears latched alerts, and returns to `HOME MODE`. |
| `POST` | `/api/esp32/data` | Receives live sensor readings and command acknowledgments (`ack_id`, `ack_status`, `ack_message`) from ESP32. |
| `GET` | `/api/esp32/command` | Polled by ESP32 to fetch pending `ARM` or `DISARM` commands (`NONE` when idle). |

---

## Security Logic Guarantees

- **Door Pre-Check Before Arming:** Pressing `ENABLE SENSORS` asks the ESP32 to verify the Hall sensor. If the door is `OPEN`, activation is refused and `"PLEASE CLOSE THE DOOR"` is shown.
- **Silent Arming:** Entering `AWAY MODE` never activates the buzzer and keeps vibration status at `NORMAL` until an actual new event occurs.
- **Latched Alarms:** Once a vibration event (`VIBRATION ALERT`), door breach (`DOOR OPEN ALERT`), or both (`SECURITY ALERT`) occur in `AWAY MODE`, the alert and continuous buzzer stay latched even after vibration stops or the door closes—until the user confirms `DISABLE SENSORS`.
- **Hardware Offline Visibility:** If ESP32 stops sending heartbeats for >6 seconds, the dashboard marks `ESP32 Disconnected`, records `ESP32 disconnected` in event history, and blocks arm/disarm commands rather than faking hardware responses.
