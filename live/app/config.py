import os

LIVE_MODEL = os.getenv("LIVE_MODEL", "gemini-live-1")
DIRECTOR_MODEL = os.getenv("DIRECTOR_MODEL", "gemini-3.8-flash")
RATER_MODEL = os.getenv("RATER_MODEL", "gemini-4-neon")
VOICE = os.getenv("VOICE", "Kore")

TICKET_SECRET = os.getenv("TICKET_SECRET", "")  # 職員の画面(Apps Script)と同じ合言葉
RESULT_SHEET_URL = os.getenv("RESULT_SHEET_URL", "")
GOOGLE_SERVICE_ACCOUNT_JSON = os.getenv("GOOGLE_SERVICE_ACCOUNT_JSON", "")
