import streamlit as st
import json
import time
import datetime
import vertexai
from vertexai.generative_models import GenerativeModel
from google.cloud import speech
from google.cloud import texttospeech
from google.oauth2 import service_account
import gspread

# --- ページ設定 ---
st.set_page_config(page_title="日本語会話試験システム (Vertex AI)", page_icon="☁️", layout="wide")

# --- 定数・初期設定 ---
OPI_PHASES = {
    "warmup": "導入 (Warm-up)",
    "level_check": "レベルチェック",
    "probe": "突き上げ (Probe)",
    "wind_down": "終結 (Wind-down)"
}
PHASE_ORDER = ["warmup", "level_check", "level_check", "probe", "wind_down"]

# 【改良6】CEFRレベルごとの質問統制（語彙・文型の制約）
CEFR_GUIDELINES = {
    "A1": (
        "使用できる文型: 「〜です/ます/ました/たいです」「〜が好きです」「〜へ行きます」など初級前半のみ。"
        "話題: 名前、国、家族、食べ物、毎日の生活など、ごく身近なもの。"
        "一文は15文字程度まで。漢語やカタカナ語の多用は避け、ゆっくり答えられる質問にする。"
    ),
    "A2": (
        "使用できる文型: て形、た形、辞書形、ない形、「〜たことがあります」「〜たいと思います」「〜より〜のほうが」など初級文型全般。"
        "話題: 買い物、旅行、休みの日、学校生活など日常の具体的な話題。"
        "簡単な理由（どうしてですか）を尋ねてもよい。"
    ),
    "B1": (
        "普通体や複文（〜とき、〜ので、〜たら、〜そうです等）を使ってよい。"
        "話題: 経験談、将来の計画、身近な社会的話題（アルバイト、SNS、日本の生活で驚いたこと等）。"
        "理由や経緯の説明、簡単な意見を求める質問をする。"
    ),
    "B2": (
        "抽象的・社会的な話題（教育、環境、働き方、文化の違い等）を扱ってよい。"
        "意見とその根拠、仮定（もし〜なら）、比較対照、賛成/反対の立場の説明を求める質問をする。"
    ),
}

PHASE_INSTRUCTIONS = {
    "warmup": "緊張をほぐす導入フェーズ。目標レベルより一段やさしい、必ず答えられる質問（あいさつ・ごく身近な話題）をすること。",
    "level_check": "目標レベル相当の発話を引き出すフェーズ。目標レベルの文型・話題の範囲内で質問すること。",
    "probe": "突き上げフェーズ。目標レベルより一段高い発話（理由の説明、意見、比較など）が必要になる質問をすること。",
    "wind_down": "終結フェーズ。やさしく答えやすい質問で、安心して試験を終えられるようにすること。",
}

# 管理者パスワード
ADMIN_PASSWORD = st.secrets.get("ADMIN_PASSWORD", "admin")

# --- 認証関係 (Vertex AI & Google Cloud) ---
def get_gcp_credentials():
    if "gcp_service_account" in st.secrets:
        return service_account.Credentials.from_service_account_info(st.secrets["gcp_service_account"])
    return None

def init_vertex_ai():
    """Vertex AIの初期化"""
    creds = get_gcp_credentials()
    if creds:
        try:
            project_id = st.secrets["gcp_service_account"]["project_id"]
            vertexai.init(project=project_id, location="us-central1", credentials=creds)
            return True
        except Exception as e:
            st.error(f"Vertex AI 初期化エラー: {e}")
            return False
    return False

# --- AI生成関数 (Vertex AI Gemini) ---
def safe_generate_content(content_text, temperature=0.7):
    if not init_vertex_ai():
        return "システムエラー: Vertex AI APIが無効か、認証に失敗しました。"

    # 【改良3】現行モデルに統一（Flash優先で高速化）
    candidate_models = [
        "gemini-2.5-flash",   # 現行の高速モデル（推奨）
        "gemini-2.0-flash",   # フォールバック
        "gemini-2.5-pro"      # 高精度が必要な場合
    ]

    last_error = ""
    for model_name in candidate_models:
        try:
            model = GenerativeModel(model_name)
            response = model.generate_content(
                content_text,
                generation_config={"temperature": temperature, "max_output_tokens": 2048}
            )
            return response.text
        except Exception as e:
            last_error = str(e)
            continue

    return f"生成エラー: Vertex AIへの接続に失敗しました。\n詳細: {last_error}"

