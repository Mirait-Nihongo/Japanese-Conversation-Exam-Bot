import asyncio
import io
import json
import subprocess
import time
import wave
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

from app import config, evaluator, interview, main, protocol, results, tickets
from app.recorder import Recorder
from tests.fake_gemini import FakeGemini, rating

config.TICKET_SECRET = "test-secret-test-secret-test-secret"
LOUD = (np.sin(np.arange(640) / 5) * 8000).astype("<i2").tobytes()
QUIET = bytes(1280)


def ticket(**kw):
    base = dict(kind="exam", title="期末", level="A2", minutes=10, expires=time.time() + 60, sid="2504001",
                wsdb="L2504-001", name="MIHON TARO", nick="タロウ", cls="D1組")
    return tickets.issue(tickets.Ticket(**{**base, **kw}))


def talk(gem, seconds=3.0, monkeypatch=None, speak=True, tick=None, endless=False, **kw):
    """数秒に縮めた面接を、WebSocket で最後まで行う。"""
    saved = []

    async def save(row):
        saved.append(dict(zip(results.HEADER, row)))
        return True

    real = interview.Interview.__init__

    def short(self, *a, **k):
        real(self, *a, **k)
        self.total = seconds
    monkeypatch.setattr(interview.Interview, "__init__", short)
    app = main.create_app(lambda: gem, save)
    got = []
    with TestClient(app) as c, c.websocket_connect("/ws") as ws:
        ws.send_json({"ticket": ticket(**kw), "call_name": "ジン"})
        i = 0
        import threading
        done = threading.Event()

        def mic():
            nonlocal i
            while not done.is_set():
                try:
                    ws.send_bytes(LOUD if speak and i % 30 < 14 and (endless or i * 0.02 < seconds) else QUIET)
                    if tick and i == tick:
                        ws.send_text("stop")
                except Exception:
                    return
                i += 1
                time.sleep(0.02)
        t = threading.Thread(target=mic)
        t.start()
        try:
            while True:
                m = ws.receive()
                if m["type"] == "websocket.close":
                    break
                got.append(json.loads(m["text"]) if m.get("text") else {"type": "audio"})
                if got[-1]["type"] in ("saved", "result", "error"):
                    break
        finally:
            done.set()
            t.join()
    return got, saved


def types_of(got):
    return [m["type"] for m in got]


def test_exam_runs_to_the_end_and_saves(monkeypatch):
    gem = FakeGemini()
    got, saved = talk(gem, 5, monkeypatch)
    assert got[-1] == {"type": "saved", "ok": True, "completed": True}
    assert "audio" in types_of(got)
    assert "caption" not in types_of(got) and "result" not in types_of(got)  # 学生の前の画面に出さない
    row = saved[0]
    assert (row["学籍番号"], row["氏名"], row["AI判定"], row["要確認"], row["面接の状態"]) == ("2504001", "MIHON TARO", "A2", "", "完了")
    assert "聞こえたまま: きのう ともだち 名古屋 いくました" in row["補いの記録"] and "補えば伝わる" in row["補いの記録"]
    assert row["通じやすさ"] == "ときどき補いが必要 / ときどき補いが必要" and "聞き返し2回" in row["面接官の助け"]
    assert "学生: " in row["会話ログ"] and "面接官: " in row["会話ログ"]
    sent = [n for n, _ in gem.notes]
    assert sent[0] == protocol.OPENING and sent[-1] == protocol.CLOSING
    assert any("役を決めて" in n for n in sent) and any("残りの時間" in n for n in sent)
    assert gem.deleted == ["files/x"]
    everything = str(gem.configs) + str(gem.notes) + str(gem.prompts)
    assert "タロウ" in everything and "MIHON" not in everything and "2504001" not in everything  # 氏名と番号は渡さない


def test_practice_shows_feedback_and_saves_nothing(monkeypatch):
    got, saved = talk(FakeGemini([rating()]), 3, monkeypatch, kind="practice", sid="", name="", nick="", wsdb="", cls="")
    assert got[-1]["type"] == "result" and got[-1]["result"]["good"] and "caption" in types_of(got)
    assert saved == []


def test_reconnects_after_drop(monkeypatch):
    gem = FakeGemini(drop_after=1)
    got, saved = talk(gem, 6, monkeypatch)
    assert "reconnecting" in types_of(got) and "reconnected" in types_of(got)
    assert len(gem.configs) == 2 and any("途中から再開" in n for n, _ in gem.notes)
    assert saved[0]["面接の状態"] == "完了"


def test_student_who_keeps_talking_is_not_cut_off_at_once(monkeypatch):
    monkeypatch.setattr(interview, "OVERRUN", 2.5)
    began = time.monotonic()
    got, _ = talk(FakeGemini(), 2, monkeypatch, endless=True)
    assert got[-1]["completed"] and time.monotonic() - began > 4.5


def test_stopping_early_still_saves(monkeypatch):
    got, saved = talk(FakeGemini(), 60, monkeypatch, tick=100)
    assert got[-1]["completed"] is False and saved[0]["面接の状態"] == "途中で終了"


def test_no_voice_is_not_recorded(monkeypatch):
    got, saved = talk(FakeGemini(), 60, monkeypatch, speak=False, tick=40)
    assert got[-1] == {"type": "error", "reason": "nospeech"} and not saved


