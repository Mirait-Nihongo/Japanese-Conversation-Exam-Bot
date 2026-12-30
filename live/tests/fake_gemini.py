"""Gemini の代わり。学生の声が続いて止まると、文字起こしと返事の音声を返す。"""
import asyncio
import json
from contextlib import asynccontextmanager
from types import SimpleNamespace as NS

import numpy as np
from google.genai import types

ANSWERS = ["わたしはミャンマーからきました。いま大垣にすんでいます。", "日よう日はともだちと名古屋へ行きました。ラーメンを食べました。",
           "アルバイトはコンビニです。いそがしいですが、店長はやさしいですから、すきです。"]


def tone(sec, hz=220):
    t = np.arange(int(24000 * sec)) / 24000
    return (np.sin(2 * np.pi * hz * t) * 6000).astype("<i2").tobytes()


def rating(level="A2", confidence="高", clarity="ときどき補いが必要"):
    a = {"evidence": "友達と名古屋へ行きました", "level": level, "comment": "短い文で伝えられる"}
    gap = {"at": "1:20", "heard": "きのう ともだち 名古屋 いくました", "log_text": "昨日友達と名古屋へ行きました。", "meaning": "昨日、友達と名古屋へ行った",
           "cause": "文法・語の誤り", "clarity": "補えば伝わる", "counted": "A2の証拠には数え、B1の証拠には数えない"}
    return {"gaps": [gap], "clarity": clarity, "help_used": "聞き返し2回。やさしく言い直すと答えられた。", "floor_evidence": "休みの日の出来事を文で話せた", "ceiling_evidence": "理由の説明で文が短くなった", "functions": "説明する",
            "contexts": "日常", "text_type": "文", "range": a, "accuracy": a, "fluency": a, "interaction": a, "coherence": a,
            "pronunciation": "聞き取りやすい", "can_do": ["休みの日のことを話すことができる", "国や住んでいる町を言うことができる"],
            "level": level, "confidence": confidence, "confidence_reason": "話題が十分", "teacher_summary": "身近な話題は文で話せる。理由の説明が次の課題。",
            "student_good": ["友達（ともだち）との話を、よく話（はな）せました。"], "student_next": ["「〜から」を使（つか）って、理由（りゆう）を言（い）いましょう。"]}


class FakeSession:
    def __init__(self, gem):
        self.gem, self.q, self.loud, self.quiet, self.n = gem, asyncio.Queue(), 0, 0, 0

    async def send_client_content(self, *, turns, turn_complete=True):
        text = turns.parts[0].text
        self.gem.notes.append((text, turn_complete))
        if turn_complete:
            self.reply("ありがとうございました。これで終わりです。" if "時間になりました" in text else "こんにちは。お国はどちらですか。")

    async def send_realtime_input(self, *, audio):
        a = np.frombuffer(audio.data, dtype="<i2").astype(float)
        if np.sqrt((a * a).mean()) > 500:
            self.loud, self.quiet = self.loud + 1, 0
        else:
            self.quiet += 1
        if self.loud > 10 and self.quiet == 8:
            self.loud = 0
            self.put(input_transcription=types.Transcription(text=ANSWERS[self.n % len(ANSWERS)]))
            self.n += 1
            if self.gem.drop_after == self.n:
                self.gem.drop_after = None
                self.q.put_nowait(ConnectionError("drop"))
                return
            self.reply("そうですか。もう少し教えてください。")

    def put(self, **kw):
        self.q.put_nowait(types.LiveServerMessage(server_content=types.LiveServerContent(**kw)))

    def reply(self, text):
        self.put(output_transcription=types.Transcription(text=text))
        for _ in range(4):
            self.put(model_turn=types.Content(role="model", parts=[types.Part(inline_data=types.Blob(data=tone(0.2), mime_type="audio/pcm"))]))
        self.put(turn_complete=True)

    async def receive(self):
        while True:
            m = await self.q.get()
            if isinstance(m, Exception):
                raise m
            yield m
            if m.server_content.turn_complete:
                return


class FakeGemini:
    def __init__(self, ratings=None, drop_after=None, connect_error=False):
        self.notes, self.configs, self.prompts, self.deleted = [], [], [], []
        self.ratings = list(ratings or [rating(), rating()])
        self.drop_after, self.connect_error = drop_after, connect_error
        self.aio = NS(live=NS(connect=self.connect), models=NS(generate_content=self.generate),
                      files=NS(upload=self.upload, delete=self.delete))

    @asynccontextmanager
    async def connect(self, *, model, config):
        if self.connect_error:
            raise ConnectionError("no")
        self.configs.append(config)
        yield FakeSession(self)

    async def generate(self, *, model, contents, config):
        self.prompts.append(contents)
        if isinstance(contents, str):
            return NS(text=json.dumps({"floor": "A2", "ceiling": "未確認", "move": "probe", "instruction": "名古屋の話から、理由を話させる"}))
        r = self.ratings.pop(0)
        if isinstance(r, Exception):
            raise r
        return NS(text=json.dumps(r, ensure_ascii=False))

    async def upload(self, *, file, config):
        self.wav = file.read()
        return NS(name="files/x")

    async def delete(self, *, name):
        self.deleted.append(name)