def parse_json_response(text):
    """Geminiの出力からJSONを取り出す（```jsonフェンス対応）"""
    try:
        cleaned = text.strip()
        if cleaned.startswith("```"):
            cleaned = cleaned.split("```")[1]
            if cleaned.startswith("json"):
                cleaned = cleaned[4:]
        start = cleaned.find("{")
        end = cleaned.rfind("}")
        if start != -1 and end != -1:
            cleaned = cleaned[start:end + 1]
        return json.loads(cleaned)
    except Exception:
        return None

# --- 音声合成 (Cloud TTS) ---
def text_to_speech(text, speed=1.0, pitch=0.0):
    creds = get_gcp_credentials()
    if not creds: return None

    client = texttospeech.TextToSpeechClient(credentials=creds)
    synthesis_input = texttospeech.SynthesisInput(text=text)

    voice = texttospeech.VoiceSelectionParams(
        language_code="ja-JP",
        name="ja-JP-Neural2-B"
    )

    audio_config = texttospeech.AudioConfig(
        audio_encoding=texttospeech.AudioEncoding.MP3,
        speaking_rate=speed,
        pitch=pitch
    )

    try:
        response = client.synthesize_speech(
            input=synthesis_input, voice=voice, audio_config=audio_config
        )
        return response.audio_content
    except Exception as e:
        st.error(f"音声合成エラー: {e}")
        return None

# --- 音声認識 (Cloud Speech) ---
def speech_to_text(audio_bytes):
    """【改良2】st.audio_inputのWebM(Opus)を直接認識。ffmpeg変換は不要。"""
    creds = get_gcp_credentials()
    if not creds: return None, "認証エラー"
    client = speech.SpeechClient(credentials=creds)

    config = speech.RecognitionConfig(
        encoding=speech.RecognitionConfig.AudioEncoding.WEBM_OPUS,
        sample_rate_hertz=48000,
        language_code="ja-JP",
        enable_automatic_punctuation=True,
        model="latest_long"
    )
    try:
        audio = speech.RecognitionAudio(content=audio_bytes)
        res = client.recognize(config=config, audio=audio)
        if not res.results: return None, "聞き取れませんでした"
        transcript = " ".join(r.alternatives[0].transcript for r in res.results)
        return transcript, None
    except Exception as e:
        return None, str(e)

# --- Gemini 質問生成 ---
def get_opi_question(cefr, phase, history, info, exam_context):
    history_text = "\n".join(
        [f"{'先生' if h['role'] == 'examiner' else '学生'}: {h['text']}"
         for h in history if h['role'] in ['examiner', 'student']]
    )

    if exam_context["is_exam"]:
        mode_instruction = f"これは試験です。対象クラス: {exam_context['class']}。試験官として一貫した態度で。"
    else:
        mode_instruction = "これは練習モードです。優しく会話をリードしてください。"

    # 【改良4】適応型の突き上げ：直前の回答の出来に応じて難度を調整
    adaptive_instruction = ""
    if history and phase in ("level_check", "probe"):
        adaptive_instruction = """
    【適応ルール】
    直前の学生の回答を観察して、次のように質問の難度を調整すること。
    - 回答が目標レベルの発話として十分（文が成立し、内容が展開できている）→ 少し難度を上げ、より説明や意見が必要な質問にする。
    - 回答が短い・不正確・質問とかみ合っていない → 難度を一段下げ、より具体的で答えやすい質問にする。同じ話題を簡単に言い換えてもよい。
    """

    prompt = f"""
    あなたは日本語学校のOPI形式会話試験の試験官です。
    {mode_instruction}
    相手: {info['name']} さん（目標レベル: {cefr}）
    現在のフェーズ: {OPI_PHASES[phase]}
    フェーズの目的: {PHASE_INSTRUCTIONS[phase]}

    【目標レベル（{cefr}）の質問統制】
    {CEFR_GUIDELINES.get(cefr, "")}
    {adaptive_instruction}
    【これまでの会話】
    {history_text if history_text else "（まだ会話は始まっていません）"}

    【指示】
    - 上記の統制・ルールに従い、次の質問を1つだけ作ること。
    - すでにした質問と同じ話題の繰り返しは避けること。
    - 短く自然な話し言葉で（50文字以内推奨）。
    - 質問文のみを出力すること。前置きや解説は不要。
    """

    return safe_generate_content(prompt)

