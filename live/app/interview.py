"""ブラウザと Gemini Live をつなぎ、面接の進行を管理する。"""
import asyncio
import logging
import time
from typing import Awaitable, Callable, Literal

import numpy as np
from google.genai import types
from pydantic import BaseModel

from . import config, protocol
from .recorder import RATE, Recorder

log = logging.getLogger(__name__)

SILENCE_NUDGE = 9.0  # 面接官が話し終えてから、学生が黙っていれば助け船を出すまでの秒数
OVERRUN = 30.0  # 終わりの時刻に学生が話していたら、最大で待つ秒数
QUIET_LEVEL = 400  # これ以上の音量は、学生が話している(かもしれない)とみなす


class Turn(BaseModel):
    role: Literal["examiner", "student"]
    text: str
    at: float  # 開始からの秒数


class Direction(BaseModel):
    floor: Literal["A1", "A2", "B1", "B2", "C1"]
    ceiling: Literal["未確認", "A1", "A2", "B1", "B2", "C1"]
    move: Literal["level_check", "probe"]
    instruction: str


def format_log(turns: list[Turn]) -> str:
    names = {"examiner": "面接官", "student": "学生"}
    return "\n".join(f"{int(t.at) // 60}:{int(t.at) % 60:02d} {names[t.role]}: {t.text}" for t in turns)


