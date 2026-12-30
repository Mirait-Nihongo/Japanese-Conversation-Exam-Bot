import asyncio
import logging
from pathlib import Path

from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from google import genai
from pydantic import BaseModel, Field, ValidationError

from . import results, tickets
from .evaluator import evaluate
from .framework import ASPECTS
from .interview import Interview

logging.basicConfig(level=logging.INFO)
log = logging.getLogger(__name__)
STATIC = Path(__file__).parent / "static"


class Hello(BaseModel):
    ticket: str
    call_name: str = Field("", max_length=30)  # 練習だけ。学生が自分で入れる呼び名


class TicketIn(BaseModel):
    ticket: str


def make_client():
    return genai.Client(http_options={"api_version": "v1beta"})  # GEMINI_API_KEY を読む


def create_app(client_factory=make_client, save=results.save) -> FastAPI:
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    @app.get("/")
    def student_page():
        return FileResponse(STATIC / "index.html")

    @app.post("/api/ticket")
    def read_ticket(req: TicketIn):
        t = tickets.read(req.ticket)
        if not t:
            raise HTTPException(404)
        return t.model_dump(include={"kind", "title", "minutes", "sid", "wsdb", "name", "nick", "cls"})

    @app.websocket("/ws")
    async def ws(sock: WebSocket):
        await sock.accept()
        try:
            hello = Hello.model_validate(await asyncio.wait_for(sock.receive_json(), 10))
        except (ValidationError, ValueError, TimeoutError, KeyError, WebSocketDisconnect):
            return await _close(sock)
        ticket = tickets.read(hello.ticket)
        if not ticket:
            return await _close(sock, "ticket")
        practice = ticket.kind == "practice"
        # Gemini に渡すのは呼び名だけ。氏名と学籍番号は渡さない
        call_name = (hello.call_name if practice else ticket.nick) or "学生"

        async def send_json(data: dict):
            if data["type"] == "caption" and not practice:
                return  # 試験では字幕を出さない。学生が前にいて、画面を読めてしまうため
            try:
                await sock.send_json(data)
            except (RuntimeError, WebSocketDisconnect):
                pass  # 学生側が切れても、そこまでの評価と保存は続ける

        async def send_audio(pcm: bytes):
            try:
                await sock.send_bytes(pcm)
            except (RuntimeError, WebSocketDisconnect):
                pass

        try:
            client = client_factory()
        except Exception:
            log.exception("Gemini の準備に失敗しました")
            await send_json({"type": "error", "reason": "server"})
            return await _close(sock)
        iv = Interview(client, call_name, ticket.level, ticket.minutes, send_json, send_audio)
        reader = asyncio.create_task(_read(sock, iv))
        failed = False
        try:
            await iv.run()
        except Exception:
            log.exception("面接が中断しました")
            failed = True

        if not iv.completed and not any(t.role == "student" for t in iv.turns):
            await send_json({"type": "error", "reason": "server" if failed else "nospeech"})
        else:
            await send_json({"type": "evaluating"})
            ev = await evaluate(client, iv.turns, iv.recorder.wav(), raters=1 if practice else 2)
            if practice:
                await send_json({"type": "result", "status": ev.status, "level": ev.level, "result": _feedback(ev)})
            else:
                ok = await save(results.build_row(ticket, iv, ev))
                await send_json({"type": "saved", "ok": ok, "completed": iv.completed})
        reader.cancel()
        await _close(sock)

    app.mount("/static", StaticFiles(directory=STATIC), name="static")
    return app


def _feedback(ev) -> dict | None:
    r = ev.rating
    if not r:
        return None
    return {"good": r.student_good, "next": r.student_next, "can_do": r.can_do,
            "aspects": [{"name": n, "level": getattr(r, k).level, "comment": getattr(r, k).comment}
                        for k, n in ASPECTS.items()]}


async def _read(sock: WebSocket, iv: Interview) -> None:
    """ブラウザから届くもの: 音声(16kHz PCM)と、終了の合図。"""
    try:
        while True:
            msg = await sock.receive()
            if msg["type"] == "websocket.disconnect":
                break
            if pcm := msg.get("bytes"):
                if len(pcm) % 2 == 0 and len(pcm) <= 32000:
                    iv.push_mic(pcm)
            elif msg.get("text") == "stop":
                break
    except RuntimeError:
        pass
    iv.stop.set()


async def _close(sock: WebSocket, reason: str = "") -> None:
    try:
        if reason:
            await sock.send_json({"type": "error", "reason": reason})
        await sock.close()
    except (RuntimeError, WebSocketDisconnect):
        pass


app = create_app()