# --- 【改良1・5】試験後の一括ルーブリック評価 ---
def evaluate_exam(history, cefr):
    dialogue = "\n".join(
        [f"{'先生' if h['role'] == 'examiner' else '学生'}: {h['text']}"
         for h in history if h['role'] in ['examiner', 'student']]
    )

    prompt = f"""
    あなたは日本語教育の専門家で、OPI形式会話試験の評価者です。
    以下の会話試験ログ全体を読み、学生の日本語会話力を評価してください。
    目標レベル: {cefr}

    【会話ログ】
    {dialogue}

    【評価基準】各項目を1〜5点で採点し、根拠を短く書くこと。
    - range: 語彙・文型の範囲（どの程度多様な表現を使えたか）
    - accuracy: 正確さ（文法・語彙の誤りの程度）
    - fluency: 流暢さ（発話の量・展開のスムーズさ）
    - interaction: やりとり（質問の理解、応答の適切さ）

    【出力形式】次のJSONのみを出力すること。前置き、解説、Markdownフェンスは一切不要。
    {{
      "judged_level": "A1/A2/B1/B2 のいずれか（実際の発話から判定した到達レベル）",
      "range": {{"score": 3, "comment": "20字程度"}},
      "accuracy": {{"score": 3, "comment": "20字程度"}},
      "fluency": {{"score": 3, "comment": "20字程度"}},
      "interaction": {{"score": 3, "comment": "20字程度"}},
      "overall": "100字程度の総評（良かった点と次の課題）"
    }}
    """

    raw = safe_generate_content(prompt, temperature=0.2)
    result = parse_json_response(raw)
    if result is None:
        # JSONとして読めなかった場合は生テキストを総評として返す
        result = {"judged_level": "-", "overall": raw,
                  "range": {}, "accuracy": {}, "fluency": {}, "interaction": {}}
    return result

def format_rubric_cell(item):
    if not item: return "-"
    return f"{item.get('score', '-')}/5 {item.get('comment', '')}"

# --- 保存処理 ---
def save_result(student_info, level, exam_context, evaluation):
    creds = get_gcp_credentials()
    if not creds: return False, "認証エラー"
    sheet_url = exam_context.get("sheet_url")
    if not sheet_url: return False, "URL未設定"

    try:
        scope = ['https://www.googleapis.com/auth/spreadsheets', 'https://www.googleapis.com/auth/drive']
        client = gspread.authorize(creds.with_scopes(scope))
        sheet = client.open_by_url(sheet_url).sheet1

        exam_name = f"{exam_context['year']} {exam_context['type']}" if exam_context['is_exam'] else "練習"

        # 【改良5】ルーブリックを列として構造化保存
        row = [
            datetime.datetime.now().strftime("%Y-%m-%d %H:%M"),
            exam_name, exam_context.get('class', '-'), student_info['class'],
            student_info['id'], student_info['name'],
            level,                                        # 目標レベル
            evaluation.get("judged_level", "-"),          # 判定レベル
            format_rubric_cell(evaluation.get("range")),      # 範囲
            format_rubric_cell(evaluation.get("accuracy")),   # 正確さ
            format_rubric_cell(evaluation.get("fluency")),    # 流暢さ
            format_rubric_cell(evaluation.get("interaction")),# やりとり
            evaluation.get("overall", "-")                # 総評
        ]
        sheet.append_row(row)
        return True, "保存しました"
    except Exception as e:
        return False, str(e)

