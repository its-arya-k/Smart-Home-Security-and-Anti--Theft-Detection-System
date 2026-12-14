"""
Firebase Cloud Messaging (FCM) Push Notification Service

Handles server-side FCM initialization, persistent device token storage,
and high-priority Web Push alerts for AWAY MODE intrusion events.

Security:
- Private service-account credentials are loaded ONLY from environment variables
  (or a gitignored server-side JSON file path) and are NEVER exposed to the client.
- Public Firebase Web App config (apiKey, projectId, messagingSenderId, appId,
  vapidKey) is loaded from environment variables and never hardcoded.
"""

from __future__ import annotations

import json
import logging
import os
import threading
from datetime import datetime
from pathlib import Path
from typing import Any

logger = logging.getLogger("smart_home_security.notifications")

BASE_DIR = Path(__file__).resolve().parent
DEFAULT_TOKEN_STORE = BASE_DIR / "data" / "fcm_tokens.json"


def load_dotenv_file(env_path: Path | None = None) -> None:
    """Load simple KEY=VALUE pairs from .env without overriding real env vars."""
    path = env_path or (BASE_DIR / ".env")
    if not path.is_file():
        return
    try:
        for raw_line in path.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            key = key.strip()
            value = value.strip().strip('"').strip("'")
            if key and key not in os.environ:
                os.environ[key] = value
    except OSError as exc:
        logger.warning("Unable to read .env file %s: %s", path, exc)


def _now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


