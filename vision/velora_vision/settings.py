"""Everything the person types, kept in one JSON file in the user's AppData
folder. The bot token and the camera addresses (they contain the camera
password) are stored encrypted."""
from __future__ import annotations

import json
import os
import uuid
from dataclasses import dataclass, field
from pathlib import Path

from . import secrets_store

DEFAULT_SUPABASE_URL = "https://mgsykcsjfxmypbcwixgf.supabase.co"
# The project before the move to Frankfurt (December 2026): a saved address of
# it is moved to the new one when the settings are read.
OLD_SUPABASE_URL = "https://aatriitpqpwhdcehjzip.supabase.co"
FILE_NAME = "settings.json"
SETTINGS_VERSION = 4


@dataclass
class CameraSettings:
    id: str
    name: str
    url: str  # rtsp://user:password@ip/...; secret
    table: str = ""  # the table (as named in Velora Club) this camera looks at


@dataclass
class Settings:
    bot_token: str = ""
    supabase_url: str = DEFAULT_SUPABASE_URL
    cameras: list[CameraSettings] = field(default_factory=list)
    autostart: bool = False  # start with Windows
    run_on_open: bool = True  # begin working as soon as the program opens
    # The program's own recording of the cameras (see clips/local_record.py)
    local_record: bool = True
    keep_hours: int = 24  # how long the pieces are kept
    record_quality: str = "light"  # "light": the camera's light stream, "main": the main one
    records_dir: str = ""  # empty: the program's data folder
    max_gb: int = 60  # the recordings never take more than this
    # «Мой бот»: the owner's own Telegram bot (see personal_bot.py)
    my_bot_token: str = ""  # secret
    my_bot_owner: str = ""  # the owner's Telegram chat id, set by pairing

    # -- helpers ----------------------------------------------------------
    def new_camera_id(self) -> str:
        return uuid.uuid4().hex[:8]

    def camera(self, camera_id: str) -> CameraSettings | None:
        return next((c for c in self.cameras if c.id == camera_id), None)

    def problems(self) -> list[str]:
        """What stops the work from starting, in plain words."""
        out = []
        if not self.bot_token.strip():
            out.append("Не введён токен бота (вкладка «1. Бот»).")
        if not self.cameras:
            out.append("Не добавлено ни одной камеры (вкладка «2. Камеры»).")
        elif not any(c.table.strip() for c in self.cameras):
            out.append("Ни у одной камеры не выбран стол (вкладка «2. Камеры» → «Изменить»).")
        return out

    # -- file -------------------------------------------------------------
    def to_json(self) -> dict:
        return {
            "version": SETTINGS_VERSION,
            "bot_token": secrets_store.protect(self.bot_token),
            "supabase_url": self.supabase_url,
            "cameras": [
                {"id": c.id, "name": c.name, "url": secrets_store.protect(c.url), "table": c.table}
                for c in self.cameras
            ],
            "autostart": self.autostart,
            "run_on_open": self.run_on_open,
            "local_record": self.local_record,
            "keep_hours": self.keep_hours,
            "record_quality": self.record_quality,
            "records_dir": self.records_dir,
            "max_gb": self.max_gb,
            "my_bot_token": secrets_store.protect(self.my_bot_token),
            "my_bot_owner": self.my_bot_owner,
        }

    @classmethod
    def from_json(cls, data: dict) -> "Settings":
        d = cls()
        d.bot_token = secrets_store.unprotect(str(data.get("bot_token", "")))
        d.supabase_url = str(data.get("supabase_url") or DEFAULT_SUPABASE_URL)
        if d.supabase_url.rstrip("/") == OLD_SUPABASE_URL:
            d.supabase_url = DEFAULT_SUPABASE_URL
        d.cameras = [
            CameraSettings(
                id=str(c.get("id") or uuid.uuid4().hex[:8]),
                name=str(c.get("name") or "Камера"),
                url=secrets_store.unprotect(str(c.get("url", ""))),
                table=str(c.get("table") or ""),
            )
            for c in data.get("cameras") or []
        ]
        # Settings of the older versions (zones, alerts, clips to a channel)
        # are simply not read: the program no longer does those things.
        d.autostart = bool(data.get("autostart", False))
        d.run_on_open = bool(data.get("run_on_open", True))
        d.local_record = bool(data.get("local_record", True))
        try:
            d.keep_hours = min(168, max(2, int(data.get("keep_hours", d.keep_hours))))
        except (TypeError, ValueError):
            pass
        # The first default was 36 hours; clubs asked for 24 to keep the disk
        # free. A value saved by an older version moves once, a later choice stays.
        if int(data.get("version") or 1) < 4 and d.keep_hours == 36:
            d.keep_hours = 24
        d.record_quality = "main" if data.get("record_quality") == "main" else "light"
        d.records_dir = str(data.get("records_dir") or "")
        try:
            d.max_gb = min(2000, max(5, int(data.get("max_gb", d.max_gb))))
        except (TypeError, ValueError):
            pass
        d.my_bot_token = secrets_store.unprotect(str(data.get("my_bot_token", "")))
        d.my_bot_owner = str(data.get("my_bot_owner") or "")
        return d


def load(folder: Path) -> Settings:
    path = folder / FILE_NAME
    if not path.exists():
        return Settings()
    try:
        return Settings.from_json(json.loads(path.read_text(encoding="utf-8")))
    except (ValueError, TypeError, AttributeError):
        # A damaged file must not stop the program from opening; keep it
        # aside in case someone wants to look.
        try:
            path.replace(folder / (FILE_NAME + ".bad"))
        except OSError:
            pass
        return Settings()


def save(folder: Path, settings: Settings) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / FILE_NAME
    tmp = folder / (FILE_NAME + ".tmp")
    tmp.write_text(json.dumps(settings.to_json(), ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)  # never leaves a half-written file