def show_evaluation(evaluation):
    """評価結果の画面表示（練習モード用）"""
    c1, c2 = st.columns(2)
    with c1: st.metric("判定レベル", evaluation.get("judged_level", "-"))
    with c2: st.metric("目標レベル", st.session_state.cefr_level)

    rows = []
    labels = {"range": "範囲（語彙・文型）", "accuracy": "正確さ",
              "fluency": "流暢さ", "interaction": "やりとり"}
    for key, label in labels.items():
        item = evaluation.get(key) or {}
        rows.append({"観点": label, "点数": f"{item.get('score', '-')}/5",
                     "コメント": item.get("comment", "-")})
    st.table(rows)
    st.markdown(f"**総評:** {evaluation.get('overall', '-')}")


# ==========================================
# UI & ロジック
# ==========================================

if "history" not in st.session_state: st.session_state.history = []
if "exam_state" not in st.session_state: st.session_state.exam_state = "setting"
if "phase_index" not in st.session_state: st.session_state.phase_index = 0
if "exam_config" not in st.session_state: st.session_state.exam_config = {"is_exam": False}
if "latest_audio" not in st.session_state: st.session_state.latest_audio = None

# --- サイドバー ---
with st.sidebar:
    st.header("⚙️ システム設定 (Vertex AI)")
    mode = st.radio("モード", ["🐣 練習モード", "📝 試験モード"], index=0 if not st.session_state.exam_config["is_exam"] else 1)

    st.divider()
    st.subheader("🔊 音声設定")
    tts_speed = st.slider("話す速さ", 0.5, 2.0, 1.0, 0.1)
    tts_pitch = st.slider("声の高さ", -5.0, 5.0, 0.0, 1.0)

    if mode == "🐣 練習モード":
        st.session_state.exam_config = {"is_exam": False}
        st.info("練習モード: 終了後に評価を画面に表示します")

        st.divider()
        practice_level = st.selectbox("練習レベル", ["A1", "A2", "B1", "B2"], index=1)
        st.session_state.exam_config["level"] = practice_level

    elif mode == "📝 試験モード":
        st.divider()
        pwd = st.text_input("管理者パスワード", type="password")
        if pwd == ADMIN_PASSWORD:
            with st.form("exam_settings"):
                ex_year = st.number_input("年度", value=datetime.date.today().year)
                ex_type = st.selectbox("種別", ["中間", "期末"])
                ex_class = st.text_input("クラス")
                ex_cefr = st.selectbox("レベル", ["A1", "A2", "B1", "B2"])
                ex_url = st.text_input("シートURL")

                if st.form_submit_button("設定"):
                    st.session_state.exam_config = {
                        "is_exam": True, "year": ex_year, "type": ex_type,
                        "class": ex_class, "level": ex_cefr, "sheet_url": ex_url
                    }
                    st.session_state.exam_state = "setting"
                    st.session_state.history = []
                    st.rerun()

    st.divider()
    if st.button("リセット"):
        st.session_state.clear()
        st.rerun()

# --- メインエリア ---
if st.session_state.exam_config["is_exam"]:
    conf = st.session_state.exam_config
    st.title(f"📝 {conf['year']} {conf['type']}")
else:
    st.title("🗣️ 日本語会話れんしゅう")

# 1. 設定画面
if st.session_state.exam_state == "setting":
    st.markdown("### 受験者情報を入力してください")
    c1, c2, c3 = st.columns(3)
    with c1: s_class = st.text_input("クラス")
    with c2: s_id = st.text_input("番号")
    with c3: s_name = st.text_input("氏名")

    if s_name:
        if st.button("確認して次へ", type="primary"):
            st.session_state.student_info = {"name": s_name, "class": s_class, "id": s_id}
            st.session_state.cefr_level = st.session_state.exam_config.get("level", "A2")
            st.session_state.phase_index = 0
            st.session_state.exam_state = "ready"
            st.rerun()

# 2. 開始待機画面
elif st.session_state.exam_state == "ready":
    st.markdown(f"## こんにちは、{st.session_state.student_info['name']} さん。")
    st.divider()
    col1, col2, col3 = st.columns([1, 2, 1])
    with col2:
        if st.button("🔴 試験を開始する", type="primary", use_container_width=True):
            st.session_state.exam_state = "interview"
            current = PHASE_ORDER[0]
            with st.spinner("AIが質問を生成しています..."):
                q = get_opi_question(st.session_state.cefr_level, current, [], st.session_state.student_info, st.session_state.exam_config)
                st.session_state.history.append({"role": "examiner", "text": q, "phase": current})
                st.session_state.latest_audio = text_to_speech(q, tts_speed, tts_pitch)
                st.rerun()