def test_gemini_unreachable(monkeypatch):
    got, saved = talk(FakeGemini(connect_error=True), 3, monkeypatch)
    assert got[-1] == {"type": "error", "reason": "server"} and not saved


def test_rejects_bad_tickets():
    with TestClient(main.create_app(FakeGemini)) as c:
        good = ticket()
        assert c.post("/api/ticket", json={"ticket": good}).json()["name"] == "MIHON TARO"
        assert "level" not in c.post("/api/ticket", json={"ticket": good}).json()
        for bad in ("", "a.b", "あ.い", good[:-2] + "xx", "x" + good, ticket(expires=1), ticket(expires=time.time() + 86400)):
            assert c.post("/api/ticket", json={"ticket": bad}).status_code == 404
            with c.websocket_connect("/ws") as ws:
                ws.send_json({"ticket": bad})
                assert ws.receive_json() == {"type": "error", "reason": "ticket"}


def turns(n=60):
    return [interview.Turn(role="student", text="あ" * n, at=1)]


@pytest.mark.parametrize("ratings,level,review", [
    ([rating("B1"), rating("B1")], "B1", False),
    ([rating("B1"), rating("A2")], "A2", True),
    ([rating("B1", "低"), rating("B1")], "B1", True),
    ([rating("B1"), ValueError(), ValueError()], "B1", True),
    ([rating("B1"), rating("B1", clarity="しばしば補いが必要")], "B1", True),
])
def test_two_ratings(monkeypatch, ratings, level, review):
    real = asyncio.sleep
    monkeypatch.setattr(evaluator.asyncio, "sleep", lambda s: real(0))
    ev = asyncio.run(evaluator.evaluate(FakeGemini(ratings), turns(), b"", 2))
    assert (ev.status, ev.level, ev.needs_review) == ("判定", level, review)


def test_unratable_and_failed(monkeypatch):
    real = asyncio.sleep
    monkeypatch.setattr(evaluator.asyncio, "sleep", lambda s: real(0))
    assert asyncio.run(evaluator.evaluate(FakeGemini(), turns(5), b"", 2)).status == "判定不能"
    assert asyncio.run(evaluator.evaluate(FakeGemini([ValueError()] * 4), turns(), b"", 2)).status == "評価失敗"


def test_late_transcript_goes_before_the_reply():
    async def go():
        async def none(_): ...
        iv = interview.Interview(None, "x", "A2", 5, none, none)
        await iv._add_student("わたしは")
        await iv._add_examiner("そうですか")
        await iv._add_student("学生です")
        return [(t.role, t.text) for t in iv.turns]
    assert asyncio.run(go()) == [("student", "わたしは学生です"), ("examiner", "そうですか")]


def test_recording_keeps_real_timing():
    r = Recorder()
    r.add_mic(bytes(32000))  # 1秒
    r.add_voice(np.full(48000, 1000, "<i2").tobytes())  # 2秒分が一度に届く
    r.add_mic(bytes(16000))  # 0.5秒後にさえぎる
    r.cut_voice()
    r.add_mic(bytes(16000))
    with wave.open(io.BytesIO(r.wav())) as w:
        a = np.frombuffer(w.readframes(w.getnframes()), "<i2")
    assert len(a) == 32000 and not a[:16000].any() and (a[16000:24000] > 900).all() and not a[24000:].any()


def test_stages_in_order():
    seen = []
    for t in range(0, 101):
        s = protocol.stage_at(t, 100)
        if not seen or seen[-1] != s:
            seen.append(s)
    assert seen == ["warmup", "core", "roleplay", "core", "winddown", "end"]


def test_ticket_and_sheet_match_the_staff_app():
    """Apps Script が作る受験票をサーバーが読め、シートの見出しも両方で同じ。"""
    out = json.loads(subprocess.check_output(["node", str(Path(__file__).parent / "gas_test.js"), json.dumps(results.HEADER), config.TICKET_SECRET]))
    t = tickets.read(out["exam"])
    assert (t.kind, t.sid, t.name, t.nick, t.cls, t.level) == ("exam", "2504001", "MIHON TARO", "タロウ", "D1組", "B1")
    assert tickets.read(out["practice"]).kind == "practice"
    assert tickets.read(out["link"]) is None  # 先生が配るリンクの文字だけでは、会話を始められない
    t = tickets.read(out["inPlan"])  # 試験名と時間は、画面の値ではなく設定のとおり
    assert (t.plan, t.title, t.minutes, t.level, t.sid) == (out["plan"], "期末A", 10, "A1", "2604002")


def test_old_sheet_gets_missing_header():
    class Ws:
        def __init__(self, head):
            self.head, self.col_count = list(head), len(head)

        def row_values(self, _):
            return self.head

        def add_cols(self, n):
            self.col_count += n

        def update_cell(self, r, c, v):
            assert r == 1 and c <= self.col_count
            self.head[c - 1:c] = [v]

    for old in ("更新者", "試験ID"):  # 前の版と、その前の版のシート
        ws = Ws(results.HEADER[:results.HEADER.index(old) + 1])
        results._fit_header(ws)
        results._fit_header(ws)
        assert ws.head == results.HEADER
    for bad in ([], results.HEADER[:-1] + ["先生が足した列"], ["x"] + results.HEADER[1:]):
        with pytest.raises(RuntimeError):
            results._fit_header(Ws(bad))