class Interview:
    def __init__(self, client, call_name: str, level: str, minutes: int,
                 send_json: Callable[[dict], Awaitable], send_audio: Callable[[bytes], Awaitable]):
        self.client = client
        self.call_name = call_name
        self.start_level = level
        self.level = level  # 今のところの下限の見立て
        self.total = minutes * 60
        self.send_json = send_json
        self.send_audio = send_audio

        self.mic: asyncio.Queue[bytes] = asyncio.Queue(maxsize=250)
        self.stop = asyncio.Event()  # 学生が終了を押した、または接続が切れた
        self.recorder = Recorder()
        self.turns: list[Turn] = []
        self.directions: list[Direction] = []
        self.stage = "warmup"
        self.started = 0.0
        self.completed = False
        self.elapsed_at_end = 0.0

        self._handle: str | None = None
        self._examiner_open = False  # 面接官の発話が続いている
        self._examiner_turns = 0  # 面接官が話し終えた回数
        self._notes: list[str] = []
        self._director: asyncio.Task | None = None
        self._student_turns_seen = 0
        self._last_heard = 0.0  # 学生の声が最後に聞こえた時刻
        self._last_nudge = 0.0
        self._closed = asyncio.Event()

    # --- 時間 ---
    @property
    def elapsed(self) -> float:
        return time.monotonic() - self.started if self.started else 0.0

    def push_mic(self, pcm: bytes) -> None:
        """遅れがたまったら古い音を捨てる。会話の遅れを増やさないため。"""
        if self.mic.full():
            self.mic.get_nowait()
        self.mic.put_nowait(pcm)

    # --- 接続 ---
    def _connect_config(self) -> types.LiveConnectConfig:
        return types.LiveConnectConfig(
            response_modalities=[types.Modality.AUDIO],
            system_instruction=protocol.system_prompt(self.call_name, self.start_level),
            speech_config=types.SpeechConfig(
                language_code="ja-JP",
                voice_config=types.VoiceConfig(
                    prebuilt_voice_config=types.PrebuiltVoiceConfig(voice_name=config.VOICE)),
            ),
            input_audio_transcription=types.AudioTranscriptionConfig(),
            output_audio_transcription=types.AudioTranscriptionConfig(),
            realtime_input_config=types.RealtimeInputConfig(
                automatic_activity_detection=types.AutomaticActivityDetection(
                    start_of_speech_sensitivity=types.StartSensitivity.START_SENSITIVITY_LOW,
                    end_of_speech_sensitivity=types.EndSensitivity.END_SENSITIVITY_LOW,
                    silence_duration_ms=protocol.SILENCE_MS[self.start_level],
                )),
            context_window_compression=types.ContextWindowCompressionConfig(sliding_window=types.SlidingWindow()),
            session_resumption=types.SessionResumptionConfig(handle=self._handle),
        )

    async def run(self) -> None:
        """面接を最後まで行う。続けられない障害のときだけ例外を出す。"""
        try:
            await self._run()
        finally:
            self.elapsed_at_end = self.elapsed
            self.completed = self._closed.is_set()
            if self._director:
                self._director.cancel()

    async def _run(self) -> None:
        failures = 0
        while not self.stop.is_set() and not self._closed.is_set():
            connected_at = time.monotonic()
            try:
                async with self.client.aio.live.connect(
                        model=config.LIVE_MODEL, config=self._connect_config()) as session:
                    await self._greet(session)
                    await self._serve(session)
            except Exception as e:  # SDK は切断を複数の例外型で出す
                if time.monotonic() - connected_at > 30:
                    failures = 0
                failures += 1
                log.warning("Live 接続が切れました (%d回目): %r", failures, e)
                if failures >= 3 or not self.started:
                    raise
                await self.send_json({"type": "reconnecting"})
                await asyncio.sleep(failures)
            finally:
                self._examiner_open = False

    async def _greet(self, session) -> None:
        if not self.started:
            self.started = time.monotonic()
            self._last_heard = self.started
            await self.send_json({"type": "started", "seconds": self.total})
            await self._say(session, protocol.OPENING)
            return
        await self.send_json({"type": "reconnected"})
        if self._handle is None:
            recent = format_log(self.turns[-12:])
            await self._say(session, "[進行メモ] 通信が切れたため、面接の途中から再開します。あいさつや自己紹介は"
                                     f"くり返さず、続きから話してください。直前までの会話:\n{recent}")

    async def _serve(self, session) -> None:
        tasks = [asyncio.create_task(c) for c in
                 (self._uplink(session), self._downlink(session), self._conduct(session),
                  self.stop.wait(), self._closed.wait())]
        try:
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for t in done:
                t.result()  # 失敗していれば例外を上げ、run() が再接続する
        finally:
            for t in tasks:
                t.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    async def _say(self, session, note: str, reply: bool = True) -> None:
        await session.send_client_content(
            turns=types.Content(role="user", parts=[types.Part(text=note)]), turn_complete=reply)

    # --- 音声 ---
    async def _uplink(self, session) -> None:
        while True:
            pcm = await self.mic.get()
            self.recorder.add_mic(pcm)
            a = np.frombuffer(pcm, dtype="<i2").astype(np.float32)
            if len(a) and float(np.sqrt(np.mean(a * a))) > QUIET_LEVEL and not self.recorder.voice_playing:
                self._last_heard = time.monotonic()
            await session.send_realtime_input(audio=types.Blob(data=pcm, mime_type=f"audio/pcm;rate={RATE}"))

    async def _downlink(self, session) -> None:
        while True:
            got_any = False
            async for msg in session.receive():
                got_any = True
                if msg.session_resumption_update and msg.session_resumption_update.resumable:
                    self._handle = msg.session_resumption_update.new_handle or self._handle
                if msg.server_content:
                    await self._on_content(msg.server_content)
                if msg.go_away and not self._examiner_open:
                    raise ConnectionError("GoAway")
            if not got_any:
                raise ConnectionError("Live session closed")

    async def _on_content(self, c: types.LiveServerContent) -> None:
        if c.input_transcription and c.input_transcription.text:
            self._last_heard = time.monotonic()
            await self._add_student(c.input_transcription.text)
        for part in (c.model_turn.parts or []) if c.model_turn else []:
            if part.inline_data and part.inline_data.data:
                self._examiner_open = True
                self.recorder.add_voice(part.inline_data.data)
                await self.send_audio(part.inline_data.data)
        if c.output_transcription and c.output_transcription.text:
            await self._add_examiner(c.output_transcription.text)
        if c.interrupted:
            self.recorder.cut_voice()
            self._examiner_open = False
            await self.send_json({"type": "interrupted"})
        if c.turn_complete:
            self._examiner_open = False
            self._examiner_turns += 1
            self._ask_director()

    # --- 会話ログ ---
    async def _add_student(self, text: str) -> None:
        # 学生の文字起こしは、面接官の返事が始まった後に届くことがある。その場合は返事の前に入れる。
        late = self._examiner_open and self.turns and self.turns[-1].role == "examiner"
        i = len(self.turns) - 1 if late else len(self.turns)
        if i > 0 and self.turns[i - 1].role == "student":
            turn = self.turns[i - 1]
            turn.text += text
        else:
            turn = Turn(role="student", text=text, at=self.elapsed)
            self.turns.insert(i, turn)
        await self.send_json({"type": "caption", "role": "student", "text": turn.text})

    async def _add_examiner(self, text: str) -> None:
        self._examiner_open = True
        if self.turns and self.turns[-1].role == "examiner":
            self.turns[-1].text += text
        else:
            self.turns.append(Turn(role="examiner", text=text, at=self.elapsed))
        await self.send_json({"type": "caption", "role": "examiner", "text": self.turns[-1].text})

    # --- 進行 ---
    async def _conduct(self, session) -> None:
        while True:
            await asyncio.sleep(0.3)
            stage = protocol.stage_at(self.elapsed, self.total)
            if stage != self.stage:
                self.stage = stage
                self._notes = [] if stage == "end" else [protocol.stage_note(stage, self.level)]
            idle = not self._examiner_open and not self.recorder.voice_playing
            quiet = time.monotonic() - max(self._last_heard, self.started)

            if stage == "end":
                # 話の途中で切らない。ただし長くは延ばさない。
                if (idle and quiet > 2.0) or self.elapsed > self.total + OVERRUN:
                    await self._close(session)
                    return
                continue
            if self._notes and not self._examiner_open:
                await self._say(session, self._notes.pop(0), reply=False)
            if not idle:
                self._last_nudge = time.monotonic()
            elif quiet > SILENCE_NUDGE and time.monotonic() - self._last_nudge > SILENCE_NUDGE:
                self._last_nudge = time.monotonic()
                await self._say(session, protocol.SILENCE)

    async def _close(self, session) -> None:
        before = self._examiner_turns
        await self._say(session, protocol.CLOSING)
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            await asyncio.sleep(0.2)
            if self._examiner_turns > before and not self.recorder.voice_playing:
                break
        self._closed.set()

    def _ask_director(self) -> None:
        """学生が新しく話していれば、裏で次の一手を考える。会話は待たせない。"""
        n = sum(t.role == "student" for t in self.turns)
        if self.stage != "core" or n == self._student_turns_seen or (self._director and not self._director.done()):
            return
        self._student_turns_seen = n
        self._director = asyncio.create_task(self._direct())

    async def _direct(self) -> None:
        prompt = protocol.DIRECTOR_PROMPT.format(
            levels=protocol.director_levels(), elapsed=round(self.elapsed / 60, 1),
            total=self.total // 60, log=format_log(self.turns))
        try:
            res = await asyncio.wait_for(self.client.aio.models.generate_content(
                model=config.DIRECTOR_MODEL, contents=prompt,
                config=types.GenerateContentConfig(
                    response_mime_type="application/json", response_schema=Direction,
                    thinking_config=types.ThinkingConfig(thinking_level=types.ThinkingLevel.LOW))), 15)
            d = Direction.model_validate_json(res.text)
        except Exception as e:  # 指示がなくても面接官だけで会話は続けられる
            log.warning("進行役の判断に失敗しました: %r", e)
            return
        self.directions.append(d)
        self.level = d.floor
        if self.stage == "core":
            kind = "今の力を別の話題でも確かめる" if d.move == "level_check" else "一つ上の難しさを求める"
            self._notes = [f"[進行メモ] {kind}。{d.instruction}"]
