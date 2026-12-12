import json

from velora_vision import settings as st
from velora_vision.settings import CameraSettings, Settings

TOKEN = "123456789:AAH" + "x" * 32


def sample() -> Settings:
    s = Settings(bot_token=TOKEN)
    s.cameras = [CameraSettings("c1", "Зал", "rtsp://admin:p%40ss@10.0.0.2:554/cam/realmonitor?channel=1", "Стол 1"),
                 CameraSettings("c2", "VIP", "rtsp://10.0.0.3/s")]
    return s


def test_roundtrip(tmp_path):
    st.save(tmp_path, sample())
    back = st.load(tmp_path)
    assert back.bot_token == TOKEN
    assert [(c.url, c.table) for c in back.cameras] == [(c.url, c.table) for c in sample().cameras]


def test_secrets_are_not_readable_in_the_file(tmp_path):
    st.save(tmp_path, sample())
    text = (tmp_path / st.FILE_NAME).read_text(encoding="utf-8")
    assert TOKEN not in text
    assert "p%40ss" not in text
    json.loads(text)  # still valid JSON


def test_damaged_file_does_not_stop_the_program(tmp_path):
    (tmp_path / st.FILE_NAME).write_text("{ not json", encoding="utf-8")
    s = st.load(tmp_path)
    assert s.bot_token == "" and s.cameras == []
    assert (tmp_path / (st.FILE_NAME + ".bad")).exists()


def test_save_leaves_no_temp_file(tmp_path):
    st.save(tmp_path, sample())
    assert [p.name for p in tmp_path.iterdir()] == [st.FILE_NAME]


def test_settings_of_the_old_version_still_open(tmp_path):
    """Zones, alerts and channels of version 1-2 are ignored; the token and the
    cameras are kept (their table has to be chosen once)."""
    old = {
        "version": 2,
        "bot_token": st.secrets_store.protect(TOKEN),
        "extra_chat_ids": "-1001",
        "clips_chat_id": "-1002",
        "zones": {"c1": {"1 Stol": [[0.1, 0.1], [0.9, 0.1], [0.5, 0.9]]}},
        "cameras": [{"id": "c1", "name": "Зал", "url": st.secrets_store.protect("rtsp://10.0.0.2/s"),
                     "anchor": "foot", "rotate": 90, "widen": True}],
        "autostart": True,
    }
    (tmp_path / st.FILE_NAME).write_text(json.dumps(old), encoding="utf-8")
    s = st.load(tmp_path)
    assert s.bot_token == TOKEN and s.autostart is True
    assert [(c.name, c.url, c.table) for c in s.cameras] == [("Зал", "rtsp://10.0.0.2/s", "")]


def test_problems_tell_what_is_missing():
    assert "токен" in Settings().problems()[0].lower()
    assert "камеры" in Settings(bot_token=TOKEN).problems()[0].lower()
    no_table = Settings(bot_token=TOKEN, cameras=[CameraSettings("c", "A", "rtsp://x/y")])
    assert "стол" in no_table.problems()[0].lower()
    assert sample().problems() == []


def test_the_first_default_of_36_hours_moves_to_24_once(tmp_path):
    old = {"version": 3, "keep_hours": 36, "bot_token": st.secrets_store.protect(TOKEN)}
    (tmp_path / st.FILE_NAME).write_text(json.dumps(old), encoding="utf-8")
    assert st.load(tmp_path).keep_hours == 24
    assert Settings().keep_hours == 24


def test_a_later_choice_of_hours_is_kept(tmp_path):
    s = Settings(bot_token=TOKEN, keep_hours=48)
    st.save(tmp_path, s)
    assert st.load(tmp_path).keep_hours == 48
    s.keep_hours = 36  # chosen on purpose after the change
    st.save(tmp_path, s)
    assert st.load(tmp_path).keep_hours == 36


def test_an_old_value_other_than_the_default_is_left_alone(tmp_path):
    (tmp_path / st.FILE_NAME).write_text(json.dumps({"version": 3, "keep_hours": 72}), encoding="utf-8")
    assert st.load(tmp_path).keep_hours == 72


def test_the_sydney_address_moves_to_frankfurt():
    from velora_vision.settings import DEFAULT_SUPABASE_URL, OLD_SUPABASE_URL, Settings
    assert "mgsykcsjfxmypbcwixgf" in DEFAULT_SUPABASE_URL
    assert Settings.from_json({"supabase_url": OLD_SUPABASE_URL}).supabase_url == DEFAULT_SUPABASE_URL
    assert Settings.from_json({"supabase_url": OLD_SUPABASE_URL + "/"}).supabase_url == DEFAULT_SUPABASE_URL
    other = "https://example.supabase.co"
    assert Settings.from_json({"supabase_url": other}).supabase_url == other
