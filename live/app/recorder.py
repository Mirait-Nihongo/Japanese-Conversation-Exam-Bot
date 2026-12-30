"""学生と面接官の声を、実際に聞こえた時間の並びで1本の録音にする。"""
import io
import wave

import numpy as np

RATE = 16000


class Recorder:
    def __init__(self):
        self.mic: list[bytes] = []
        self.pos = 0  # マイクの時間(サンプル数)
        self.voice: list[tuple[int, np.ndarray]] = []
        self.voice_end = 0

    def add_mic(self, pcm: bytes) -> None:
        self.mic.append(pcm)
        self.pos += len(pcm) // 2

    def add_voice(self, pcm24k: bytes) -> None:
        src = np.frombuffer(pcm24k[: len(pcm24k) // 2 * 2], dtype="<i2").astype(np.float32)
        n = len(src) * 2 // 3
        if not n:
            return
        out = np.interp(np.arange(n) * 1.5, np.arange(len(src)), src).astype(np.int16)
        start = max(self.pos, self.voice_end)
        self.voice.append((start, out))
        self.voice_end = start + n

    def cut_voice(self) -> None:
        """面接官の声がさえぎられた。まだ流れていない部分を捨てる。"""
        self.voice = [(s, v[: self.pos - s]) for s, v in self.voice if s < self.pos]
        self.voice_end = min(self.voice_end, self.pos)

    @property
    def voice_playing(self) -> bool:
        return self.voice_end > self.pos

    def wav(self) -> bytes:
        mix = np.zeros(max(self.pos, self.voice_end), dtype=np.int32)
        mix[: self.pos] += np.frombuffer(b"".join(self.mic), dtype="<i2")
        for start, v in self.voice:
            mix[start : start + len(v)] += v
        buf = io.BytesIO()
        with wave.open(buf, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(RATE)
            w.writeframes(np.clip(mix, -32768, 32767).astype("<i2").tobytes())
        return buf.getvalue()
