"""
Smart Home Security and Anti-Theft Detection System - Flask Backend

Provides REST API endpoints for the web dashboard and ESP32 DevKit V1 controller.
All sensor states and alarm conditions originate exclusively from real ESP32
hardware telemetry; no simulated or synthetic sensor values are generated.
"""

from __future__ import annotations

import logging
import os
import threading
import time
import uuid
from collections import deque
from datetime import datetime
from typing import Any

from flask import Flask, Response, jsonify, render_template, request

from notifications import FCMNotificationService

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("smart_home_security")

ESP32_TIMEOUT_SECONDS = float(os.environ.get("ESP32_TIMEOUT_SECONDS", "6.0"))
COMMAND_ACK_TIMEOUT_SECONDS = float(os.environ.get("COMMAND_ACK_TIMEOUT_SECONDS", "4.5"))
MAX_EVENT_HISTORY = 100


def _now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _now_display() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _compute_alarm_status(door_alert: bool, vibration_alert: bool) -> str:
    if door_alert and vibration_alert:
        return "SECURITY ALERT"
    if door_alert:
        return "DOOR OPEN ALERT"
    if vibration_alert:
        return "VIBRATION ALERT"
    return "SYSTEM SECURE"


class SecuritySystemState:
    """Thread-safe state manager synchronizing dashboard commands and ESP32 telemetry."""

    def __init__(
        self,
        esp32_timeout: float = ESP32_TIMEOUT_SECONDS,
        command_timeout: float = COMMAND_ACK_TIMEOUT_SECONDS,
        notifier: FCMNotificationService | None = None,
        async_notifications: bool = True,
    ) -> None:
        self._lock = threading.RLock()
        self._cond = threading.Condition(self._lock)
        self._esp32_timeout = esp32_timeout
        self._command_timeout = command_timeout
        self._notifier = notifier
        self._async_notifications = async_notifications

        self.mode: str = "HOME"  # "HOME" | "AWAY"
        self.ever_connected: bool = False
        self.esp32_connected: bool = False
        self.last_seen_mono: float | None = None
        self.last_seen_iso: str | None = None
        self.esp32_ip: str | None = None
        self.wifi_rssi: int | None = None

        self.door_status: str = "UNKNOWN"  # "UNKNOWN" | "OPEN" | "CLOSED"
        self.vibration_status: str = "UNKNOWN"  # "UNKNOWN" | "NORMAL" | "VIBRATION DETECTED"
        self.door_alert_latched: bool = False
        self.vibration_alert_latched: bool = False
        self._notified_door_alert: bool = False
        self._notified_vibration_alert: bool = False
        self.alarm_status: str = "SYSTEM SECURE"
        self.buzzer_status: str = "OFF"  # "OFF" | "ON"
        self.oled_active: bool = False

        self.pending_command: dict[str, Any] | None = None
        self.command_acks: dict[str, dict[str, Any]] = {}
        self.events: deque[dict[str, Any]] = deque(maxlen=MAX_EVENT_HISTORY)

    def _add_event_locked(self, event_type: str, message: str, severity: str = "info") -> None:
        self.events.appendleft(
            {
                "id": uuid.uuid4().hex[:10],
                "type": event_type,
                "message": message,
                "severity": severity,
                "timestamp": _now_iso(),
                "display_time": _now_display(),
            }
        )

    def refresh_connection_locked(self) -> bool:
        """Check whether the ESP32 heartbeat has expired. Returns True if disconnected."""
        if not self.esp32_connected or self.last_seen_mono is None:
            return False

        elapsed = time.monotonic() - self.last_seen_mono
        if elapsed > self._esp32_timeout:
            self.esp32_connected = False
            self._add_event_locked(
                "ESP32_DISCONNECTED",
                "ESP32 disconnected",
                severity="danger",
            )
            logger.warning("ESP32 heartbeat timed out after %.1fs", elapsed)
            self._cond.notify_all()
            return True
        return False

    def _mark_esp32_alive_locked(self, remote_ip: str | None, wifi_rssi: int | None = None) -> None:
        self.last_seen_mono = time.monotonic()
        self.last_seen_iso = _now_iso()
        if remote_ip:
            self.esp32_ip = remote_ip
        if wifi_rssi is not None:
            self.wifi_rssi = wifi_rssi

        if not self.esp32_connected:
            self.esp32_connected = True
            if self.ever_connected:
                self._add_event_locked(
                    "ESP32_RECONNECTED",
                    "ESP32 reconnected",
                    severity="success",
                )
                logger.info("ESP32 reconnected from %s", remote_ip)
            else:
                self.ever_connected = True
                self._add_event_locked(
                    "ESP32_CONNECTED",
                    "ESP32 connected",
                    severity="success",
                )
                logger.info("ESP32 connected from %s", remote_ip)

    def get_snapshot(self) -> dict[str, Any]:
        with self._lock:
            self.refresh_connection_locked()
            return self._snapshot_locked()

    def _snapshot_locked(self) -> dict[str, Any]:
        last_seen_ago: float | None = None
        if self.last_seen_mono is not None:
            last_seen_ago = round(max(0.0, time.monotonic() - self.last_seen_mono), 1)

        return {
            "mode": self.mode,
            "esp32_connected": self.esp32_connected,
            "ever_connected": self.ever_connected,
            "wifi_connected": self.esp32_connected,
            "wifi_rssi": self.wifi_rssi if self.esp32_connected else None,
            "esp32_ip": self.esp32_ip,
            "last_seen": self.last_seen_iso,
            "last_seen_seconds_ago": last_seen_ago,
            "door_status": self.door_status,
            "vibration_status": self.vibration_status,
            "alarm_status": self.alarm_status,
            "buzzer_status": self.buzzer_status,
            "oled_active": self.oled_active,
            "door_alert_latched": self.door_alert_latched,
            "vibration_alert_latched": self.vibration_alert_latched,
            "command_in_progress": self.pending_command is not None,
            "events": list(self.events),
            "server_time": _now_iso(),
        }

    def get_pending_command(self, remote_ip: str | None) -> dict[str, Any]:
        with self._lock:
            self._mark_esp32_alive_locked(remote_ip)
            if self.pending_command is None:
                return {
                    "success": True,
                    "command": "NONE",
                    "command_id": None,
                    "mode": self.mode,
                    "timestamp": _now_iso(),
                }
            return {
                "success": True,
                "command": self.pending_command["command"],
                "command_id": self.pending_command["id"],
                "mode": self.mode,
                "timestamp": _now_iso(),
            }

    def _dispatch_notifications(self, pending_alerts: list[tuple[str, str, str]]) -> None:
        if not pending_alerts or self._notifier is None:
            return

        def _send_all() -> None:
            for event_type, title, body in pending_alerts:
                self._notifier.send_security_alert(
                    event_type=event_type,
                    title=title,
                    body=body,
                )

        if self._async_notifications:
            threading.Thread(target=_send_all, name="fcm-dispatch", daemon=True).start()
        else:
            _send_all()

    def ingest_esp32_data(self, payload: dict[str, Any], remote_ip: str | None) -> dict[str, Any]:
        pending_alerts: list[tuple[str, str, str]] = []
        with self._lock:
            wifi_rssi_raw = payload.get("wifi_rssi")
            wifi_rssi: int | None = None
            if isinstance(wifi_rssi_raw, (int, float)) and not isinstance(wifi_rssi_raw, bool):
                wifi_rssi = int(wifi_rssi_raw)

            reported_ip = payload.get("ip")
            effective_ip = str(reported_ip).strip() if reported_ip else remote_ip
            self._mark_esp32_alive_locked(effective_ip, wifi_rssi=wifi_rssi)

            prev_mode = self.mode
            prev_door = self.door_status
            prev_alarm = self.alarm_status

            # Normalize mode from ESP32
            raw_mode = str(payload.get("mode", self.mode)).strip().upper()
            if raw_mode in ("HOME", "AWAY"):
                self.mode = raw_mode

            # Normalize door status from ESP32
            if "door" in payload and payload["door"] is not None:
                raw_door = str(payload["door"]).strip().upper()
                if raw_door in ("OPEN", "CLOSED", "UNKNOWN"):
                    self.door_status = raw_door

            if prev_door in ("OPEN", "CLOSED") and self.door_status in ("OPEN", "CLOSED") and prev_door != self.door_status:
                if self.door_status == "OPEN":
                    self._add_event_locked("DOOR_OPENED", "Door opened", severity="warning")
                else:
                    self._add_event_locked("DOOR_CLOSED", "Door closed", severity="info")
            elif prev_door == "UNKNOWN" and self.door_status in ("OPEN", "CLOSED"):
                # Record initial observed door state cleanly
                if self.door_status == "OPEN":
                    self._add_event_locked("DOOR_OPENED", "Door opened", severity="warning")
                else:
                    self._add_event_locked("DOOR_CLOSED", "Door closed", severity="info")

            # Mode transitions
            if prev_mode != self.mode:
                if self.mode == "AWAY":
                    self._add_event_locked("SECURITY_ENABLED", "Security enabled", severity="success")
                else:
                    self._add_event_locked("SECURITY_DISABLED", "Security disabled", severity="info")

            # Parse sensor alerts and buzzer state according to mode rules
            if self.mode == "HOME":
                self.door_alert_latched = False
                self.vibration_alert_latched = False
                self._notified_door_alert = False
                self._notified_vibration_alert = False
                self.vibration_status = "NORMAL"
                self.alarm_status = "SYSTEM SECURE"
                self.buzzer_status = "OFF"
                self.oled_active = False
            else:
                # AWAY MODE: latch alerts until user explicitly disables sensors
                raw_vib = payload.get("vibration")
                vib_triggered = bool(payload.get("vibration_alert", False)) or (
                    raw_vib is True
                    or str(raw_vib).strip().upper() in ("VIBRATION DETECTED", "DETECTED", "HIGH", "TRUE", "1")
                )

                door_triggered = bool(payload.get("door_alert", False)) or (self.door_status == "OPEN")

                if vib_triggered and not self.vibration_alert_latched:
                    self.vibration_alert_latched = True
                    self._add_event_locked("VIBRATION_DETECTED", "Vibration detected", severity="danger")
                    if not self._notified_vibration_alert:
                        self._notified_vibration_alert = True
                        pending_alerts.append(
                            (
                                "VIBRATION_ALERT",
                                "VIBRATION ALERT — Smart Home Security",
                                "Vibration detected by SW-420 sensor while AWAY MODE is active! Alarm buzzer activated.",
                            )
                        )

                if door_triggered and not self.door_alert_latched:
                    self.door_alert_latched = True
                    if not self._notified_door_alert:
                        self._notified_door_alert = True
                        pending_alerts.append(
                            (
                                "DOOR_OPEN_ALERT",
                                "DOOR OPEN ALERT — Smart Home Security",
                                "Door opened while AWAY MODE is active! Alarm buzzer activated.",
                            )
                        )

                self.vibration_status = (
                    "VIBRATION DETECTED" if self.vibration_alert_latched else "NORMAL"
                )
                self.alarm_status = _compute_alarm_status(
                    self.door_alert_latched, self.vibration_alert_latched
                )

                if prev_alarm == "SYSTEM SECURE" and self.alarm_status != "SYSTEM SECURE":
                    self._add_event_locked(
                        "ALARM_ACTIVATED",
                        f"Alarm activated ({self.alarm_status})",
                        severity="danger",
                    )

                raw_buzzer = payload.get("buzzer")
                esp_buzzer_on = raw_buzzer is True or str(raw_buzzer).strip().upper() in ("ON", "TRUE", "1")
                self.buzzer_status = (
                    "ON"
                    if (self.door_alert_latched or self.vibration_alert_latched or esp_buzzer_on)
                    else "OFF"
                )
                self.oled_active = bool(payload.get("oled_active", True))

            # Process command acknowledgment if included
            ack_id = payload.get("ack_id")
            if ack_id:
                ack_id_str = str(ack_id)
                ack_status = str(payload.get("ack_status", "OK")).strip().upper()
                ack_message = payload.get("ack_message")
                self.command_acks[ack_id_str] = {
                    "ack_status": ack_status,
                    "ack_message": str(ack_message) if ack_message else None,
                    "received_at": time.monotonic(),
                }
                if self.pending_command and self.pending_command["id"] == ack_id_str:
                    self.pending_command = None
                self._cond.notify_all()

            cmd_info = (
                {
                    "command": self.pending_command["command"],
                    "command_id": self.pending_command["id"],
                }
                if self.pending_command
                else {"command": "NONE", "command_id": None}
            )

            result = {
                "success": True,
                "pending_command": cmd_info,
                "data": self._snapshot_locked(),
            }

        self._dispatch_notifications(pending_alerts)
        return result

    def request_arm(self) -> tuple[int, dict[str, Any]]:
        with self._lock:
            self.refresh_connection_locked()

            if not self.esp32_connected:
                return 503, {
                    "success": False,
                    "code": "ESP32_DISCONNECTED",
                    "message": "ESP32 is disconnected. Connect the controller before enabling security.",
                    "data": self._snapshot_locked(),
                }

            if self.pending_command is not None:
                return 409, {
                    "success": False,
                    "code": "COMMAND_IN_PROGRESS",
                    "message": "Another command is already being processed by the ESP32. Please wait.",
                    "data": self._snapshot_locked(),
                }

            if self.mode == "AWAY":
                return 200, {
                    "success": True,
                    "code": "ALREADY_ARMED",
                    "message": "Security monitoring is already enabled (AWAY MODE).",
                    "data": self._snapshot_locked(),
                }

            cmd_id = uuid.uuid4().hex[:12]
            self.pending_command = {
                "id": cmd_id,
                "command": "ARM",
                "created_at": time.monotonic(),
            }
            self._cond.notify_all()

            deadline = time.monotonic() + self._command_timeout
            while cmd_id not in self.command_acks:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not self.esp32_connected:
                    break
                self._cond.wait(timeout=remaining)

            if self.pending_command and self.pending_command["id"] == cmd_id:
                self.pending_command = None

            ack = self.command_acks.pop(cmd_id, None)
            if ack is None:
                return 504, {
                    "success": False,
                    "code": "ESP32_TIMEOUT",
                    "message": "ESP32 did not respond to the enable command in time.",
                    "data": self._snapshot_locked(),
                }

            if ack["ack_status"] == "REJECTED":
                msg = ack["ack_message"] or "PLEASE CLOSE THE DOOR"
                self._add_event_locked("ARM_REJECTED", f"Arm rejected: {msg}", severity="warning")
                return 409, {
                    "success": False,
                    "code": "DOOR_OPEN",
                    "message": msg,
                    "data": self._snapshot_locked(),
                }

            return 200, {
                "success": True,
                "code": "ARMED",
                "message": "Security monitoring enabled. System is in AWAY MODE.",
                "data": self._snapshot_locked(),
            }

    def request_disarm(self) -> tuple[int, dict[str, Any]]:
        with self._lock:
            self.refresh_connection_locked()

            if not self.esp32_connected:
                return 503, {
                    "success": False,
                    "code": "ESP32_DISCONNECTED",
                    "message": "ESP32 is disconnected. Cannot send disable command to hardware.",
                    "data": self._snapshot_locked(),
                }

            if self.pending_command is not None:
                return 409, {
                    "success": False,
                    "code": "COMMAND_IN_PROGRESS",
                    "message": "Another command is already being processed by the ESP32. Please wait.",
                    "data": self._snapshot_locked(),
                }

            if (
                self.mode == "HOME"
                and not self.door_alert_latched
                and not self.vibration_alert_latched
                and self.buzzer_status == "OFF"
            ):
                return 200, {
                    "success": True,
                    "code": "ALREADY_DISARMED",
                    "message": "Security monitoring is already disabled (HOME MODE).",
                    "data": self._snapshot_locked(),
                }

            cmd_id = uuid.uuid4().hex[:12]
            self.pending_command = {
                "id": cmd_id,
                "command": "DISARM",
                "created_at": time.monotonic(),
            }
            self._cond.notify_all()

            deadline = time.monotonic() + self._command_timeout
            while cmd_id not in self.command_acks:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not self.esp32_connected:
                    break
                self._cond.wait(timeout=remaining)

            if self.pending_command and self.pending_command["id"] == cmd_id:
                self.pending_command = None

            ack = self.command_acks.pop(cmd_id, None)
            if ack is None:
                return 504, {
                    "success": False,
                    "code": "ESP32_TIMEOUT",
                    "message": "ESP32 did not confirm the disable command in time.",
                    "data": self._snapshot_locked(),
                }

            return 200, {
                "success": True,
                "code": "DISARMED",
                "message": "Security disabled. Buzzer stopped and alerts cleared.",
                "data": self._snapshot_locked(),
            }


