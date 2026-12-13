use std::path::Path;
use std::sync::Mutex;

use chrono::{DateTime, Local, SecondsFormat, TimeZone, Utc};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};

pub type Result<T> = std::result::Result<T, String>;

fn map_err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

/* ------------------------------------------------------------------ */
/* models                                                              */
/* ------------------------------------------------------------------ */

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: String,
    pub title: String,
    pub note: Option<String>,
    pub status: String,
    pub parent_id: Option<String>,
    pub sort_order: f64,
    /// Phase 3 の緊急度 / 重要度マトリックス用。0 = 低, 1 = 高。未分類は None。
    /// UI は後から載せるが、後方互換のマイグレーションを避けるため列は最初から持つ。
    pub urgency: Option<i64>,
    pub importance: Option<i64>,
    pub estimate_pomodoros: Option<i64>,
    pub actual_pomodoros: i64,
    pub due: Option<String>,
    /// 待ちの相手・要因 (「A 社の見積もり回答」など)
    pub waiting_for: Option<String>,
    /// いつまで待つか。過ぎたら催促する目安 (YYYY-MM-DD)
    pub waiting_until: Option<String>,
    pub created_at: String,
    pub completed_at: Option<String>,
    /// ゴミ箱に入れる前の状態。一時メモだったのかタスクだったのかを見分ける
    pub prev_status: Option<String>,
    /// 定型から追加したタスクなら、その定型の id
    pub routine_id: Option<String>,
    /// 完了したサブタスクを隠すか (親タスクごと)。完了したサブタスクが
    /// 溜まると、残っているものが埋もれる
    pub hide_done_subs: bool,
    /// 朝の整理などで「残す」「今日やる」と決めた日時。動いていない
    /// タスクとして何度も出てこないように、ここから数え直す
    pub touched_at: Option<String>,
    /// 属するプロジェクト。サブタスクは親と同じものを持つ (親に合わせて書く)
    pub project_id: Option<String>,
    /// 最後に集中で手を付けた日時 (記録から求める。保存はしない)
    pub last_worked_at: Option<String>,
}

/// 定型タスク。名前とメモの型で、手でタスクに追加するか、周期が付いて
/// いればその日に自動で追加される。
///
/// 「テンプレート」と「繰り返し」は分けない — 繰り返しは周期の付いた
/// テンプレートなので、データとしては 1 つの箱で済む。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Routine {
    pub id: String,
    pub title: String,
    pub note: Option<String>,
    /// none / daily / weekly / monthly
    pub period: String,
    /// weekly: 曜日 (0=日 … 6=土) を "1,3,5" のように。monthly: 日 "25"
    pub period_days: String,
    pub sort_order: f64,
    /// 最後に自動で追加した日 (YYYY-MM-DD)。同じ日に二重に追加しない
    pub last_spawned_on: Option<String>,
    pub created_at: String,
}

impl Routine {
    fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Routine {
            id: row.get("id")?,
            title: row.get("title")?,
            note: row.get("note")?,
            period: row.get("period")?,
            period_days: row.get("period_days")?,
            sort_order: row.get("sort_order")?,
            last_spawned_on: row.get("last_spawned_on")?,
            created_at: row.get("created_at")?,
        })
    }

    /// その日に追加すべきか。
    ///
    /// 毎日 / 毎週はその日だけ。逃した日の分は取り戻さない — 定型は
    /// 「その日にやる」ものなので、過ぎた日の「メール確認」を今日に
    /// 積んでも意味が無い。毎月だけは、その日を逃したら月内に 1 回だけ
    /// 追加する (月に 1 回のものは日付が多少ずれてもやる価値がある)。
    pub fn is_due_on(&self, day: chrono::NaiveDate) -> bool {
        use chrono::Datelike;
        match self.period.as_str() {
            "daily" => true,
            "weekly" => self
                .period_days
                .split(',')
                .filter_map(|d| d.trim().parse::<u32>().ok())
                .any(|d| d == day.weekday().num_days_from_sunday()),
            "monthly" => {
                let Some(dom) = self.period_days.trim().parse::<u32>().ok() else {
                    return false;
                };
                // 31 日指定で 30 日までの月なら、月末に読み替える
                let last = last_day_of_month(day);
                let target = dom.min(last);
                if day.day() < target {
                    return false;
                }
                // 今月まだ追加していなければ (当日でも、逃した後でも) 追加する
                match &self.last_spawned_on {
                    Some(s) => match chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d") {
                        Ok(d) => !(d.year() == day.year() && d.month() == day.month()),
                        Err(_) => true,
                    },
                    None => true,
                }
            }
            _ => false,
        }
    }
}

fn last_day_of_month(day: chrono::NaiveDate) -> u32 {
    use chrono::Datelike;
    let (y, m) = if day.month() == 12 {
        (day.year() + 1, 1)
    } else {
        (day.year(), day.month() + 1)
    };
    chrono::NaiveDate::from_ymd_opt(y, m, 1)
        .and_then(|d| d.pred_opt())
        .map(|d| d.day())
        .unwrap_or(28)
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutinePatch {
    pub title: Option<String>,
    pub note: Option<String>,
    pub period: Option<String>,
    pub period_days: Option<String>,
}

/// プロジェクト。タスクに付ける名札で、タスクとは別に持つ。
///
/// 親タスクでまとめると、プロジェクトが終わるまで親が一覧に居座る。
/// 名札にしておけば、タスクは普通に完了して消え、プロジェクトは
/// 終えるときに閉じるだけで済む。閉じても消さない。振り返りで
/// 名前と色を出すため
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    /// 画面の色の名前 (red / orange / …)。色そのものは画面側が持つ
    pub color: String,
    pub note: Option<String>,
    pub sort_order: f64,
    /// 終えた日時。終えたものは選ぶ一覧と絞り込みに出さない
    pub closed_at: Option<String>,
    pub created_at: String,
}

impl Project {
    fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Project {
            id: row.get("id")?,
            name: row.get("name")?,
            color: row.get("color")?,
            note: row.get("note")?,
            sort_order: row.get("sort_order")?,
            closed_at: row.get("closed_at")?,
            created_at: row.get("created_at")?,
        })
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPatch {
    pub name: Option<String>,
    pub color: Option<String>,
    pub note: Option<String>,
}

/// プロジェクトの色。新しく作るときは、終えていないものが使っていない色から順に選ぶ
pub const PROJECT_COLORS: [&str; 8] = ["blue", "green", "orange", "purple", "teal", "red", "yellow", "pink"];

impl Task {
    fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Task {
            id: row.get("id")?,
            title: row.get("title")?,
            note: row.get("note")?,
            status: row.get("status")?,
            parent_id: row.get("parent_id")?,
            sort_order: row.get("sort_order")?,
            urgency: row.get("urgency")?,
            importance: row.get("importance")?,
            estimate_pomodoros: row.get("estimate_pomodoros")?,
            actual_pomodoros: row.get("actual_pomodoros")?,
            due: row.get("due")?,
            waiting_for: row.get("waiting_for")?,
            waiting_until: row.get("waiting_until")?,
            created_at: row.get("created_at")?,
            completed_at: row.get("completed_at")?,
            prev_status: row.get("prev_status")?,
            routine_id: row.get("routine_id")?,
            hide_done_subs: row.get::<_, Option<i64>>("hide_done_subs")?.unwrap_or(0) != 0,
            touched_at: row.get("touched_at")?,
            project_id: row.get("project_id")?,
            // 一覧を取るときだけ付けて読む列。他の取り方では無いので、無ければ空
            last_worked_at: {
                let a: Option<String> = row.get("last_session_at").ok().flatten();
                let b: Option<String> = row.get("last_switch_at").ok().flatten();
                match (a, b) {
                    (Some(a), Some(b)) => Some(a.max(b)),
                    (a, b) => a.or(b),
                }
            },
        })
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskPatch {
    pub title: Option<String>,
    pub note: Option<Option<String>>,
    pub status: Option<String>,
    pub parent_id: Option<Option<String>>,
    pub urgency: Option<Option<i64>>,
    pub importance: Option<Option<i64>>,
    pub estimate_pomodoros: Option<Option<i64>>,
    pub due: Option<Option<String>>,
    pub waiting_for: Option<Option<String>>,
    pub waiting_until: Option<Option<String>>,
    pub hide_done_subs: Option<bool>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub focus_minutes: u32,
    /// 助走用の短い集中の長さ (分)。
    ///
    /// 標準の集中とは別の道具なので、こちらを変えても 1 ポモドーロの
    /// 長さは動かない。
    #[serde(default = "default_short_focus_minutes")]
    pub short_focus_minutes: u32,
    pub short_break_minutes: u32,
    pub long_break_minutes: u32,
    pub long_break_every: u32,
    pub show_inbox_count: bool,
    pub sound_enabled: bool,
    pub hotkey: String,
    /// Focus View を常に最前面に出すか。
    ///
    /// 後から足した項目なので serde default を付けておく。これが無いと
    /// 旧バージョンが書いた JSON のパースが失敗し、設定が丸ごと既定値に戻る。
    #[serde(default = "default_true")]
    pub always_on_top: bool,
    /// Focus View を半透明にするか。
    ///
    /// OS 側の透過はウィンドウ生成時にしか指定できないので、変更は次回起動で効く。
    #[serde(default = "default_true")]
    pub focus_transparent: bool,
    /// 次の予定の前に空けておく時間 (分)。
    ///
    /// ポモドーロの終わりと会議の開始をぴったり合わせると、席を立つ時間も
    /// 頭を切り替える時間も無い。
    #[serde(default = "default_buffer_minutes")]
    pub appointment_buffer_minutes: u32,
    /// 小休止中、画面全体に暗幕をかけるか。
    ///
    /// 小休止に入れないまま次の 1 本を始めてしまう人向けの強制力。
    /// クリックは素通しするので手は止まらないが、続けるには画面が暗いまま
    /// になる。「休むのが既定で、続けるのは押し切る行為」に反転させる。
    #[serde(default = "default_true")]
    pub break_dim: bool,
    /// 暗幕の濃さ (%)。0 で透明、100 で真っ暗。
    ///
    /// 好みも作業環境もまるで違うので固定値にはしない。画面の明るさも、
    /// 周りから覗かれる席かどうかも人によって変わる。
    #[serde(default = "default_dim_strength")]
    pub break_dim_strength: u32,
    /// Focus View をモニタ 1 枚いっぱいに広げるか。
    ///
    /// 補助モニタ (ノート側など) の視界情報そのものを覆い隠すための表示。
    /// 常時オンでも成り立つ使い方なので、その場限りの状態ではなく設定として
    /// 持つ。どのモニタに出すかは `focus_monitor` に別で覚える。
    #[serde(default)]
    pub focus_fullscreen: bool,
    /// 一覧のチェックボックスを「次にやる 1 件に選ぶ」に使うか。
    ///
    /// 既定ではチェック = 完了。ただ、チェックボックスを「選ぶ」の意味で
    /// 押してしまう癖はなかなか抜けない。押し間違えて完了にしてしまう人は、
    /// 意味を入れ替えて、完了は行のボタンで行う。
    #[serde(default)]
    pub check_selects: bool,
    /// タスクを選択している間、それ以外の行を残す濃さ (%)。100 で伏せない。
    ///
    /// 会議中の片手間のように「選んだだけで開始しない」使い方をすると、
    /// 他のタスクの名前が目に入って気が散る。選んだ瞬間に周りを薄くして、
    /// 選んだ 1 件だけが読める姿にする。載せた行だけは一時的に読める。
    #[serde(default = "default_veil_opacity")]
    pub veil_opacity: u32,
    /// タスクの行に出すボタンと、その並び (左から)。操作の id で持つ。
    ///
    /// 「⋯」はここに入れず、常に最後に出す — 全部外しても、すべての
    /// 操作に「⋯」と右クリックからたどり着けるようにしておくため。
    #[serde(default = "default_row_buttons")]
    pub row_buttons: Vec<String>,
    /// タスクのショートカットキー。操作の id → キー ("C" / "Shift+T" /
    /// "+" / "F2" / "Delete")。空文字は割り当てなし。書き方は src/lib/keys.ts。
    /// 保存に無い id は画面側で既定を補うので、操作を足しても古い設定が壊れない。
    #[serde(default)]
    pub task_keys: std::collections::BTreeMap<String, String>,
    /// 一時メモのショートカットキー。書き方はタスクと同じ
    #[serde(default)]
    pub memo_keys: std::collections::BTreeMap<String, String>,
    /// 今日の振り返りを知らせるか (平日だけ)。知らせるのは管理画面の上の
    /// 控えめな帯だけで、画面を勝手に切り替えはしない。既定はオフ
    #[serde(default)]
    pub review_day_notify: bool,
    /// 今日の振り返りを知らせる時刻 ("HH:MM")
    #[serde(default = "default_review_day_time")]
    pub review_day_time: String,
    /// 今週の振り返りを知らせるか。既定はオフ
    #[serde(default)]
    pub review_week_notify: bool,
    /// 今週の振り返りを知らせる曜日 (0 = 日曜 … 6 = 土曜)
    #[serde(default = "default_review_week_day")]
    pub review_week_day: u32,
    /// 今週の振り返りを知らせる時刻 ("HH:MM")
    #[serde(default = "default_review_week_time")]
    pub review_week_time: String,
    /// その日最初に管理画面を開いたとき、朝の整理を出すか
    #[serde(default = "default_true")]
    pub morning_tidy: bool,
    /// タイマーを動かさずに PC を使い続けていたら知らせるか
    #[serde(default = "default_true")]
    pub untimed_nudge: bool,
    /// 何分続いたら知らせるか
    #[serde(default = "default_untimed_nudge_minutes")]
    pub untimed_nudge_minutes: u32,
    /// 知らせる時間帯 ("HH:MM")。平日のこの間だけ。家で PC を使うときに鳴らさない
    #[serde(default = "default_work_start")]
    pub work_start: String,
    #[serde(default = "default_work_end")]
    pub work_end: String,
    /// どこからでも、選んでいるタスクで集中を始めるホットキー。空なら使わない
    #[serde(default = "default_start_hotkey")]
    pub start_hotkey: String,
}

