"""受験票。職員の画面(Apps Script)が作って署名し、ここでは確かめるだけ。

形: base64url(JSON) + "." + base64url(HMAC-SHA256)。暗号化ではないので、秘密の情報は入れない。
"""
import base64
import binascii
import hashlib
import hmac
import time
from typing import Literal

from pydantic import BaseModel, Field, ValidationError, model_validator

from . import config


MAX_AHEAD = 2 * 3600 + 300  # 受験票は長くて2時間。これより先の期限のものは受け付けない


class Ticket(BaseModel):
    kind: Literal["exam", "practice"]
    title: str = Field(min_length=1, max_length=60)
    level: Literal["A1", "A2", "B1", "B2", "C1"]
    minutes: int = Field(ge=3, le=30)
    expires: float
    plan: str = Field(default="", max_length=40)  # 試験ID。参加者リストから行った試験だけ
    # 試験だけ。学生台帳の値
    sid: str = ""
    wsdb: str = ""
    name: str = ""
    nick: str = ""
    cls: str = ""

    @model_validator(mode="after")
    def _exam_has_student(self):
        if self.kind == "exam" and not (self.sid and self.name):
            raise ValueError("試験の受験票に学生がありません")
        return self


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def _sign(body: str) -> str:
    if len(config.TICKET_SECRET) < 32:
        raise RuntimeError("TICKET_SECRET を32文字以上で設定してください")
    return _b64(hmac.new(config.TICKET_SECRET.encode(), body.encode(), hashlib.sha256).digest())


def issue(ticket: Ticket) -> str:
    """テスト用。本番では gas/Code.gs の ticket_ が同じ形で作る。"""
    body = _b64(ticket.model_dump_json().encode())
    return f"{body}.{_sign(body)}"


def read(token: str) -> Ticket | None:
    body, _, sig = token.partition(".")
    if not hmac.compare_digest(sig.encode(), _sign(body).encode()):
        return None
    try:
        ticket = Ticket.model_validate_json(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))
    except (ValidationError, binascii.Error):
        return None
    return ticket if 0 < ticket.expires - time.time() <= MAX_AHEAD else None