class FCMNotificationService:
    """Manages FCM device registrations and sends background Web Push alerts."""

    def __init__(self, token_store_path: Path | str | None = None) -> None:
        load_dotenv_file()
        self._lock = threading.RLock()
        self._token_store_path = Path(token_store_path or os.environ.get("FCM_TOKEN_STORE", DEFAULT_TOKEN_STORE))
        self._tokens: dict[str, dict[str, Any]] = {}
        self._firebase_app = None
        self._firebase_init_error: str | None = None
        self._firebase_checked = False
        self._load_tokens()

    # ------------------------------------------------------------------
    # Token persistence
    # ------------------------------------------------------------------
    def _load_tokens(self) -> None:
        if not self._token_store_path.is_file():
            return
        try:
            raw = json.loads(self._token_store_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                self._tokens = {
                    str(k): dict(v)
                    for k, v in raw.items()
                    if isinstance(k, str) and isinstance(v, dict)
                }
        except (OSError, json.JSONDecodeError) as exc:
            logger.warning("Failed to load FCM token store: %s", exc)

    def _save_tokens_locked(self) -> None:
        try:
            self._token_store_path.parent.mkdir(parents=True, exist_ok=True)
            self._token_store_path.write_text(
                json.dumps(self._tokens, indent=2),
                encoding="utf-8",
            )
        except OSError as exc:
            logger.error("Failed to persist FCM token store: %s", exc)

    def register_token(self, token: str, device_name: str | None = None) -> dict[str, Any]:
        clean_token = (token or "").strip()
        if not clean_token or len(clean_token) < 20:
            raise ValueError("Invalid FCM registration token.")

        with self._lock:
            now = _now_iso()
            existing = self._tokens.get(clean_token, {})
            self._tokens[clean_token] = {
                "token": clean_token,
                "device_name": (device_name or existing.get("device_name") or "Android Browser")[:80],
                "registered_at": existing.get("registered_at") or now,
                "updated_at": now,
            }
            self._save_tokens_locked()
            return {"registered_devices": len(self._tokens)}

    def unregister_token(self, token: str) -> dict[str, Any]:
        clean_token = (token or "").strip()
        with self._lock:
            removed = self._tokens.pop(clean_token, None) is not None
            if removed:
                self._save_tokens_locked()
            return {"removed": removed, "registered_devices": len(self._tokens)}

    def get_registered_count(self) -> int:
        with self._lock:
            return len(self._tokens)

    # ------------------------------------------------------------------
    # Configuration & Firebase Admin SDK setup
    # ------------------------------------------------------------------
    def get_public_web_config(self) -> dict[str, Any]:
        """Return only public Firebase Web App config (never private credentials)."""
        firebase_config = {
            "apiKey": os.environ.get("FIREBASE_API_KEY", "").strip(),
            "authDomain": os.environ.get("FIREBASE_AUTH_DOMAIN", "").strip(),
            "projectId": os.environ.get("FIREBASE_PROJECT_ID", "").strip(),
            "storageBucket": os.environ.get("FIREBASE_STORAGE_BUCKET", "").strip(),
            "messagingSenderId": os.environ.get("FIREBASE_MESSAGING_SENDER_ID", "").strip(),
            "appId": os.environ.get("FIREBASE_APP_ID", "").strip(),
        }
        vapid_key = os.environ.get("FIREBASE_VAPID_KEY", "").strip()

        required_present = all(
            [
                firebase_config["apiKey"],
                firebase_config["projectId"],
                firebase_config["messagingSenderId"],
                firebase_config["appId"],
                vapid_key,
            ]
        )

        return {
            "client_configured": required_present,
            "server_ready": self.is_server_ready(),
            "server_status_message": self._firebase_init_error or ("Ready" if self._firebase_app else "Not initialized"),
            "registered_devices": self.get_registered_count(),
            "vapid_key": vapid_key if required_present else "",
            "firebase_config": firebase_config if required_present else {},
        }

    def _ensure_firebase_initialized(self) -> bool:
        with self._lock:
            if self._firebase_app is not None:
                return True
            if self._firebase_checked and self._firebase_init_error is not None:
                return False

            self._firebase_checked = True
            try:
                import firebase_admin
                from firebase_admin import credentials
            except ImportError:
                self._firebase_init_error = "firebase-admin package is not installed."
                logger.warning(self._firebase_init_error)
                return False

            # Reuse default app if already initialized externally
            try:
                self._firebase_app = firebase_admin.get_app()
                self._firebase_init_error = None
                return True
            except ValueError:
                pass

            sa_json_env = os.environ.get("FIREBASE_SERVICE_ACCOUNT_JSON", "").strip()
            sa_path_env = (
                os.environ.get("FIREBASE_SERVICE_ACCOUNT_PATH", "").strip()
                or os.environ.get("GOOGLE_APPLICATION_CREDENTIALS", "").strip()
            )

            cred = None
            try:
                if sa_json_env:
                    cred = credentials.Certificate(json.loads(sa_json_env))
                elif sa_path_env:
                    resolved = Path(sa_path_env)
                    if not resolved.is_absolute():
                        resolved = BASE_DIR / resolved
                    if not resolved.is_file():
                        self._firebase_init_error = f"Service account file not found: {resolved}"
                        logger.warning(self._firebase_init_error)
                        return False
                    cred = credentials.Certificate(str(resolved))
                else:
                    self._firebase_init_error = (
                        "Firebase service-account credentials are not configured "
                        "(set FIREBASE_SERVICE_ACCOUNT_PATH or FIREBASE_SERVICE_ACCOUNT_JSON)."
                    )
                    return False

                self._firebase_app = firebase_admin.initialize_app(cred)
                self._firebase_init_error = None
                logger.info("Firebase Admin SDK initialized successfully.")
                return True
            except Exception as exc:  # noqa: BLE001
                self._firebase_init_error = f"Firebase initialization failed: {exc}"
                logger.error(self._firebase_init_error)
                return False

    def is_server_ready(self) -> bool:
        return self._ensure_firebase_initialized()

    # ------------------------------------------------------------------
    # Sending FCM Web Push Notifications
    # ------------------------------------------------------------------
    def send_security_alert(
        self,
        event_type: str,
        title: str,
        body: str,
        extra_data: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        """
        Send a high-priority data-only FCM Web Push notification to all registered devices.
        Using data-only payload lets firebase-messaging-sw.js display a single rich
        Android notification without duplicate banners.
        """
        with self._lock:
            tokens = list(self._tokens.keys())

        if not tokens:
            return {"sent": 0, "failed": 0, "reason": "No registered devices."}

        if not self._ensure_firebase_initialized():
            return {"sent": 0, "failed": len(tokens), "reason": self._firebase_init_error}

        from firebase_admin import messaging

        data_payload: dict[str, str] = {
            "event_type": str(event_type),
            "title": str(title),
            "body": str(body),
            "timestamp": _now_iso(),
            "tag": f"smart-home-security-{event_type.lower()}",
        }
        if extra_data:
            for k, v in extra_data.items():
                data_payload[str(k)] = str(v)

        message = messaging.MulticastMessage(
            tokens=tokens,
            data=data_payload,
            webpush=messaging.WebpushConfig(
                headers={
                    "Urgency": "high",
                    "TTL": "300",
                }
            ),
        )

        try:
            response = messaging.send_each_for_multicast(message)
        except Exception as exc:  # noqa: BLE001
            logger.error("FCM multicast send failed: %s", exc)
            return {"sent": 0, "failed": len(tokens), "reason": str(exc)}

        stale_tokens: list[str] = []
        for idx, send_resp in enumerate(response.responses):
            if not send_resp.success:
                err_name = type(send_resp.exception).__name__ if send_resp.exception else "UnknownError"
                logger.warning("FCM delivery failed for token[%d]: %s", idx, err_name)
                if err_name in ("UnregisteredError", "SenderIdMismatchError", "InvalidArgumentError"):
                    stale_tokens.append(tokens[idx])

        if stale_tokens:
            with self._lock:
                for tok in stale_tokens:
                    self._tokens.pop(tok, None)
                self._save_tokens_locked()
            logger.info("Removed %d invalid/unregistered FCM token(s).", len(stale_tokens))

        return {
            "sent": response.success_count,
            "failed": response.failure_count,
            "removed_stale": len(stale_tokens),
        }