fn default_untimed_nudge_minutes() -> u32 {
    15
}

fn default_work_start() -> String {
    "09:00".into()
}

fn default_work_end() -> String {
    "18:00".into()
}

pub fn default_start_hotkey() -> String {
    "Ctrl+Alt+P".into()
}

fn default_review_day_time() -> String {
    "17:30".into()
}

fn default_review_week_day() -> u32 {
    5
}

fn default_review_week_time() -> String {
    "16:30".into()
}

fn default_veil_opacity() -> u32 {
    100
}

fn default_row_buttons() -> Vec<String> {
    ["primary", "due", "memo", "sub"].iter().map(|s| s.to_string()).collect()
}

fn default_dim_strength() -> u32 {
    55
}

fn default_buffer_minutes() -> u32 {
    3
}

fn default_short_focus_minutes() -> u32 {
    10
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            focus_minutes: 25,
            short_focus_minutes: default_short_focus_minutes(),
            short_break_minutes: 5,
            long_break_minutes: 15,
            long_break_every: 4,
            // 既定でオフ。残件数が見えること自体が割り込みになるため。
            show_inbox_count: false,
            sound_enabled: true,
            hotkey: "Ctrl+Alt+Space".into(),
            always_on_top: true,
            focus_transparent: true,
            appointment_buffer_minutes: 3,
            break_dim: true,
            break_dim_strength: default_dim_strength(),
            focus_fullscreen: false,
            check_selects: false,
            veil_opacity: default_veil_opacity(),
            row_buttons: default_row_buttons(),
            task_keys: Default::default(),
            memo_keys: Default::default(),
            review_day_notify: false,
            review_day_time: default_review_day_time(),
            review_week_notify: false,
            review_week_day: default_review_week_day(),
            review_week_time: default_review_week_time(),
            morning_tidy: true,
            untimed_nudge: true,
            untimed_nudge_minutes: default_untimed_nudge_minutes(),
            work_start: default_work_start(),
            work_end: default_work_end(),
            start_hotkey: default_start_hotkey(),
        }
    }
}

/// 1 本の集中の途中で着手先を替えた記録
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSwitch {
    pub task_id: String,
    pub at: String,
}

/// 振り返りに使う、集中 1 本ぶんの記録
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRecord {
    pub id: String,
    pub task_id: Option<String>,
    pub kind: String,
    pub started_at: String,
    pub ended_at: Option<String>,
    pub completed: bool,
    pub interrupt_count: i64,
    pub planned_ms: i64,
    pub outcome: Option<String>,
    pub switches: Vec<SessionSwitch>,
}