def create_app(
    esp32_timeout: float = ESP32_TIMEOUT_SECONDS,
    command_timeout: float = COMMAND_ACK_TIMEOUT_SECONDS,
    start_watchdog: bool = True,
    notifier: FCMNotificationService | None = None,
    async_notifications: bool = True,
) -> Flask:
    app = Flask(__name__)
    fcm_service = notifier or FCMNotificationService()
    state = SecuritySystemState(
        esp32_timeout=esp32_timeout,
        command_timeout=command_timeout,
        notifier=fcm_service,
        async_notifications=async_notifications,
    )
    app.extensions["security_state"] = state
    app.extensions["fcm_service"] = fcm_service

    if start_watchdog:
        def _watchdog() -> None:
            while True:
                time.sleep(1.0)
                with state._lock:
                    state.refresh_connection_locked()

        thread = threading.Thread(target=_watchdog, name="esp32-watchdog", daemon=True)
        thread.start()

    @app.route("/")
    def index():
        return render_template("index.html")

    @app.route("/api/status", methods=["GET"])
    def api_status():
        return jsonify({"success": True, "data": state.get_snapshot()}), 200

    @app.route("/api/arm", methods=["POST"])
    def api_arm():
        status_code, payload = state.request_arm()
        return jsonify(payload), status_code

    @app.route("/api/disarm", methods=["POST"])
    def api_disarm():
        status_code, payload = state.request_disarm()
        return jsonify(payload), status_code

    @app.route("/api/esp32/data", methods=["POST"])
    def api_esp32_data():
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            return (
                jsonify(
                    {
                        "success": False,
                        "code": "INVALID_PAYLOAD",
                        "message": "Expected JSON object from ESP32.",
                    }
                ),
                400,
            )

        result = state.ingest_esp32_data(payload, request.remote_addr)
        return jsonify(result), 200

    @app.route("/api/esp32/command", methods=["GET"])
    def api_esp32_command():
        result = state.get_pending_command(request.remote_addr)
        return jsonify(result), 200

    @app.route("/firebase-messaging-sw.js", methods=["GET"])
    def firebase_messaging_sw():
        web_cfg = fcm_service.get_public_web_config()
        sw_script = render_template(
            "firebase-messaging-sw.js",
            firebase_config=web_cfg.get("firebase_config", {}),
            client_configured=web_cfg.get("client_configured", False),
        )
        return Response(
            sw_script,
            mimetype="application/javascript",
            headers={
                "Service-Worker-Allowed": "/",
                "Cache-Control": "no-store",
            },
        )

    @app.route("/api/notifications/config", methods=["GET"])
    def api_notifications_config():
        return jsonify({"success": True, "data": fcm_service.get_public_web_config()}), 200

    @app.route("/api/notifications/register", methods=["POST"])
    def api_notifications_register():
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict) or not payload.get("token"):
            return jsonify({"success": False, "message": "Missing FCM token."}), 400
        try:
            res = fcm_service.register_token(
                token=str(payload["token"]),
                device_name=str(payload.get("device_name", "")) or None,
            )
            return jsonify({"success": True, "data": res}), 200
        except ValueError as exc:
            return jsonify({"success": False, "message": str(exc)}), 400

    @app.route("/api/notifications/unregister", methods=["POST"])
    def api_notifications_unregister():
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict) or not payload.get("token"):
            return jsonify({"success": False, "message": "Missing FCM token."}), 400
        res = fcm_service.unregister_token(str(payload["token"]))
        return jsonify({"success": True, "data": res}), 200

    @app.route("/api/notifications/test", methods=["POST"])
    def api_notifications_test():
        if fcm_service.get_registered_count() == 0:
            return (
                jsonify(
                    {
                        "success": False,
                        "message": "No Android/browser device is registered for push notifications yet.",
                    }
                ),
                400,
            )
        if not fcm_service.is_server_ready():
            cfg = fcm_service.get_public_web_config()
            return (
                jsonify(
                    {
                        "success": False,
                        "message": cfg.get("server_status_message")
                        or "Firebase Admin SDK is not configured on the server.",
                    }
                ),
                503,
            )
        res = fcm_service.send_security_alert(
            event_type="TEST_ALERT",
            title="Test Alert — Smart Home Security",
            body="Background push notifications are active on your device.",
        )
        ok = res.get("sent", 0) > 0
        return jsonify({"success": ok, "data": res}), (200 if ok else 502)

    @app.errorhandler(404)
    def not_found(_err):
        if request.path.startswith("/api/"):
            return jsonify({"success": False, "code": "NOT_FOUND", "message": "Endpoint not found."}), 404
        return render_template("index.html"), 404

    @app.errorhandler(405)
    def method_not_allowed(_err):
        return jsonify({"success": False, "code": "METHOD_NOT_ALLOWED", "message": "Method not allowed."}), 405

    return app


app = create_app()

if __name__ == "__main__":
    host = os.environ.get("FLASK_HOST", "0.0.0.0")
    port = int(os.environ.get("FLASK_PORT", "5001"))
    debug = os.environ.get("FLASK_DEBUG", "false").lower() == "true"
    logger.info("Starting Smart Home Security server on %s:%s", host, port)
    app.run(host=host, port=port, debug=debug, threaded=True)
