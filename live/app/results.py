"""結果をスプレッドシートに1行で保存する。"""
import asyncio
import datetime
import json
import logging
import uuid
from zoneinfo import ZoneInfo

import google.auth
import gspread
from google.oauth2 import service_account

from . import config
from .evaluator import Evaluation, aspect_cells, gap_text
from .framework import ASPECTS
from .interview import Interview, format_log
from .tickets import Ticket

log = logging.getLogger(__name__)

SHEET = "会話試験"
# 職員の画面(gas/Code.gs)も、この見出しの名前で読む。足すときは末尾に足す
HEADER = ["記録ID", "日時", "試験名", "学籍番号", "学籍番号（WSDB）", "氏名", "試験時のクラス", "始めのレベル",
          "AI判定", "要確認", "確認の理由", "各評価", "確信度", "下限の根拠", "上限の根拠", "機能", "場面・話題", "テキストの型",
          *ASPECTS.values(), "発音（参考）", "できたこと", "総評", "学生への助言", "会話時間（分）", "面接の状態",
          "進行の記録", "会話ログ", "最終判定", "先生のメモ", "更新日時", "更新者", "試験ID",
          "通じやすさ", "面接官の助け", "補いの記録"]
CELL_MAX = 49000  # スプレッドシートの1セルは5万字まで


def build_row(ticket: Ticket, iv: Interview, ev: Evaluation) -> list:
    r = ev.rating
    v = {
        "記録ID": uuid.uuid4().hex[:12],
        "日時": datetime.datetime.now(ZoneInfo("Asia/Tokyo")).strftime("%Y/%m/%d %H:%M"),
        "試験名": ticket.title, "学籍番号": ticket.sid, "学籍番号（WSDB）": ticket.wsdb, "氏名": ticket.name,
        "試験時のクラス": ticket.cls, "試験ID": ticket.plan, "始めのレベル": ticket.level,
        "AI判定": ev.level if ev.status == "判定" else ev.status,
        "要確認": "要確認" if ev.needs_review else "", "確認の理由": ev.review_reason, "各評価": " / ".join(ev.levels),
        "会話時間（分）": str(round(iv.elapsed_at_end / 60, 1)), "面接の状態": "完了" if iv.completed else "途中で終了",
        "進行の記録": "\n".join(f"下限{d.floor}/上限{d.ceiling} {'確かめる' if d.move == 'level_check' else '突き上げ'}: "
                              f"{d.instruction}" for d in iv.directions),
        "会話ログ": format_log(iv.turns),
    }
    if r:
        v |= {
            "確信度": f"{r.confidence} {r.confidence_reason}", "下限の根拠": r.floor_evidence, "上限の根拠": r.ceiling_evidence,
            "機能": r.functions, "場面・話題": r.contexts, "テキストの型": r.text_type,
            **dict(zip(ASPECTS.values(), aspect_cells(r))), "発音（参考）": r.pronunciation,
            "通じやすさ": ev.clarity, "面接官の助け": r.help_used, "補いの記録": gap_text(r),
            "できたこと": "\n".join(r.can_do), "総評": r.teacher_summary,
            "学生への助言": "\n".join(["良かった点", *r.student_good, "次の練習", *r.student_next]),
        }
    return [v.get(h, "")[:CELL_MAX] for h in HEADER]


def _append(row: list) -> None:
    scopes = ["https://www.googleapis.com/auth/spreadsheets"]
    if config.GOOGLE_SERVICE_ACCOUNT_JSON:
        creds = service_account.Credentials.from_service_account_info(
            json.loads(config.GOOGLE_SERVICE_ACCOUNT_JSON), scopes=scopes)
    else:
        creds, _ = google.auth.default(scopes=scopes)
    book = gspread.authorize(creds).open_by_url(config.RESULT_SHEET_URL)
    try:
        ws = book.worksheet(SHEET)
    except gspread.WorksheetNotFound:
        ws = book.add_worksheet(SHEET, rows=1, cols=len(HEADER))
        ws.append_row(HEADER)
    _fit_header(ws)
    # 学生の発話が「=」で始まっても数式にならないよう、そのままの文字で書く
    ws.append_row(row, value_input_option="RAW")


def _fit_header(ws) -> None:
    """見出しを確かめる。前の版で作ったシートには、足りない末尾の見出しだけを足す。"""
    head = ws.row_values(1)
    if len(head) < len(HEADER) and head and head == HEADER[: len(head)] and "更新者" in head:
        if ws.col_count < len(HEADER):
            ws.add_cols(len(HEADER) - ws.col_count)
        for i in range(len(head), len(HEADER)):
            ws.update_cell(1, i + 1, HEADER[i])
    elif head[: len(HEADER)] != HEADER:
        raise RuntimeError("シート「会話試験」の見出しが変わっています")


async def save(row: list) -> bool:
    for wait in (2, 5, 0):
        try:
            await asyncio.to_thread(_append, row)
            return True
        except Exception as e:
            log.warning("シートに保存できませんでした: %r", e)
            await asyncio.sleep(wait)
    # 試験結果を失わないための最後の手段。サーバーのログから先生が復元できる
    log.error("未保存の試験結果: %s", json.dumps(dict(zip(HEADER, row)), ensure_ascii=False))
    return False