# 3. 会話画面
elif st.session_state.exam_state == "interview":
    prog = (st.session_state.phase_index + 1) / len(PHASE_ORDER)
    st.progress(prog)

    last_q = st.session_state.history[-1]["text"]

    st.markdown(f"""
    <div style="background-color:#e8f0fe;padding:20px;border-radius:10px;margin-bottom:20px;">
        <h3 style="margin:0;">👮 先生: {last_q}</h3>
    </div>
    """, unsafe_allow_html=True)

    if st.session_state.latest_audio:
        st.audio(st.session_state.latest_audio, format="audio/mp3", autoplay=True)

    with st.expander("これまでの会話履歴"):
        for chat in st.session_state.history[:-1]:
            role = "👮" if chat["role"] == "examiner" else "🧑‍🎓"
            st.write(f"{role}: {chat['text']}")

    st.markdown("---")

    current_key = f"audio_recorder_{st.session_state.phase_index}"
    audio_val = st.audio_input("録音ボタンを押して話し、停止ボタンを押してください（自動送信）", key=current_key)

    if audio_val:
        with st.status("🔄 音声を解析しています...", expanded=True) as status:

            # 【改良2】ffmpeg変換なしでWebMを直接STTへ
            st.write("🎧 音声を文字に起こしています...")
            text, err = speech_to_text(audio_val.getvalue())

            if text:
                st.write(f"📝 聞き取り完了: 「{text}」")
                st.session_state.history.append({"role": "student", "text": text})

                # 【改良1】試験中の評価生成は行わない（終了後に一括評価）
                st.session_state.phase_index += 1
                if st.session_state.phase_index < len(PHASE_ORDER):
                    next_p = PHASE_ORDER[st.session_state.phase_index]
                    st.write("🤖 次の質問を生成中...")
                    next_q = get_opi_question(st.session_state.cefr_level, next_p, st.session_state.history, st.session_state.student_info, st.session_state.exam_config)
                    st.session_state.history.append({"role": "examiner", "text": next_q, "phase": next_p})

                    st.write("🗣️ 音声を生成中...")
                    st.session_state.latest_audio = text_to_speech(next_q, tts_speed, tts_pitch)

                    status.update(label="完了！次の質問へ進みます", state="complete", expanded=False)
                    time.sleep(1)
                    st.rerun()
                else:
                    st.session_state.exam_state = "finished"
                    st.rerun()
            else:
                status.update(label="聞き取れませんでした", state="error")
                st.error(f"音声が聞き取れませんでした。もう一度録音してください。（{err}）")

# 4. 終了・一括評価
elif st.session_state.exam_state == "finished":
    st.success("試験終了！おつかれさまでした。")

    # 【改良1・5】ここで初めて評価を一括生成
    if "evaluation" not in st.session_state:
        with st.spinner("AIが会話全体を評価しています..."):
            st.session_state.evaluation = evaluate_exam(
                st.session_state.history, st.session_state.cefr_level
            )

    evaluation = st.session_state.evaluation

    if st.session_state.exam_config["is_exam"]:
        # 試験モード: シートに保存し、学生には詳細を見せない
        if "saved" not in st.session_state:
            ok, msg = save_result(
                st.session_state.student_info, st.session_state.cefr_level,
                st.session_state.exam_config, evaluation
            )
            st.session_state.saved = True
            st.session_state.save_ok = ok
            st.session_state.save_msg = msg
        if st.session_state.get("save_ok"):
            st.info("結果を保存しました。先生の指示を待ってください。")
        else:
            st.error(f"保存エラー: {st.session_state.get('save_msg')}")
    else:
        # 練習モード: 評価を画面に表示
        st.balloons()
        show_evaluation(evaluation)
        with st.expander("会話履歴を見る"):
            for chat in st.session_state.history:
                role = "👮" if chat["role"] == "examiner" else "🧑‍🎓"
                st.write(f"{role}: {chat['text']}")

    if st.button("トップへ戻る"):
        st.session_state.clear()
        st.rerun()