/// 振り返りの材料。集計は画面側で行う (src/lib/review.ts)
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewData {
    /// 期間中に始めた集中 (短い集中も含む)
    pub sessions: Vec<SessionRecord>,
    /// 集中で手を付けたタスクと、期間中に完了したタスク
    pub tasks: Vec<Task>,
    /// 集中の最中に書き留めた一時メモの数
    pub captured_in_focus: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayStats {
    pub completed_focus_sessions: i64,
    pub completed_tasks: i64,
    pub focus_minutes: i64,
    pub interruptions: i64,
}

/* ------------------------------------------------------------------ */
/* connection                                                          */
/* ------------------------------------------------------------------ */

pub struct Db(pub Mutex<Connection>);

pub fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// ローカル時間の「今日」の 0:00 を UTC の RFC3339 文字列で返す。
/// 保存は UTC、集計はローカル日付という食い違いを 1 箇所に閉じ込める。
fn local_today_start_utc() -> String {
    let today = Local::now().date_naive();
    let start = today.and_hms_opt(0, 0, 0).expect("valid midnight");
    let local: DateTime<Local> = Local
        .from_local_datetime(&start)
        .earliest()
        .unwrap_or_else(|| Local.from_utc_datetime(&start));
    local
        .with_timezone(&Utc)
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

impl Db {
    pub fn open(path: &Path) -> Result<Self> {
        let conn = Connection::open(path).map_err(map_err)?;
        // journal_mode は結果行 ("wal") を返すため pragma_update では
        // ExecuteReturnedResults になる。返り値を捨てる execute_batch を使う。
        conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;")
            .map_err(map_err)?;
        let db = Db(Mutex::new(conn));
        db.migrate()?;
        Ok(db)
    }

    fn migrate(&self) -> Result<()> {
        let conn = self.0.lock().map_err(map_err)?;
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .map_err(map_err)?;

        if version < 1 {
            conn.execute_batch(
                r#"
                CREATE TABLE IF NOT EXISTS task (
                    id                 TEXT PRIMARY KEY,
                    title              TEXT NOT NULL,
                    note               TEXT,
                    status             TEXT NOT NULL,
                    parent_id          TEXT REFERENCES task(id) ON DELETE CASCADE,
                    sort_order         REAL NOT NULL,
                    urgency            INTEGER,
                    importance         INTEGER,
                    estimate_pomodoros INTEGER,
                    actual_pomodoros   INTEGER NOT NULL DEFAULT 0,
                    due                TEXT,
                    created_at         TEXT NOT NULL,
                    completed_at       TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_task_status ON task(status);
                CREATE INDEX IF NOT EXISTS idx_task_parent ON task(parent_id);

                CREATE TABLE IF NOT EXISTS session (
                    id              TEXT PRIMARY KEY,
                    task_id         TEXT,
                    kind            TEXT NOT NULL,
                    started_at      TEXT NOT NULL,
                    ended_at        TEXT,
                    completed       INTEGER NOT NULL DEFAULT 0,
                    interrupt_count INTEGER NOT NULL DEFAULT 0,
                    planned_ms      INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_session_started ON session(started_at);

                CREATE TABLE IF NOT EXISTS setting (
                    key   TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                PRAGMA user_version = 1;
                "#,
            )
            .map_err(map_err)?;
        }

        if version < 2 {
            // セッションの終わり方を残す。「鳴った」「タスクが早く終わって小休止に入った」
            // 「投げ出した」を区別できないと、見積もりの傾向が読めない。
            conn.execute_batch(
                r#"
                ALTER TABLE session ADD COLUMN outcome TEXT;
                PRAGMA user_version = 2;
                "#,
            )
            .map_err(map_err)?;
        }

        if version < 3 {
            // 削除は一旦ゴミ箱へ入れる。戻すときに元の状態へ返せるよう、
            // 捨てる前の status を控えておく。
            conn.execute_batch(
                r#"
                ALTER TABLE task ADD COLUMN trashed_at TEXT;
                ALTER TABLE task ADD COLUMN prev_status TEXT;
                PRAGMA user_version = 3;
                "#,
            )
            .map_err(map_err)?;
        }

        if version < 4 {
            // 相手の動きを待っている状態。タスクとしては閉じられないが、
            // 自分が手を動かせるわけでもない。
            conn.execute_batch(
                r#"
                ALTER TABLE task ADD COLUMN waiting_for TEXT;
                ALTER TABLE task ADD COLUMN waiting_until TEXT;
                PRAGMA user_version = 4;
                "#,
            )
            .map_err(map_err)?;
        }

        if version < 5 {
            // 定型タスク。追加したタスクには元の定型を控え、次を追加するとき
            // 前の完了分を片付けられるようにする。
            conn.execute_batch(
                r#"
                CREATE TABLE IF NOT EXISTS routine (
                    id              TEXT PRIMARY KEY,
                    title           TEXT NOT NULL,
                    note            TEXT,
                    period          TEXT NOT NULL DEFAULT 'none',
                    period_days     TEXT NOT NULL DEFAULT '',
                    sort_order      REAL NOT NULL,
                    last_spawned_on TEXT,
                    created_at      TEXT NOT NULL
                );
                ALTER TABLE task ADD COLUMN routine_id TEXT;
                PRAGMA user_version = 5;
                "#,
            )
            .map_err(map_err)?;
        }

        if version < 6 {
            // 振り返り用。
            // session_switch: 1 本の集中の途中で着手先を替えた記録。session には
            //   最初のタスクしか残らないので、これが無いと「何時にどのタスクを
            //   やっていたか」が分からない。
            // review_note: 振り返りの一言メモ。日 (kind='day', key=その日) と
            //   週 (kind='week', key=その週の月曜) ごとに 1 件。
            conn.execute_batch(
                r#"
                CREATE TABLE IF NOT EXISTS session_switch (
                    session_id TEXT NOT NULL,
                    task_id    TEXT NOT NULL,
                    at         TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_switch_session ON session_switch(session_id);
                CREATE TABLE IF NOT EXISTS review_note (
                    kind       TEXT NOT NULL,
                    key        TEXT NOT NULL,
                    body       TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    PRIMARY KEY (kind, key)
                );
                PRAGMA user_version = 6;
                "#,
            )
            .map_err(map_err)?;
        }

        if version < 7 {
            // 完了したサブタスクを隠すか (親タスクごと)。完了したサブタスクが
            // 溜まると、残っているものが埋もれる
            conn.execute_batch(
                r#"
                ALTER TABLE task ADD COLUMN hide_done_subs INTEGER NOT NULL DEFAULT 0;
                PRAGMA user_version = 7;
                "#,
            )
            .map_err(map_err)?;
        }

        if version < 8 {
            // 朝の整理で「残す」「今日やる」と決めた日時。動いていないタスクを
            // 数えるとき、ここから数え直す。
            // セッションから最後に手を付けた日時を引くので、その索引も張る
            conn.execute_batch(
                r#"
                ALTER TABLE task ADD COLUMN touched_at TEXT;
                CREATE INDEX IF NOT EXISTS idx_session_task ON session(task_id);
                CREATE INDEX IF NOT EXISTS idx_switch_task ON session_switch(task_id);
                PRAGMA user_version = 8;
                "#,
            )
            .map_err(map_err)?;
        }

        if version < 9 {
            // プロジェクト。タスクに付ける名札で、プロジェクトの名前の親タスクの代わり
            conn.execute_batch(
                r#"
                CREATE TABLE IF NOT EXISTS project (
                    id          TEXT PRIMARY KEY,
                    name        TEXT NOT NULL,
                    color       TEXT NOT NULL,
                    note        TEXT,
                    sort_order  REAL NOT NULL,
                    closed_at   TEXT,
                    created_at  TEXT NOT NULL
                );
                ALTER TABLE task ADD COLUMN project_id TEXT;
                CREATE INDEX IF NOT EXISTS idx_task_project ON task(project_id);
                PRAGMA user_version = 9;
                "#,
            )
            .map_err(map_err)?;
        }
        Ok(())
    }

    /* ---------------- tasks ---------------- */

    pub fn list_tasks(&self, statuses: Option<Vec<String>>) -> Result<Vec<Task>> {
        let conn = self.0.lock().map_err(map_err)?;
        // 既定に 'trashed' は含めない。ゴミ箱は専用の一覧から見る
        let statuses = statuses.unwrap_or_else(|| {
            vec![
                "inbox".into(),
                "todo".into(),
                "doing".into(),
                "waiting".into(),
                "someday".into(),
                "done".into(),
            ]
        });
        if statuses.is_empty() {
            return Ok(vec![]);
        }
        // status は列挙値なので、プレースホルダを並べて渡す
        let holes = vec!["?"; statuses.len()].join(",");
        // 最後に手を付けた日時も添える (動いていないタスクを見つけるため)
        let sql = format!(
            "SELECT task.*, \
               (SELECT MAX(started_at) FROM session WHERE session.task_id = task.id) AS last_session_at, \
               (SELECT MAX(at) FROM session_switch WHERE session_switch.task_id = task.id) AS last_switch_at \
             FROM task WHERE status IN ({holes}) \
             ORDER BY (status = 'done'), sort_order, created_at"
        );
        let mut stmt = conn.prepare(&sql).map_err(map_err)?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(statuses.iter()), Task::from_row)
            .map_err(map_err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(map_err)
    }

    pub fn get_task(&self, id: &str) -> Result<Option<Task>> {
        let conn = self.0.lock().map_err(map_err)?;
        conn.query_row("SELECT * FROM task WHERE id = ?", [id], Task::from_row)
            .optional()
            .map_err(map_err)
    }

    /// 末尾に積む版。テストと、位置を気にしない呼び出しのための省略形
    #[allow(dead_code)]
    pub fn create_task(
        &self,
        title: &str,
        status: &str,
        parent_id: Option<&str>,
    ) -> Result<Task> {
        self.create_task_at(title, status, parent_id, false)
    }

    /// `at_top` なら先頭に、そうでなければ末尾に積む。
    ///
    /// 見出しの ＋ から足すものは先頭、一覧の余白 (末尾の下) をダブル
    /// クリックして足すものは末尾 — 押した場所に現れるのが自然なため。
    pub fn create_task_at(
        &self,
        title: &str,
        status: &str,
        parent_id: Option<&str>,
        at_top: bool,
    ) -> Result<Task> {
        self.create_task_in(title, status, parent_id, at_top, None)
    }

    /// プロジェクトを付けて足す版。サブタスクは `project_id` に関わらず
    /// 親のプロジェクトに入る
    pub fn create_task_in(
        &self,
        title: &str,
        status: &str,
        parent_id: Option<&str>,
        at_top: bool,
        project_id: Option<&str>,
    ) -> Result<Task> {
        let id = uuid::Uuid::new_v4().to_string();
        let now = now_iso();
        {
            let conn = self.0.lock().map_err(map_err)?;
            let project: Option<String> = match parent_id {
                Some(p) => conn
                    .query_row("SELECT project_id FROM task WHERE id = ?", [p], |r| r.get(0))
                    .optional()
                    .map_err(map_err)?
                    .flatten(),
                None => project_id.map(str::to_string),
            };
            // 並べ替えは間の値を書き込めるよう REAL で持つ
            let sql = if at_top {
                "SELECT COALESCE(MIN(sort_order), 0) - 1024 FROM task"
            } else {
                "SELECT COALESCE(MAX(sort_order), 0) + 1024 FROM task"
            };
            let next: f64 = conn.query_row(sql, [], |r| r.get(0)).map_err(map_err)?;
            conn.execute(
                "INSERT INTO task (id, title, status, parent_id, sort_order, actual_pomodoros, created_at, project_id)
                 VALUES (?, ?, ?, ?, ?, 0, ?, ?)",
                params![id, title, status, parent_id, next, now, project],
            )
            .map_err(map_err)?;
        }
        self.get_task(&id)?.ok_or_else(|| "task not found after insert".to_string())
    }

    pub fn update_task(&self, id: &str, patch: &TaskPatch) -> Result<Task> {
        {
            let conn = self.0.lock().map_err(map_err)?;
            if let Some(v) = &patch.title {
                conn.execute("UPDATE task SET title = ? WHERE id = ?", params![v, id])
                    .map_err(map_err)?;
            }
            if let Some(v) = &patch.note {
                // due と同じく、空文字を「メモなし」として扱う
                let value = v.as_deref().filter(|s| !s.is_empty());
                conn.execute("UPDATE task SET note = ? WHERE id = ?", params![value, id])
                    .map_err(map_err)?;
            }
            if let Some(v) = &patch.parent_id {
                conn.execute("UPDATE task SET parent_id = ? WHERE id = ?", params![v, id])
                    .map_err(map_err)?;
            }
            if let Some(v) = &patch.urgency {
                conn.execute("UPDATE task SET urgency = ? WHERE id = ?", params![v, id])
                    .map_err(map_err)?;
            }
            if let Some(v) = &patch.importance {
                conn.execute("UPDATE task SET importance = ? WHERE id = ?", params![v, id])
                    .map_err(map_err)?;
            }
            if let Some(v) = patch.hide_done_subs {
                conn.execute("UPDATE task SET hide_done_subs = ? WHERE id = ?", params![v as i64, id])
                    .map_err(map_err)?;
            }
            if let Some(v) = &patch.estimate_pomodoros {
                conn.execute(
                    "UPDATE task SET estimate_pomodoros = ? WHERE id = ?",
                    params![v, id],
                )
                .map_err(map_err)?;
            }
            for (column, value) in [
                ("waiting_for", &patch.waiting_for),
                ("waiting_until", &patch.waiting_until),
            ] {
                if let Some(v) = value {
                    // due と同じく、空文字は「無し」の意味
                    let text = v.as_deref().filter(|s| !s.is_empty());
                    conn.execute(
                        &format!("UPDATE task SET {column} = ? WHERE id = ?"),
                        params![text, id],
                    )
                    .map_err(map_err)?;
                }
            }
            if let Some(v) = &patch.due {
                // 空文字は「期限なし」。Option<Option<String>> では JSON の null が
                // 「変更しない」と区別できないため、クリアは空文字で表す。
                let value = v.as_deref().filter(|s| !s.is_empty());
                conn.execute("UPDATE task SET due = ? WHERE id = ?", params![value, id])
                    .map_err(map_err)?;
            }
        }
        if let Some(status) = &patch.status {
            return self.set_task_status(id, status);
        }
        self.get_task(id)?.ok_or_else(|| "task not found".to_string())
    }

    pub fn set_task_status(&self, id: &str, status: &str) -> Result<Task> {
        {
            let conn = self.0.lock().map_err(map_err)?;
            let completed_at = if status == "done" { Some(now_iso()) } else { None };
            conn.execute(
                "UPDATE task SET status = ?, completed_at = ? WHERE id = ?",
                params![status, completed_at, id],
            )
            .map_err(map_err)?;
            // 親を完了にしたらサブタスクも畳む。開いたままの子が残ると
            // 「一覧に出続ける未完了」が生まれてノイズになる
            if status == "done" {
                conn.execute(
                    "UPDATE task SET status = 'done', completed_at = ?
                     WHERE parent_id = ? AND status != 'done'",
                    params![now_iso(), id],
                )
                .map_err(map_err)?;
            }
        }
        self.get_task(id)?.ok_or_else(|| "task not found".to_string())
    }

    /// 一覧に並べても読める名前の長さ。これを超える分はメモに回す。
    const TITLE_MAX_CHARS: usize = 80;

    /// Inbox の 1 件をタスクに引き上げる。
    ///
    /// 依頼のメールやチャットを貼り付けたものは、そのまま名前にすると
    /// 一覧が読めなくなる。1 行目を名前に、収まらなかった全文をメモに回す。
    pub fn promote_inbox(&self, id: &str) -> Result<Task> {
        let task = self
            .get_task(id)?
            .ok_or_else(|| "task not found".to_string())?;

        let full = task.title.trim().to_string();
        // 一時メモには装飾 (太字・箇条書きなど) を付けられる。名前には記号を
        // 持ち込まない。記号つきの全文は、名前と違うのでメモに回る
        let first_line = full.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
        let first_line = plain_line(first_line);
        let first_line = first_line.trim();

        let title: String = if first_line.chars().count() > Self::TITLE_MAX_CHARS {
            let head: String = first_line.chars().take(Self::TITLE_MAX_CHARS).collect();
            format!("{head}…")
        } else {
            first_line.to_string()
        };

        // 名前に収まらなかったものがあるときだけメモを起こす
        let dropped_something = full != title;
        let note = if dropped_something {
            match task.note.as_deref().filter(|n| !n.is_empty()) {
                Some(existing) => Some(format!("{existing}

{full}")),
                None => Some(full),
            }
        } else {
            None
        };

        {
            let conn = self.0.lock().map_err(map_err)?;
            match note {
                Some(note) => conn.execute(
                    "UPDATE task SET title = ?, note = ?, status = 'todo' WHERE id = ?",
                    params![title, note, id],
                ),
                None => conn.execute(
                    "UPDATE task SET title = ?, status = 'todo' WHERE id = ?",
                    params![title, id],
                ),
            }
            .map_err(map_err)?;
        }

        self.get_task(id)?.ok_or_else(|| "task not found".to_string())
    }

    /// タスクを一時メモに戻す。
    ///
    /// 名前・メモ・サブタスクを 1 つの文章に畳む。構造は失われるが、
    /// 書いてあった内容は落とさない。サブタスクの行は畳んだあと削除する。
    pub fn demote_to_inbox(&self, id: &str) -> Result<Task> {
        let task = self
            .get_task(id)?
            .ok_or_else(|| "task not found".to_string())?;

        let mut parts = vec![task.title.trim().to_string()];
        if let Some(note) = task.note.as_deref().filter(|n| !n.trim().is_empty()) {
            parts.push(note.trim().to_string());
        }

        let subs = {
            let conn = self.0.lock().map_err(map_err)?;
            let mut stmt = conn
                .prepare("SELECT * FROM task WHERE parent_id = ? ORDER BY sort_order")
                .map_err(map_err)?;
            let rows = stmt.query_map([id], Task::from_row).map_err(map_err)?;
            rows.collect::<rusqlite::Result<Vec<_>>>().map_err(map_err)?
        };

        if !subs.is_empty() {
            let mut lines = Vec::new();
            for sub in &subs {
                lines.push(format!("- {}", sub.title.trim()));
                if let Some(note) = sub.note.as_deref().filter(|n| !n.trim().is_empty()) {
                    lines.push(note.trim().to_string());
                }
            }
            parts.push(lines.join("
"));
        }

        let text = parts.join("

");

        {
            let conn = self.0.lock().map_err(map_err)?;
            // 畳んだ内容は本文に残っているので、行としては消す
            conn.execute("DELETE FROM task WHERE parent_id = ?", [id])
                .map_err(map_err)?;
            conn.execute(
                "UPDATE task
                 SET title = ?, note = NULL, status = 'inbox', parent_id = NULL,
                     due = NULL, completed_at = NULL
                 WHERE id = ?",
                params![text, id],
            )
            .map_err(map_err)?;
        }

        self.get_task(id)?.ok_or_else(|| "task not found".to_string())
    }

    /// タスクをゴミ箱へ入れる。
    ///
    /// 子も一緒に入れる。親だけ消えて子が宙に浮くのを避けるため。
    /// 戻すときは親をたどって一緒に戻す。
    pub fn trash_task(&self, id: &str) -> Result<()> {
        let now = now_iso();
        let mut conn = self.0.lock().map_err(map_err)?;
        let tx = conn.transaction().map_err(map_err)?;
        for sql in [
            "UPDATE task SET prev_status = status, status = 'trashed', trashed_at = ?1
             WHERE parent_id = ?2 AND status != 'trashed'",
            "UPDATE task SET prev_status = status, status = 'trashed', trashed_at = ?1
             WHERE id = ?2 AND status != 'trashed'",
        ] {
            tx.execute(sql, params![now, id]).map_err(map_err)?;
        }
        tx.commit().map_err(map_err)
    }

    /// ゴミ箱から戻す。捨てる前の状態に返す。
    pub fn restore_task(&self, id: &str) -> Result<Task> {
        {
            let mut conn = self.0.lock().map_err(map_err)?;
            let tx = conn.transaction().map_err(map_err)?;
            for sql in [
                "UPDATE task SET status = COALESCE(prev_status, 'todo'),
                     prev_status = NULL, trashed_at = NULL
                 WHERE parent_id = ?1 AND status = 'trashed'",
                "UPDATE task SET status = COALESCE(prev_status, 'todo'),
                     prev_status = NULL, trashed_at = NULL
                 WHERE id = ?1 AND status = 'trashed'",
            ] {
                tx.execute(sql, [id]).map_err(map_err)?;
            }
            tx.commit().map_err(map_err)?;
        }
        self.get_task(id)?.ok_or_else(|| "task not found".to_string())
    }

    /// ゴミ箱の中身。捨てた順に新しいものから。
    ///
    /// 親ごと捨てられた子は出さない。親と一緒に戻るので、個別に並べても
    /// 選べる操作が増えるだけになる。
    pub fn list_trash(&self) -> Result<Vec<Task>> {
        let conn = self.0.lock().map_err(map_err)?;
        let mut stmt = conn
            .prepare(
                "SELECT * FROM task
                 WHERE status = 'trashed'
                   AND (parent_id IS NULL
                        OR parent_id NOT IN (SELECT id FROM task WHERE status = 'trashed'))
                 ORDER BY trashed_at DESC, created_at DESC",
            )
            .map_err(map_err)?;
        let rows = stmt.query_map([], Task::from_row).map_err(map_err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(map_err)
    }

    /// ゴミ箱を空にする。終了時と起動時に呼ぶ。
    /* ---------------- projects ---------------- */

    /// 終えたものも含めて全部。並びは作った順 (並べ替えた順)
    pub fn list_projects(&self) -> Result<Vec<Project>> {
        let conn = self.0.lock().map_err(map_err)?;
        let mut stmt = conn
            .prepare("SELECT * FROM project ORDER BY sort_order, created_at")
            .map_err(map_err)?;
        let rows = stmt.query_map([], Project::from_row).map_err(map_err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(map_err)
    }

    pub fn get_project(&self, id: &str) -> Result<Option<Project>> {
        let conn = self.0.lock().map_err(map_err)?;
        conn.query_row("SELECT * FROM project WHERE id = ?", [id], Project::from_row)
            .optional()
            .map_err(map_err)
    }

    /// 終えていないプロジェクトがまだ使っていない色。全部使っていれば、数で回す
    fn free_color(conn: &Connection) -> Result<String> {
        let mut stmt = conn
            .prepare("SELECT color FROM project WHERE closed_at IS NULL")
            .map_err(map_err)?;
        let used: Vec<String> = stmt
            .query_map([], |r| r.get(0))
            .map_err(map_err)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(map_err)?;
        let free = PROJECT_COLORS.iter().find(|c| !used.iter().any(|u| u == *c));
        Ok(free
            .copied()
            .unwrap_or(PROJECT_COLORS[used.len() % PROJECT_COLORS.len()])
            .to_string())
    }

    pub fn create_project(&self, name: &str) -> Result<Project> {
        let name = name.trim();
        if name.is_empty() {
            return Err("プロジェクトの名前が空です".into());
        }
        let id = uuid::Uuid::new_v4().to_string();
        {
            let conn = self.0.lock().map_err(map_err)?;
            let color = Self::free_color(&conn)?;
            let next: f64 = conn
                .query_row("SELECT COALESCE(MAX(sort_order), 0) + 1024 FROM project", [], |r| r.get(0))
                .map_err(map_err)?;
            conn.execute(
                "INSERT INTO project (id, name, color, sort_order, created_at) VALUES (?, ?, ?, ?, ?)",
                params![id, name, color, next, now_iso()],
            )
            .map_err(map_err)?;
        }
        self.get_project(&id)?.ok_or_else(|| "project not found".to_string())
    }

    pub fn update_project(&self, id: &str, patch: &ProjectPatch) -> Result<Project> {
        {
            let conn = self.0.lock().map_err(map_err)?;
            if let Some(name) = patch.name.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
                conn.execute("UPDATE project SET name = ? WHERE id = ?", params![name, id])
                    .map_err(map_err)?;
            }
            if let Some(color) = &patch.color {
                conn.execute("UPDATE project SET color = ? WHERE id = ?", params![color, id])
                    .map_err(map_err)?;
            }
            if let Some(note) = &patch.note {
                let note = Some(note.as_str()).filter(|n| !n.is_empty());
                conn.execute("UPDATE project SET note = ? WHERE id = ?", params![note, id])
                    .map_err(map_err)?;
            }
        }
        self.get_project(id)?.ok_or_else(|| "project not found".to_string())
    }

    /// 終える (`closed` = true) / 戻す。タスクの扱いは画面側で先に済ませる
    pub fn set_project_closed(&self, id: &str, closed: bool) -> Result<Project> {
        {
            let conn = self.0.lock().map_err(map_err)?;
            let at = if closed { Some(now_iso()) } else { None };
            conn.execute("UPDATE project SET closed_at = ? WHERE id = ?", params![at, id])
                .map_err(map_err)?;
        }
        self.get_project(id)?.ok_or_else(|| "project not found".to_string())
    }

    /// 消す。付いているタスクが 1 件でもあれば消さない (作り間違いを消すためのもの。
    /// 使ったものは「終える」で閉じる)
    pub fn delete_project(&self, id: &str) -> Result<()> {
        let conn = self.0.lock().map_err(map_err)?;
        let used: i64 = conn
            .query_row("SELECT COUNT(*) FROM task WHERE project_id = ?", [id], |r| r.get(0))
            .map_err(map_err)?;
        if used > 0 {
            return Err("タスクが付いているプロジェクトは消せません".into());
        }
        conn.execute("DELETE FROM project WHERE id = ?", [id]).map_err(map_err)?;
        Ok(())
    }

    /// タスクのプロジェクトを付け替える。子も一緒に変わる (子は親に合わせる)
    pub fn set_task_project(&self, id: &str, project_id: Option<&str>) -> Result<Task> {
        {
            let conn = self.0.lock().map_err(map_err)?;
            conn.execute(
                "UPDATE task SET project_id = ?1 WHERE id = ?2 OR parent_id = ?2",
                params![project_id, id],
            )
            .map_err(map_err)?;
        }
        self.get_task(id)?.ok_or_else(|| "task not found".to_string())
    }

    /// プロジェクトの名前の親タスクを、プロジェクトに変える。
    ///
    /// 親の名前とメモでプロジェクトを作り、子をそのプロジェクトのタスクとして
    /// 親のいた位置に並べる (順は保つ)。親は一覧から外すが消さない。
    /// 親で集中した記録は、振り返りでこのプロジェクトの分として数える
    pub fn convert_to_project(&self, id: &str) -> Result<Project> {
        let task = self.get_task(id)?.ok_or_else(|| "task not found".to_string())?;
        if task.parent_id.is_some() {
            return Err("サブタスクはプロジェクトにできません".into());
        }
        let project = self.create_project(if task.title.trim().is_empty() { "(名前なし)" } else { &task.title })?;
        if let Some(note) = task.note.as_deref().filter(|n| !n.trim().is_empty()) {
            self.update_project(&project.id, &ProjectPatch { note: Some(note.to_string()), ..Default::default() })?;
        }
        let mut conn = self.0.lock().map_err(map_err)?;
        let tx = conn.transaction().map_err(map_err)?;
        let ids = |sql: &str, arg: &str| -> Result<Vec<String>> {
            let mut stmt = tx.prepare(sql).map_err(map_err)?;
            let rows = stmt.query_map([arg], |r| r.get::<_, String>(0)).map_err(map_err)?;
            rows.collect::<rusqlite::Result<Vec<_>>>().map_err(map_err)
        };
        let subs = ids("SELECT id FROM task WHERE parent_id = ? ORDER BY sort_order, created_at", id)?;
        let tops = ids(
            "SELECT id FROM task WHERE parent_id IS NULL AND id != ? ORDER BY sort_order, created_at",
            id,
        )?;
        // 親のいた位置に子を差し込んで、最上位の並びを振り直す
        let before: Vec<String> = ids(
            "SELECT id FROM task WHERE parent_id IS NULL AND id != ?1
               AND (sort_order < (SELECT sort_order FROM task WHERE id = ?1))",
            id,
        )?;
        let at = tops.iter().filter(|t| before.contains(t)).count();
        let mut order = tops.clone();
        for (i, s) in subs.iter().enumerate() {
            order.insert(at + i, s.clone());
        }
        for (i, t) in order.iter().enumerate() {
            tx.execute(
                "UPDATE task SET sort_order = ? WHERE id = ?",
                params![(i as f64 + 1.0) * 1024.0, t],
            )
            .map_err(map_err)?;
        }
        tx.execute(
            "UPDATE task SET parent_id = NULL, project_id = ?1 WHERE parent_id = ?2",
            params![project.id, id],
        )
        .map_err(map_err)?;
        tx.execute(
            "UPDATE task SET status = 'archived', project_id = ?1 WHERE id = ?2",
            params![project.id, id],
        )
        .map_err(map_err)?;
        tx.commit().map_err(map_err)?;
        drop(conn);
        // メモを書き足した後の形で返す
        self.get_project(&project.id)?.ok_or_else(|| "project not found".to_string())
    }

    /* ---------------- routines ---------------- */

    pub fn list_routines(&self) -> Result<Vec<Routine>> {
        let conn = self.0.lock().map_err(map_err)?;
        let mut stmt = conn
            .prepare("SELECT * FROM routine ORDER BY sort_order, created_at")
            .map_err(map_err)?;
        let rows = stmt.query_map([], Routine::from_row).map_err(map_err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(map_err)
    }

    pub fn get_routine(&self, id: &str) -> Result<Option<Routine>> {
        let conn = self.0.lock().map_err(map_err)?;
        conn.query_row("SELECT * FROM routine WHERE id = ?", [id], Routine::from_row)
            .optional()
            .map_err(map_err)
    }

    pub fn create_routine(&self, title: &str) -> Result<Routine> {
        let id = uuid::Uuid::new_v4().to_string();
        {
            let conn = self.0.lock().map_err(map_err)?;
            let next: f64 = conn
                .query_row(
                    "SELECT COALESCE(MAX(sort_order), 0) + 1024 FROM routine",
                    [],
                    |r| r.get(0),
                )
                .map_err(map_err)?;
            conn.execute(
                "INSERT INTO routine (id, title, period, period_days, sort_order, created_at)
                 VALUES (?, ?, 'none', '', ?, ?)",
                params![id, title.trim(), next, now_iso()],
            )
            .map_err(map_err)?;
        }
        self.get_routine(&id)?.ok_or_else(|| "routine not found".to_string())
    }

    /// 定型を、渡した順に並べ直す。渡されなかった定型は後ろに残る
    pub fn reorder_routines(&self, ids: &[String]) -> Result<()> {
        let mut conn = self.0.lock().map_err(map_err)?;
        let tx = conn.transaction().map_err(map_err)?;
        for (i, id) in ids.iter().enumerate() {
            tx.execute(
                "UPDATE routine SET sort_order = ? WHERE id = ?",
                params![(i as f64 + 1.0) * 1024.0, id],
            )
            .map_err(map_err)?;
        }
        tx.commit().map_err(map_err)
    }

    pub fn update_routine(&self, id: &str, patch: &RoutinePatch) -> Result<Routine> {
        {
            let conn = self.0.lock().map_err(map_err)?;
            if let Some(t) = &patch.title {
                conn.execute("UPDATE routine SET title = ? WHERE id = ?", params![t.trim(), id])
                    .map_err(map_err)?;
            }
            if let Some(n) = &patch.note {
                let v = if n.trim().is_empty() { None } else { Some(n.as_str()) };
                conn.execute("UPDATE routine SET note = ? WHERE id = ?", params![v, id])
                    .map_err(map_err)?;
            }
            if let Some(p) = &patch.period {
                conn.execute("UPDATE routine SET period = ? WHERE id = ?", params![p, id])
                    .map_err(map_err)?;
            }
            if let Some(d) = &patch.period_days {
                conn.execute(
                    "UPDATE routine SET period_days = ? WHERE id = ?",
                    params![d, id],
                )
                .map_err(map_err)?;
            }
        }
        self.get_routine(id)?.ok_or_else(|| "routine not found".to_string())
    }

    pub fn delete_routine(&self, id: &str) -> Result<()> {
        let conn = self.0.lock().map_err(map_err)?;
        conn.execute("DELETE FROM routine WHERE id = ?", [id])
            .map_err(map_err)?;
        Ok(())
    }

    /// 定型からタスクを 1 件追加する。
    ///
    /// 同じ定型の完了済みは、このとき「済み」の引き出しから外す (archived)。
    /// 毎日「メール確認」が完了に積み上がると引き出しが定型で埋まる。
    /// 実績 (今日の完了数) は completed_at で数えているので影響しない。
    /// 追加したタスクは一覧の先頭に置き、期限はその日にする。
    pub fn spawn_routine(&self, id: &str, day: chrono::NaiveDate) -> Result<Task> {
        let routine = self
            .get_routine(id)?
            .ok_or_else(|| "routine not found".to_string())?;
        let task = self.create_task_at(&routine.title, "todo", None, true)?;
        let day_s = day.format("%Y-%m-%d").to_string();
        {
            let conn = self.0.lock().map_err(map_err)?;
            conn.execute(
                "UPDATE task SET status = 'archived' WHERE routine_id = ? AND status = 'done'",
                [id],
            )
            .map_err(map_err)?;
            conn.execute(
                "UPDATE task SET routine_id = ?, note = ?, due = ? WHERE id = ?",
                params![id, routine.note, day_s, task.id],
            )
            .map_err(map_err)?;
            conn.execute(
                "UPDATE routine SET last_spawned_on = ? WHERE id = ?",
                params![day_s, id],
            )
            .map_err(map_err)?;
        }
        self.get_task(&task.id)?.ok_or_else(|| "task not found".to_string())
    }

    /// その日に追加すべき定型をタスクに追加する。起動時と、日付が変わったときに呼ぶ。
    ///
    /// 同じ日に二重には追加しない (last_spawned_on)。前の分がまだ片付いて
    /// いなければ (todo / doing / waiting)、次を追加しない — 毎日のものが
    /// 溜まっていくのを防ぐ。追加した件数を返す。
    pub fn spawn_due_routines(&self, day: chrono::NaiveDate) -> Result<usize> {
        let day_s = day.format("%Y-%m-%d").to_string();
        let mut spawned = 0;
        for r in self.list_routines()? {
            if r.period == "none" || !r.is_due_on(day) {
                continue;
            }
            if r.last_spawned_on.as_deref() == Some(day_s.as_str()) {
                continue;
            }
            let open: i64 = {
                let conn = self.0.lock().map_err(map_err)?;
                conn.query_row(
                    "SELECT COUNT(*) FROM task WHERE routine_id = ?
                     AND status IN ('todo', 'doing', 'waiting')",
                    [&r.id],
                    |row| row.get(0),
                )
                .map_err(map_err)?
            };
            if open > 0 {
                continue;
            }
            self.spawn_routine(&r.id, day)?;
            spawned += 1;
        }
        Ok(spawned)
    }

    pub fn purge_trash(&self) -> Result<usize> {
        let conn = self.0.lock().map_err(map_err)?;
        conn.execute("DELETE FROM task WHERE status = 'trashed'", [])
            .map_err(map_err)
    }

    /// タスクを待ちにする。相手の動きが要因なので、自分では進められない。
    pub fn set_waiting(
        &self,
        id: &str,
        waiting_for: Option<&str>,
        waiting_until: Option<&str>,
    ) -> Result<Task> {
        {
            let conn = self.0.lock().map_err(map_err)?;
            conn.execute(
                "UPDATE task SET status = 'waiting', waiting_for = ?, waiting_until = ?
                 WHERE id = ?",
                params![
                    waiting_for.filter(|s| !s.is_empty()),
                    waiting_until.filter(|s| !s.is_empty()),
                    id
                ],
            )
            .map_err(map_err)?;
        }
        self.get_task(id)?.ok_or_else(|| "task not found".to_string())
    }

    /// 待ちを解いて、また手を付けられる状態に戻す。
    pub fn clear_waiting(&self, id: &str) -> Result<Task> {
        {
            let conn = self.0.lock().map_err(map_err)?;
            conn.execute(
                "UPDATE task SET status = 'todo', waiting_for = NULL, waiting_until = NULL
                 WHERE id = ?",
                [id],
            )
            .map_err(map_err)?;
        }
        self.get_task(id)?.ok_or_else(|| "task not found".to_string())
    }

    pub fn delete_task(&self, id: &str) -> Result<()> {
        let conn = self.0.lock().map_err(map_err)?;
        conn.execute("DELETE FROM task WHERE id = ?", [id])
            .map_err(map_err)?;
        Ok(())
    }

    /// タスクを別の位置へ動かす。並べ替えと階層の移動を兼ねる。
    ///
    /// `parent_id` が None なら最上位、`after_id` の直後に置く
    /// (None なら先頭)。同じ親の下の並びは毎回振り直すので、
    /// 隙間が詰まって順序が壊れることがない。
    pub fn move_task(
        &self,
        id: &str,
        parent_id: Option<&str>,
        after_id: Option<&str>,
    ) -> Result<()> {
        if Some(id) == parent_id {
            return Err("自分自身の下には置けません".into());
        }

        // サブタスクは 1 階層まで。子を持つタスクは誰かの子にできない
        if parent_id.is_some() {
            let has_children: i64 = {
                let conn = self.0.lock().map_err(map_err)?;
                conn.query_row(
                    "SELECT COUNT(*) FROM task WHERE parent_id = ?",
                    [id],
                    |r| r.get(0),
                )
                .map_err(map_err)?
            };
            if has_children > 0 {
                return Err("サブタスクを持つタスクは、サブタスクにできません".into());
            }
        }

        let mut conn = self.0.lock().map_err(map_err)?;
        let tx = conn.transaction().map_err(map_err)?;

        tx.execute(
            "UPDATE task SET parent_id = ? WHERE id = ?",
            params![parent_id, id],
        )
        .map_err(map_err)?;
        // サブタスクになったら親のプロジェクトに入る。親から外れたときは
        // そのまま持って出る (同じプロジェクトのタスクとして残る)
        if let Some(p) = parent_id {
            tx.execute(
                "UPDATE task SET project_id = (SELECT project_id FROM task WHERE id = ?1) WHERE id = ?2",
                params![p, id],
            )
            .map_err(map_err)?;
        }

        // 移動先の兄弟を、動かすもの以外だけ順に取る
        let mut order: Vec<String> = {
            let mut stmt = match parent_id {
                Some(_) => tx.prepare(
                    "SELECT id FROM task WHERE parent_id = ?1 AND id != ?2
                     ORDER BY sort_order, created_at",
                ),
                None => tx.prepare(
                    "SELECT id FROM task WHERE parent_id IS NULL AND id != ?2
                     ORDER BY sort_order, created_at",
                ),
            }
            .map_err(map_err)?;
            let rows = stmt
                .query_map(params![parent_id, id], |r| r.get::<_, String>(0))
                .map_err(map_err)?;
            rows.collect::<rusqlite::Result<Vec<_>>>().map_err(map_err)?
        };

        let at = match after_id {
            Some(after) => order.iter().position(|x| x == after).map(|i| i + 1).unwrap_or(order.len()),
            None => 0,
        };
        order.insert(at.min(order.len()), id.to_string());

        for (i, task_id) in order.iter().enumerate() {
            tx.execute(
                "UPDATE task SET sort_order = ? WHERE id = ?",
                params![(i as f64 + 1.0) * 1024.0, task_id],
            )
            .map_err(map_err)?;
        }

        tx.commit().map_err(map_err)
    }

    pub fn reorder_tasks(&self, ids: &[String]) -> Result<()> {
        let mut conn = self.0.lock().map_err(map_err)?;
        let tx = conn.transaction().map_err(map_err)?;
        for (i, id) in ids.iter().enumerate() {
            tx.execute(
                "UPDATE task SET sort_order = ? WHERE id = ?",
                params![(i as f64 + 1.0) * 1024.0, id],
            )
            .map_err(map_err)?;
        }
        tx.commit().map_err(map_err)
    }

    pub fn inbox_count(&self) -> Result<i64> {
        let conn = self.0.lock().map_err(map_err)?;
        conn.query_row("SELECT COUNT(*) FROM task WHERE status = 'inbox'", [], |r| {
            r.get(0)
        })
        .map_err(map_err)
    }

    /// 「次にやる」候補を並べる。
    ///
    /// 1. 完了したのがサブタスクなら、同じ親の未完了サブタスクを最優先。
    ///    文脈が続いているので切り替えコストが最も低い。
    /// 2. 次に期限が近い順。期限なしは最後。
    /// 3. 同着は一覧の並び順。
    pub fn next_candidates(
        &self,
        exclude_id: &str,
        sibling_parent: Option<&str>,
        limit: i64,
    ) -> Result<Vec<Task>> {
        let conn = self.0.lock().map_err(map_err)?;
        let mut stmt = conn
            .prepare(
                "SELECT * FROM task
                 WHERE status IN ('todo', 'doing') AND id != ?1
                   AND (parent_id IS NULL
                        OR parent_id NOT IN (SELECT id FROM task WHERE status = 'someday'))
                 ORDER BY
                   CASE WHEN ?2 IS NOT NULL AND parent_id = ?2 THEN 0 ELSE 1 END,
                   CASE WHEN due IS NULL OR due = '' THEN 1 ELSE 0 END,
                   due,
                   sort_order
                 LIMIT ?3",
            )
            .map_err(map_err)?;
        let rows = stmt
            .query_map(params![exclude_id, sibling_parent, limit], Task::from_row)
            .map_err(map_err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(map_err)
    }

    pub fn bump_actual_pomodoros(&self, task_id: &str) -> Result<()> {
        let conn = self.0.lock().map_err(map_err)?;
        conn.execute(
            "UPDATE task SET actual_pomodoros = actual_pomodoros + 1 WHERE id = ?",
            [task_id],
        )
        .map_err(map_err)?;
        Ok(())
    }

    /* ---------------- sessions ---------------- */

    /// タイマーを動かさずに作業していた時間を、後から記録に足す。
    /// ポモドーロには数えない (kind = 'untimed')。振り返りの流れにだけ出る
    pub fn add_untimed_session(
        &self,
        task_id: Option<&str>,
        started_at: &str,
        ended_at: &str,
    ) -> Result<()> {
        let planned_ms = match (
            DateTime::parse_from_rfc3339(started_at),
            DateTime::parse_from_rfc3339(ended_at),
        ) {
            (Ok(a), Ok(b)) => (b - a).num_milliseconds().max(0),
            _ => 0,
        };
        let id = uuid::Uuid::new_v4().to_string();
        let conn = self.0.lock().map_err(map_err)?;
        conn.execute(
            "INSERT INTO session (id, task_id, kind, started_at, ended_at, completed, planned_ms, outcome)
             VALUES (?, ?, 'untimed', ?, ?, 0, ?, 'untimed')",
            params![id, task_id, started_at, ended_at, planned_ms],
        )
        .map_err(map_err)?;
        Ok(())
    }

    /// 会議・休憩の時間 (kind = 'meeting' / 'rest')。タスクには結び付けない。
    /// 振り返りの流れに出すだけで、ポモドーロにも作業時間にも数えない
    pub fn add_away_session(&self, kind: &str, started_at: &str, ended_at: &str) -> Result<()> {
        let planned_ms = match (
            DateTime::parse_from_rfc3339(started_at),
            DateTime::parse_from_rfc3339(ended_at),
        ) {
            (Ok(a), Ok(b)) => (b - a).num_milliseconds().max(0),
            _ => 0,
        };
        let id = uuid::Uuid::new_v4().to_string();
        let conn = self.0.lock().map_err(map_err)?;
        conn.execute(
            "INSERT INTO session (id, task_id, kind, started_at, ended_at, completed, planned_ms, outcome)
             VALUES (?, NULL, ?, ?, ?, 0, ?, NULL)",
            params![id, kind, started_at, ended_at, planned_ms],
        )
        .map_err(map_err)?;
        Ok(())
    }

    /// 「残す」「今日やる」と決めた。動いていないタスクの数え直しの起点にする
    pub fn touch_task(&self, id: &str) -> Result<Task> {
        {
            let conn = self.0.lock().map_err(map_err)?;
            conn.execute("UPDATE task SET touched_at = ? WHERE id = ?", params![now_iso(), id])
                .map_err(map_err)?;
        }
        self.get_task(id)?.ok_or_else(|| "task not found".to_string())
    }

    pub fn open_session(
        &self,
        task_id: Option<&str>,
        kind: &str,
        planned_ms: i64,
    ) -> Result<String> {
        let id = uuid::Uuid::new_v4().to_string();
        let conn = self.0.lock().map_err(map_err)?;
        conn.execute(
            "INSERT INTO session (id, task_id, kind, started_at, planned_ms) VALUES (?, ?, ?, ?, ?)",
            params![id, task_id, kind, now_iso(), planned_ms],
        )
        .map_err(map_err)?;
        Ok(id)
    }

    pub fn close_session(
        &self,
        id: &str,
        completed: bool,
        interrupt_count: u32,
        outcome: &str,
    ) -> Result<()> {
        let conn = self.0.lock().map_err(map_err)?;
        conn.execute(
            "UPDATE session SET ended_at = ?, completed = ?, interrupt_count = ?, outcome = ?
             WHERE id = ?",
            params![
                now_iso(),
                completed as i64,
                interrupt_count as i64,
                outcome,
                id
            ],
        )
        .map_err(map_err)?;
        Ok(())
    }

    /// 集中の途中で着手先を替えたことを残す
    pub fn add_session_switch(&self, session_id: &str, task_id: &str) -> Result<()> {
        let conn = self.0.lock().map_err(map_err)?;
        conn.execute(
            "INSERT INTO session_switch (session_id, task_id, at) VALUES (?, ?, ?)",
            params![session_id, task_id, now_iso()],
        )
        .map_err(map_err)?;
        Ok(())
    }

    /* ---------------- review ---------------- */

    /// 振り返りの材料。`from` 以上 `to` 未満 (どちらも UTC の ISO 文字列)
    pub fn review_data(&self, from: &str, to: &str) -> Result<ReviewData> {
        let conn = self.0.lock().map_err(map_err)?;

        let mut stmt = conn
            .prepare(
                "SELECT id, task_id, kind, started_at, ended_at, completed, interrupt_count,
                        planned_ms, outcome
                 FROM session
                 WHERE kind IN ('focus', 'short_focus', 'untimed', 'meeting', 'rest')
                   AND started_at >= ?1 AND started_at < ?2
                 ORDER BY started_at",
            )
            .map_err(map_err)?;
        let mut sessions = stmt
            .query_map(params![from, to], |r| {
                Ok(SessionRecord {
                    id: r.get(0)?,
                    task_id: r.get(1)?,
                    kind: r.get(2)?,
                    started_at: r.get(3)?,
                    ended_at: r.get(4)?,
                    completed: r.get::<_, i64>(5)? != 0,
                    interrupt_count: r.get(6)?,
                    planned_ms: r.get(7)?,
                    outcome: r.get(8)?,
                    switches: Vec::new(),
                })
            })
            .map_err(map_err)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(map_err)?;

        let mut sw = conn
            .prepare("SELECT task_id, at FROM session_switch WHERE session_id = ? ORDER BY at")
            .map_err(map_err)?;
        for s in sessions.iter_mut() {
            s.switches = sw
                .query_map([&s.id], |r| Ok(SessionSwitch { task_id: r.get(0)?, at: r.get(1)? }))
                .map_err(map_err)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(map_err)?;
        }

        // 手を付けたタスクと、期間中に完了したタスク
        let mut ids: Vec<String> = Vec::new();
        for s in &sessions {
            if let Some(id) = &s.task_id {
                ids.push(id.clone());
            }
            for w in &s.switches {
                ids.push(w.task_id.clone());
            }
        }
        let mut done = conn
            .prepare(
                "SELECT id FROM task
                 WHERE completed_at >= ?1 AND completed_at < ?2 AND status IN ('done', 'archived')",
            )
            .map_err(map_err)?;
        for id in done
            .query_map(params![from, to], |r| r.get::<_, String>(0))
            .map_err(map_err)?
        {
            ids.push(id.map_err(map_err)?);
        }
        ids.sort();
        ids.dedup();
        let mut one = conn.prepare("SELECT * FROM task WHERE id = ?").map_err(map_err)?;
        let mut tasks = Vec::new();
        for id in &ids {
            if let Some(t) = one.query_row([id], Task::from_row).optional().map_err(map_err)? {
                tasks.push(t);
            }
        }

        // 集中の最中に書き留めた一時メモ。書き留めた後にタスクにしたものも数える
        // (作った時刻は変わらない)。捨てて消えたものは数えられない
        let mut created = conn
            .prepare("SELECT created_at FROM task WHERE created_at >= ?1 AND created_at < ?2")
            .map_err(map_err)?;
        let created: Vec<String> = created
            .query_map(params![from, to], |r| r.get(0))
            .map_err(map_err)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(map_err)?;
        let captured_in_focus = created
            .iter()
            .filter(|at| {
                sessions.iter().filter(|s| s.kind == "focus" || s.kind == "short_focus").any(|s| {
                    let end = s.ended_at.clone().unwrap_or_else(|| "9999".into());
                    at.as_str() >= s.started_at.as_str() && at.as_str() < end.as_str()
                })
            })
            .count() as i64;

        Ok(ReviewData { sessions, tasks, captured_in_focus })
    }

    /// 振り返りの一言メモ。kind は 'day' か 'week'
    pub fn get_review_note(&self, kind: &str, key: &str) -> Result<Option<String>> {
        let conn = self.0.lock().map_err(map_err)?;
        conn.query_row(
            "SELECT body FROM review_note WHERE kind = ? AND key = ?",
            params![kind, key],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_err)
    }

    /// 空なら消す
    pub fn set_review_note(&self, kind: &str, key: &str, body: &str) -> Result<()> {
        let conn = self.0.lock().map_err(map_err)?;
        if body.trim().is_empty() {
            conn.execute("DELETE FROM review_note WHERE kind = ? AND key = ?", params![kind, key])
        } else {
            conn.execute(
                "INSERT INTO review_note (kind, key, body, updated_at) VALUES (?, ?, ?, ?)
                 ON CONFLICT(kind, key) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at",
                params![kind, key, body, now_iso()],
            )
        }
        .map_err(map_err)?;
        Ok(())
    }

    /* ---------------- settings ---------------- */

    pub fn get_settings(&self) -> Result<Settings> {
        let conn = self.0.lock().map_err(map_err)?;
        let raw: Option<String> = conn
            .query_row("SELECT value FROM setting WHERE key = 'settings'", [], |r| {
                r.get(0)
            })
            .optional()
            .map_err(map_err)?;
        match raw {
            // 壊れた値や旧形式で起動不能になるより、既定値に落ちる方がまし
            Some(json) => Ok(serde_json::from_str(&json).unwrap_or_default()),
            None => Ok(Settings::default()),
        }
    }

    /// 設定ブロブとは別に、単発の値を置くための入れ物。
    /// 「次の予定」は好みの設定ではなく、その日限りの状態なので分けている。
    pub fn get_raw_setting(&self, key: &str) -> Result<Option<String>> {
        let conn = self.0.lock().map_err(map_err)?;
        conn.query_row("SELECT value FROM setting WHERE key = ?", [key], |r| r.get(0))
            .optional()
            .map_err(map_err)
    }

    /// `value` が None ならその行を消す。
    pub fn set_raw_setting(&self, key: &str, value: Option<&str>) -> Result<()> {
        let conn = self.0.lock().map_err(map_err)?;
        match value {
            Some(v) => conn.execute(
                "INSERT INTO setting (key, value) VALUES (?, ?)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, v],
            ),
            None => conn.execute("DELETE FROM setting WHERE key = ?", [key]),
        }
        .map_err(map_err)?;
        Ok(())
    }

    pub fn save_settings(&self, settings: &Settings) -> Result<()> {
        let json = serde_json::to_string(settings).map_err(map_err)?;
        let conn = self.0.lock().map_err(map_err)?;
        conn.execute(
            "INSERT INTO setting (key, value) VALUES ('settings', ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [json],
        )
        .map_err(map_err)?;
        Ok(())
    }

    /* ---------------- stats ---------------- */

    pub fn today_stats(&self) -> Result<TodayStats> {
        let since = local_today_start_utc();
        let conn = self.0.lock().map_err(map_err)?;

        let (sessions, planned): (i64, i64) = conn
            .query_row(
                "SELECT COUNT(*), COALESCE(SUM(planned_ms), 0)
                 FROM session
                 WHERE kind = 'focus' AND completed = 1 AND started_at >= ?",
                [&since],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(map_err)?;

        // 中断は完了したセッションだけでなく、投げ出したセッションの分も数える。
        // 「何回集中を切られたか」が見たい数字なので completed で絞らない。
        let interruptions: i64 = conn
            .query_row(
                "SELECT COALESCE(SUM(interrupt_count), 0) FROM session
                 WHERE kind = 'focus' AND started_at >= ?",
                [&since],
                |r| r.get(0),
            )
            .map_err(map_err)?;

        let completed_tasks: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM task WHERE status = 'done' AND completed_at >= ?",
                [&since],
                |r| r.get(0),
            )
            .map_err(map_err)?;

        Ok(TodayStats {
            completed_focus_sessions: sessions,
            completed_tasks,
            focus_minutes: planned / 60_000,
            interruptions,
        })
    }
}

/* ------------------------------------------------------------------ */
/* tests                                                               */
/* ------------------------------------------------------------------ */

/// メモの 1 行を、記号なしの文字にする。箇条書き・チェックの頭と、
/// 太字・斜体・取り消し線の記号を外す (読み方は画面の noteMarks.ts と同じ)
fn plain_line(line: &str) -> String {
    let t = line.trim_start();
    let t = ["- [ ] ", "- [x] ", "- [X] ", "- "]
        .iter()
        .find_map(|h| t.strip_prefix(h))
        .unwrap_or(t);
    strip_marks(&t.chars().collect::<Vec<_>>())
}

fn strip_marks(c: &[char]) -> String {
    let at = |i: usize, p: &str| p.chars().enumerate().all(|(k, ch)| c.get(i + k) == Some(&ch));
    let mut out = String::new();
    let mut i = 0;
    while i < c.len() {
        let pair = ["**", "~~"].into_iter().find(|p| at(i, p));
        if let Some(p) = pair {
            if let Some(close) = (i + 2..c.len()).find(|&j| at(j, p)) {
                if close > i + 2 {
                    out.push_str(&strip_marks(&c[i + 2..close]));
                    i = close + 2;
                    continue;
                }
            }
        } else if c[i] == '*' && c.get(i + 1).is_some_and(|&n| n != ' ') {
            let close = (i + 2..c.len())
                .find(|&j| c[j] == '*' && c.get(j + 1) != Some(&'*') && c[j - 1] != '*' && c[j - 1] != ' ');
            if let Some(close) = close {
                out.push_str(&strip_marks(&c[i + 1..close]));
                i = close + 1;
                continue;
            }
        }
        out.push(c[i]);
        i += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_db() -> Db {
        let path = std::env::temp_dir().join(format!("pomo-test-{}.db", uuid::Uuid::new_v4()));
        Db::open(&path).expect("open temp db")
    }

    #[test]
    fn projects_take_free_colors_and_subtasks_follow_the_parent() {
        let db = temp_db();
        let a = db.create_project("A社").unwrap();
        let b = db.create_project("B社").unwrap();
        assert_ne!(a.color, b.color);

        let p = db.create_task_in("見積もり", "todo", None, false, Some(&a.id)).unwrap();
        assert_eq!(p.project_id.as_deref(), Some(a.id.as_str()));
        // サブタスクは渡したものではなく親のプロジェクトに入る
        let s = db.create_task_in("単価を調べる", "todo", Some(&p.id), false, Some(&b.id)).unwrap();
        assert_eq!(s.project_id.as_deref(), Some(a.id.as_str()));

        // 親を付け替えると子も変わる
        db.set_task_project(&p.id, Some(&b.id)).unwrap();
        assert_eq!(db.get_task(&s.id).unwrap().unwrap().project_id.as_deref(), Some(b.id.as_str()));

        // よそのタスクを子にすると、親のプロジェクトに入る
        let x = db.create_task("問合せ", "todo", None).unwrap();
        db.move_task(&x.id, Some(&p.id), None).unwrap();
        assert_eq!(db.get_task(&x.id).unwrap().unwrap().project_id.as_deref(), Some(b.id.as_str()));
        // 親から外しても持って出る
        db.move_task(&x.id, None, None).unwrap();
        assert_eq!(db.get_task(&x.id).unwrap().unwrap().project_id.as_deref(), Some(b.id.as_str()));

        // 使っているものは消せない。使っていないものは消せる
        assert!(db.delete_project(&b.id).is_err());
        db.delete_project(&a.id).unwrap();
        assert!(db.get_project(&a.id).unwrap().is_none());
    }

    #[test]
    fn converting_a_parent_lines_its_subtasks_up_where_it_was() {
        let db = temp_db();
        let first = db.create_task("最初", "todo", None).unwrap();
        let parent = db.create_task("C社案件", "todo", None).unwrap();
        db.update_task(&parent.id, &TaskPatch { note: Some(Some("担当: 山田".into())), ..Default::default() })
            .unwrap();
        let s1 = db.create_task("要件を聞く", "todo", Some(&parent.id)).unwrap();
        let s2 = db.create_task("見積もり", "todo", Some(&parent.id)).unwrap();
        let last = db.create_task("最後", "todo", None).unwrap();

        let project = db.convert_to_project(&parent.id).unwrap();
        assert_eq!(project.name, "C社案件");
        assert_eq!(project.note.as_deref(), Some("担当: 山田"));

        let open = db.list_tasks(None).unwrap();
        let names: Vec<&str> = open.iter().map(|t| t.title.as_str()).collect();
        assert_eq!(names, vec!["最初", "要件を聞く", "見積もり", "最後"]);
        for id in [&s1.id, &s2.id] {
            let t = db.get_task(id).unwrap().unwrap();
            assert_eq!(t.parent_id, None);
            assert_eq!(t.project_id.as_deref(), Some(project.id.as_str()));
        }
        // 親は一覧から外れるが、記録のために残る
        let p = db.get_task(&parent.id).unwrap().unwrap();
        assert_eq!(p.status, "archived");
        assert_eq!(p.project_id.as_deref(), Some(project.id.as_str()));
        let _ = (first, last);
    }

    fn ymd(y: i32, m: u32, d: u32) -> chrono::NaiveDate {
        chrono::NaiveDate::from_ymd_opt(y, m, d).unwrap()
    }

    #[test]
    fn review_data_keeps_switches_and_counts_captures_in_focus() {
        let db = temp_db();
        let a = db.create_task("資料", "todo", None).unwrap();
        let b = db.create_task("返信", "todo", None).unwrap();
        let from = "2000-01-01T00:00:00.000Z";
        let to = "2999-01-01T00:00:00.000Z";

        let sid = db.open_session(Some(&a.id), "focus", 25 * 60_000).unwrap();
        db.add_session_switch(&sid, &b.id).unwrap();
        // 集中の最中に書き留めた一時メモ
        db.create_task("思いつき", "inbox", None).unwrap();
        db.close_session(&sid, true, 0, "rang").unwrap();
        // 集中の外で書いたものは数えない
        db.create_task("あとで", "inbox", None).unwrap();

        let data = db.review_data(from, to).unwrap();
        assert_eq!(data.sessions.len(), 1);
        assert_eq!(data.sessions[0].task_id.as_deref(), Some(a.id.as_str()));
        assert_eq!(data.sessions[0].switches.len(), 1);
        assert_eq!(data.sessions[0].switches[0].task_id, b.id);
        let ids: Vec<_> = data.tasks.iter().map(|t| t.id.clone()).collect();
        assert!(ids.contains(&a.id) && ids.contains(&b.id));
        assert_eq!(data.captured_in_focus, 1);
    }

    #[test]
    fn review_note_is_one_per_day_and_empty_removes_it() {
        let db = temp_db();
        db.set_review_note("day", "2026-09-25", "午前が捗った").unwrap();
        db.set_review_note("day", "2026-09-25", "午前が捗った。午後は細切れ").unwrap();
        assert_eq!(
            db.get_review_note("day", "2026-09-25").unwrap().as_deref(),
            Some("午前が捗った。午後は細切れ")
        );
        assert_eq!(db.get_review_note("week", "2026-09-25").unwrap(), None);
        db.set_review_note("day", "2026-09-25", "  ").unwrap();
        assert_eq!(db.get_review_note("day", "2026-09-25").unwrap(), None);
    }

    #[test]
    fn daily_routine_spawns_once_a_day_and_not_while_open() {
        let db = temp_db();
        let r = db.create_routine("メール確認").unwrap();
        db.update_routine(&r.id, &RoutinePatch { period: Some("daily".into()), ..Default::default() })
            .unwrap();

        assert_eq!(db.spawn_due_routines(ymd(2026, 9, 16)).unwrap(), 1);
        // 同じ日にもう一度呼んでも増えない
        assert_eq!(db.spawn_due_routines(ymd(2026, 9, 16)).unwrap(), 0);
        // 前の分が未完了なら翌日も追加しない
        assert_eq!(db.spawn_due_routines(ymd(2026, 9, 17)).unwrap(), 0);

        let open = db.list_tasks(Some(vec!["todo".into()])).unwrap();
        assert_eq!(open.len(), 1);
        assert_eq!(open[0].routine_id.as_deref(), Some(r.id.as_str()));
        assert_eq!(open[0].due.as_deref(), Some("2026-09-16"));

        // 片付ければ翌日また追加される。前の完了分は「済み」から外れる
        db.set_task_status(&open[0].id, "done").unwrap();
        assert_eq!(db.spawn_due_routines(ymd(2026, 9, 17)).unwrap(), 1);
        let done = db.list_tasks(Some(vec!["done".into()])).unwrap();
        assert!(done.is_empty(), "前の完了分は archived になる");
    }

    #[test]
    fn weekly_and_monthly_routines_know_their_day() {
        let db = temp_db();
        let w = db.create_routine("週報").unwrap();
        db.update_routine(
            &w.id,
            &RoutinePatch { period: Some("weekly".into()), period_days: Some("1,5".into()), ..Default::default() },
        )
        .unwrap();
        let w = db.get_routine(&w.id).unwrap().unwrap();
        assert!(w.is_due_on(ymd(2026, 9, 14)), "月曜");
        assert!(!w.is_due_on(ymd(2026, 9, 15)), "火曜");
        assert!(w.is_due_on(ymd(2026, 9, 18)), "金曜");

        let m = db.create_routine("請求書").unwrap();
        db.update_routine(
            &m.id,
            &RoutinePatch { period: Some("monthly".into()), period_days: Some("31".into()), ..Default::default() },
        )
        .unwrap();
        let m = db.get_routine(&m.id).unwrap().unwrap();
        assert!(!m.is_due_on(ymd(2026, 9, 29)));
        // 30 日までの月は月末に読み替える
        assert!(m.is_due_on(ymd(2026, 9, 30)));
        // 逃しても、その月のうちなら追加する。追加した後は追加しない
        assert_eq!(db.spawn_due_routines(ymd(2026, 10, 3)).unwrap(), 0, "10/3 は 31 日より前");
        assert_eq!(db.spawn_due_routines(ymd(2026, 11, 2)).unwrap(), 1, "10/31 を逃して 11/2");
        assert_eq!(db.spawn_due_routines(ymd(2026, 11, 3)).unwrap(), 0);
    }

    fn with_due(db: &Db, title: &str, parent: Option<&str>, due: Option<&str>) -> Task {
        let t = db.create_task(title, "todo", parent).expect("create");
        if let Some(due) = due {
            db.update_task(
                &t.id,
                &TaskPatch {
                    due: Some(Some(due.to_string())),
                    ..Default::default()
                },
            )
            .expect("set due")
        } else {
            t
        }
    }

    fn titles(tasks: &[Task]) -> Vec<&str> {
        tasks.iter().map(|t| t.title.as_str()).collect()
    }

    #[test]
    fn candidates_put_siblings_first_then_nearest_due() {
        let db = temp_db();
        let parent = with_due(&db, "parent", None, None);
        let s1 = with_due(&db, "sub-done-first", Some(&parent.id), Some("2026-12-01"));
        with_due(&db, "sub-sibling", Some(&parent.id), None);
        with_due(&db, "far", None, Some("2026-09-20"));
        with_due(&db, "near", None, Some("2026-09-15"));
        with_due(&db, "no-due", None, None);

        let got = db
            .next_candidates(&s1.id, Some(&parent.id), 4)
            .expect("candidates");

        // 兄弟サブタスクは期限が無くても最優先。その後は期限の近い順。
        assert_eq!(titles(&got), vec!["sub-sibling", "near", "far", "parent"]);
    }

    #[test]
    fn candidates_order_by_due_and_push_undated_last() {
        let db = temp_db();
        with_due(&db, "no-due", None, None);
        with_due(&db, "far", None, Some("2026-09-20"));
        let done_one = with_due(&db, "done-one", None, Some("2026-09-01"));
        with_due(&db, "near", None, Some("2026-09-15"));

        let got = db.next_candidates(&done_one.id, None, 10).expect("candidates");

        assert_eq!(titles(&got), vec!["near", "far", "no-due"]);
    }

    #[test]
    fn candidates_exclude_done_tasks() {
        let db = temp_db();
        let a = with_due(&db, "a", None, Some("2026-09-10"));
        let b = with_due(&db, "b", None, Some("2026-09-11"));
        db.set_task_status(&b.id, "done").expect("done");

        let got = db.next_candidates(&a.id, None, 10).expect("candidates");

        assert!(got.is_empty(), "完了したタスクは候補に出さない: {:?}", titles(&got));
    }

    #[test]
    fn promoting_a_single_line_leaves_the_note_empty() {
        let db = temp_db();
        let inbox = db.create_task("プリンタのトナーを補充", "inbox", None).unwrap();

        let task = db.promote_inbox(&inbox.id).expect("promote");

        assert_eq!(task.title, "プリンタのトナーを補充");
        assert_eq!(task.note, None);
        assert_eq!(task.status, "todo");
    }

    #[test]
    fn promoting_pasted_text_keeps_the_first_line_as_the_name() {
        let db = temp_db();
        let pasted = "見積書の差し替え依頼

お世話になっております。
添付の見積書ですが、金額に誤りがありました。";
        let inbox = db.create_task(pasted, "inbox", None).unwrap();

        let task = db.promote_inbox(&inbox.id).expect("promote");

        assert_eq!(task.title, "見積書の差し替え依頼");
        // 全文はメモに残る。名前を短くしただけで情報を捨てない
        assert_eq!(task.note.as_deref(), Some(pasted));
    }

    #[test]
    fn routines_follow_the_given_order() {
        let db = temp_db();
        let a = db.create_routine("A").unwrap();
        let b = db.create_routine("B").unwrap();
        let c = db.create_routine("C").unwrap();

        db.reorder_routines(&[c.id.clone(), a.id.clone(), b.id.clone()]).unwrap();

        let names: Vec<String> = db.list_routines().unwrap().into_iter().map(|r| r.title).collect();
        assert_eq!(names, ["C", "A", "B"]);
    }

    #[test]
    fn promoting_a_decorated_memo_drops_the_marks_from_the_name() {
        let db = temp_db();
        let memo = "- [ ] **見積書**を*今日中に*送る\n~~旧版~~";
        let inbox = db.create_task(memo, "inbox", None).unwrap();

        let task = db.promote_inbox(&inbox.id).expect("promote");

        assert_eq!(task.title, "見積書を今日中に送る");
        // 記号つきの全文はメモに残る
        assert_eq!(task.note.as_deref(), Some(memo));
        // 対にならない記号や掛け算の * は文字のまま
        assert_eq!(plain_line("a * b * c **x"), "a * b * c **x");
    }

    #[test]
    fn promoting_a_very_long_line_truncates_the_name_but_keeps_the_text() {
        let db = temp_db();
        let long = "あ".repeat(200);
        let inbox = db.create_task(&long, "inbox", None).unwrap();

        let task = db.promote_inbox(&inbox.id).expect("promote");

        assert_eq!(task.title.chars().count(), 81, "80 文字 + 省略記号");
        assert!(task.title.ends_with('…'));
        assert_eq!(task.note.as_deref(), Some(long.as_str()));
    }

    #[test]
    fn demoting_folds_note_and_subtasks_into_one_memo() {
        let db = temp_db();
        let parent = db.create_task("請求書の差し替え", "todo", None).unwrap();
        db.update_task(
            &parent.id,
            &TaskPatch {
                note: Some(Some("先方から連絡あり".into())),
                due: Some(Some("2026-09-20".into())),
                ..Default::default()
            },
        )
        .unwrap();
        let sub = db.create_task("金額を確認", "todo", Some(&parent.id)).unwrap();
        db.update_task(
            &sub.id,
            &TaskPatch {
                note: Some(Some("税抜きか税込みか".into())),
                ..Default::default()
            },
        )
        .unwrap();
        db.create_task("再送する", "todo", Some(&parent.id)).unwrap();

        let memo = db.demote_to_inbox(&parent.id).expect("demote");

        assert_eq!(memo.status, "inbox");
        assert_eq!(memo.note, None);
        assert_eq!(memo.due, None);
        assert_eq!(
            memo.title,
            "請求書の差し替え

先方から連絡あり

- 金額を確認
税抜きか税込みか
- 再送する"
        );
        // サブタスクは本文に畳まれたので行としては残さない
        assert!(db.get_task(&sub.id).unwrap().is_none());
    }

    #[test]
    fn creating_at_top_puts_it_before_everything() {
        let db = temp_db();
        db.create_task("a", "todo", None).unwrap();
        db.create_task("b", "todo", None).unwrap();
        db.create_task_at("first", "todo", None, true).unwrap();
        db.create_task_at("last", "todo", None, false).unwrap();

        let listed = db.list_tasks(Some(vec!["todo".into()])).unwrap();
        assert_eq!(titles(&listed), vec!["first", "a", "b", "last"]);
    }

    #[test]
    fn moving_reorders_within_the_same_level() {
        let db = temp_db();
        let a = db.create_task("a", "todo", None).unwrap();
        let b = db.create_task("b", "todo", None).unwrap();
        let c = db.create_task("c", "todo", None).unwrap();

        // c を a の直後へ
        db.move_task(&c.id, None, Some(&a.id)).expect("move");

        let listed = db.list_tasks(Some(vec!["todo".into()])).unwrap();
        assert_eq!(titles(&listed), vec!["a", "c", "b"]);
        assert_eq!(listed[0].id, a.id);
        assert_eq!(listed[2].id, b.id);
    }

    #[test]
    fn moving_to_the_front_puts_it_first() {
        let db = temp_db();
        let a = db.create_task("a", "todo", None).unwrap();
        db.create_task("b", "todo", None).unwrap();
        let c = db.create_task("c", "todo", None).unwrap();

        db.move_task(&c.id, None, None).expect("move");

        let listed = db.list_tasks(Some(vec!["todo".into()])).unwrap();
        assert_eq!(titles(&listed), vec!["c", "a", "b"]);
        assert_eq!(listed[1].id, a.id);
    }

    #[test]
    fn a_task_can_become_a_subtask_and_come_back() {
        let db = temp_db();
        let parent = db.create_task("parent", "todo", None).unwrap();
        let lone = db.create_task("lone", "todo", None).unwrap();

        db.move_task(&lone.id, Some(&parent.id), None).expect("to sub");
        assert_eq!(
            db.get_task(&lone.id).unwrap().unwrap().parent_id.as_deref(),
            Some(parent.id.as_str())
        );

        db.move_task(&lone.id, None, Some(&parent.id)).expect("back");
        assert_eq!(db.get_task(&lone.id).unwrap().unwrap().parent_id, None);
    }

    #[test]
    fn a_task_with_subtasks_cannot_become_a_subtask() {
        let db = temp_db();
        let parent = db.create_task("parent", "todo", None).unwrap();
        db.create_task("child", "todo", Some(&parent.id)).unwrap();
        let other = db.create_task("other", "todo", None).unwrap();

        let err = db.move_task(&parent.id, Some(&other.id), None);

        assert!(err.is_err(), "1 階層までに保つ");
        assert_eq!(db.get_task(&parent.id).unwrap().unwrap().parent_id, None);
    }

    #[test]
    fn a_task_cannot_be_put_under_itself() {
        let db = temp_db();
        let a = db.create_task("a", "todo", None).unwrap();
        assert!(db.move_task(&a.id, Some(&a.id), None).is_err());
    }

    #[test]
    fn waiting_keeps_the_reason_and_the_follow_up_date() {
        let db = temp_db();
        let t = db.create_task("見積もりをもらう", "todo", None).unwrap();

        let waiting = db
            .set_waiting(&t.id, Some("A 社の回答"), Some("2026-09-20"))
            .expect("set");

        assert_eq!(waiting.status, "waiting");
        assert_eq!(waiting.waiting_for.as_deref(), Some("A 社の回答"));
        assert_eq!(waiting.waiting_until.as_deref(), Some("2026-09-20"));
    }

    #[test]
    fn clearing_waiting_returns_it_to_todo_and_drops_the_reason() {
        let db = temp_db();
        let t = db.create_task("見積もりをもらう", "todo", None).unwrap();
        db.set_waiting(&t.id, Some("A 社の回答"), Some("2026-09-20")).unwrap();

        let back = db.clear_waiting(&t.id).expect("clear");

        assert_eq!(back.status, "todo");
        assert_eq!(back.waiting_for, None);
        assert_eq!(back.waiting_until, None);
    }

    #[test]
    fn waiting_tasks_are_not_offered_as_the_next_thing_to_do() {
        let db = temp_db();
        let done_now = db.create_task("いま終えた", "todo", None).unwrap();
        let blocked = db.create_task("返事待ち", "todo", None).unwrap();
        db.create_task("手を付けられる", "todo", None).unwrap();
        db.set_waiting(&blocked.id, Some("先方"), None).unwrap();

        let got = db.next_candidates(&done_now.id, None, 10).expect("candidates");

        assert_eq!(titles(&got), vec!["手を付けられる"]);
    }

    #[test]
    fn demoting_a_plain_task_keeps_just_its_name() {
        let db = temp_db();
        let task = db.create_task("トナーを補充", "todo", None).unwrap();

        let memo = db.demote_to_inbox(&task.id).expect("demote");

        assert_eq!(memo.title, "トナーを補充");
        assert_eq!(memo.status, "inbox");
    }

    #[test]
    fn trashing_a_parent_takes_its_subtasks_and_restore_brings_them_back() {
        let db = temp_db();
        let parent = db.create_task("請求書対応", "todo", None).unwrap();
        let sub = db.create_task("金額を確認", "todo", Some(&parent.id)).unwrap();

        db.trash_task(&parent.id).expect("trash");

        // 通常の一覧からは消える
        let listed = db.list_tasks(None).unwrap();
        assert!(listed.is_empty(), "ゴミ箱の中身は一覧に出さない");
        // ゴミ箱には親だけ並ぶ (子は親と一緒に戻るので個別には出さない)
        let trash = db.list_trash().unwrap();
        assert_eq!(trash.len(), 1);
        assert_eq!(trash[0].id, parent.id);
        // 子も一緒にゴミ箱へ入っている
        assert_eq!(db.get_task(&sub.id).unwrap().unwrap().status, "trashed");

        let restored = db.restore_task(&parent.id).expect("restore");

        assert_eq!(restored.status, "todo");
        assert_eq!(db.get_task(&sub.id).unwrap().unwrap().status, "todo");
        assert!(db.list_trash().unwrap().is_empty());
    }

    #[test]
    fn restoring_returns_an_item_to_the_status_it_had() {
        let db = temp_db();
        let memo = db.create_task("あとで調べる", "inbox", None).unwrap();
        let done = db.create_task("片付いた仕事", "todo", None).unwrap();
        db.set_task_status(&done.id, "done").unwrap();

        db.trash_task(&memo.id).unwrap();
        db.trash_task(&done.id).unwrap();

        assert_eq!(db.restore_task(&memo.id).unwrap().status, "inbox");
        assert_eq!(db.restore_task(&done.id).unwrap().status, "done");
    }

    #[test]
    fn purging_empties_the_trash_and_leaves_everything_else() {
        let db = temp_db();
        let keep = db.create_task("残す", "todo", None).unwrap();
        let drop = db.create_task("捨てる", "todo", None).unwrap();
        db.trash_task(&drop.id).unwrap();

        let removed = db.purge_trash().expect("purge");

        assert_eq!(removed, 1);
        assert!(db.get_task(&drop.id).unwrap().is_none());
        assert!(db.get_task(&keep.id).unwrap().is_some());
    }

    #[test]
    fn empty_due_string_clears_the_due_date() {
        let db = temp_db();
        let t = with_due(&db, "t", None, Some("2026-09-15"));
        assert_eq!(t.due.as_deref(), Some("2026-09-15"));

        let cleared = db
            .update_task(
                &t.id,
                &TaskPatch {
                    due: Some(Some(String::new())),
                    ..Default::default()
                },
            )
            .expect("clear due");

        assert_eq!(cleared.due, None);
    }

    #[test]
    fn list_tells_when_a_task_was_last_worked_on() {
        let db = temp_db();
        let a = db.create_task("資料づくり", "todo", None).unwrap();
        let b = db.create_task("見積もり", "todo", None).unwrap();
        let listed = db.list_tasks(None).unwrap();
        let find = |l: &[Task], id: &str| l.iter().find(|t| t.id == id).cloned().unwrap();
        assert_eq!(find(&listed, &a.id).last_worked_at, None, "手を付けていなければ空");

        // 集中で手を付ける / 途中で切り替えて手を付ける / タイマーなしの記録
        let s1 = db.open_session(Some(&a.id), "focus", 1500_000).unwrap();
        db.add_session_switch(&s1, &b.id).unwrap();
        db.add_untimed_session(Some(&a.id), "2026-10-19T00:00:00.000Z", "2026-10-19T00:15:00.000Z")
            .unwrap();
        let listed = db.list_tasks(None).unwrap();
        assert!(find(&listed, &a.id).last_worked_at.is_some());
        assert!(find(&listed, &b.id).last_worked_at.is_some(), "切り替えた先も手を付けたことになる");

        // 「残す」と決めた日時が残る
        let touched = db.touch_task(&b.id).unwrap();
        assert!(touched.touched_at.is_some());
    }

    #[test]
    fn someday_tasks_are_listed_but_not_suggested_next() {
        let db = temp_db();
        let parent = db.create_task("いつかやる企画", "todo", None).unwrap();
        let sub = db.create_task("下調べ", "todo", Some(&parent.id)).unwrap();
        let other = db.create_task("今週の報告", "todo", None).unwrap();
        db.set_task_status(&parent.id, "someday").unwrap();

        let listed = db.list_tasks(None).unwrap();
        assert!(listed.iter().any(|t| t.id == parent.id && t.status == "someday"));

        let next = db.next_candidates(&other.id, None, 10).unwrap();
        assert!(!next.iter().any(|t| t.id == parent.id), "いつかのタスクは候補に出ない");
        assert!(!next.iter().any(|t| t.id == sub.id), "いつかのタスクのサブタスクも出ない");
    }

    #[test]
    fn untimed_work_is_not_counted_as_pomodoros() {
        let db = temp_db();
        let a = db.create_task("資料づくり", "todo", None).unwrap();
        let now = chrono::Utc::now();
        let from = (now - chrono::Duration::minutes(20)).to_rfc3339_opts(SecondsFormat::Millis, true);
        let to = now.to_rfc3339_opts(SecondsFormat::Millis, true);
        db.add_untimed_session(Some(&a.id), &from, &to).unwrap();
        assert_eq!(db.today_stats().unwrap().completed_focus_sessions, 0);
        let data = db.review_data(&from, "9999").unwrap();
        let s = data.sessions.iter().find(|s| s.kind == "untimed").expect("振り返りには出る");
        assert_eq!(s.planned_ms, 20 * 60_000);
        assert!(data.tasks.iter().any(|t| t.id == a.id));
    }

    #[test]
    fn meetings_and_rests_are_recorded_without_a_task() {
        let db = temp_db();
        let now = chrono::Utc::now();
        let from = (now - chrono::Duration::minutes(60)).to_rfc3339_opts(SecondsFormat::Millis, true);
        let mid = (now - chrono::Duration::minutes(15)).to_rfc3339_opts(SecondsFormat::Millis, true);
        let to = now.to_rfc3339_opts(SecondsFormat::Millis, true);
        db.add_away_session("meeting", &from, &mid).unwrap();
        db.add_away_session("rest", &mid, &to).unwrap();
        assert_eq!(db.today_stats().unwrap().completed_focus_sessions, 0);
        let data = db.review_data(&from, "9999").unwrap();
        let kinds: Vec<_> = data.sessions.iter().map(|s| (s.kind.as_str(), s.planned_ms, s.task_id.is_none())).collect();
        assert_eq!(kinds, vec![("meeting", 45 * 60_000, true), ("rest", 15 * 60_000, true)]);
        assert!(data.tasks.is_empty());
    }
}
