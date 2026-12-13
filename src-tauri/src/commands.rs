use tauri::{AppHandle, Emitter, Manager, State};

use crate::db::{
    Db, Project, ProjectPatch, ReviewData, Routine, RoutinePatch, Settings, Task, TaskPatch, TodayStats,
};
use crate::timer::{self, TimerSnapshot};
use crate::windows;
use crate::{EV_INBOX_ADDED, EV_ROUTINES_CHANGED, EV_SETTINGS_CHANGED, EV_TASKS_CHANGED};

type R<T> = Result<T, String>;

/// 次の予定を置く setting のキー
const NEXT_APPOINTMENT: &str = "next_appointment";

/* ---------------- tasks ---------------- */

#[tauri::command]
pub fn list_tasks(db: State<'_, Db>, statuses: Option<Vec<String>>) -> R<Vec<Task>> {
    db.list_tasks(statuses)
}

#[tauri::command]
pub fn create_task(
    app: AppHandle,
    db: State<'_, Db>,
    title: String,
    status: String,
    parent_id: Option<String>,
    at_top: Option<bool>,
    project_id: Option<String>,
) -> R<Task> {
    let task = db.create_task_in(
        title.trim(),
        &status,
        parent_id.as_deref(),
        at_top.unwrap_or(false),
        project_id.as_deref(),
    )?;
    let _ = app.emit(EV_TASKS_CHANGED, ());
    Ok(task)
}

/// Quick Capture の着地点。必ず inbox に入り、専用イベントを流す。
///
/// 分類も確認もさせないのが要点。Focus View 側はこのイベントを受けて
/// 件数ではなくパルスだけを出す。
#[tauri::command]
pub fn quick_capture(
    app: AppHandle,
    db: State<'_, Db>,
    title: String,
    at_top: Option<bool>,
) -> R<Task> {
    let title = title.trim();
    if title.is_empty() {
        return Err("empty title".into());
    }
    let task = db.create_task_at(title, "inbox", None, at_top.unwrap_or(false))?;
    let _ = app.emit(
        EV_INBOX_ADDED,
        serde_json::json!({ "taskId": task.id, "title": task.title }),
    );
    let _ = app.emit(EV_TASKS_CHANGED, ());
    Ok(task)
}

/// 「次にやる 1 件」が id そのものか、id の子孫か。親を待ちやゴミ箱に
/// 回すと、選んでいた子も一緒に手を動かせなくなる
fn current_is_under(app: &AppHandle, db: &Db, id: &str) -> bool {
    let Some(mut cur) = timer::state(app).current_task_id else {
        return false;
    };
    // 親をたどる。壊れたデータで輪になっていても止まるよう、深さに上限を置く
    for _ in 0..32 {
        if cur == id {
            return true;
        }
        match db.get_task(&cur).ok().flatten().and_then(|t| t.parent_id) {
            Some(parent) => cur = parent,
            None => return false,
        }
    }
    false
}

#[tauri::command]
pub fn update_task(app: AppHandle, db: State<'_, Db>, id: String, patch: TaskPatch) -> R<Task> {
    let task = db.update_task(&id, &patch)?;
    // 一時メモに戻ったものは「次にやる 1 件」ではいられない。「タスクに
    // して次にやる」を Ctrl+Z で戻したときに、一時メモが選ばれたまま
    // 残って、伏せる設定では一覧ごと薄いままになっていた
    if task.status == "inbox" && timer::state(&app).current_task_id.as_deref() == Some(id.as_str()) {
        timer::set_current_task(&app, None)?;
    }
    let _ = app.emit(EV_TASKS_CHANGED, ());
    Ok(task)
}

#[tauri::command]
pub fn set_task_status(app: AppHandle, db: State<'_, Db>, id: String, status: String) -> R<Task> {
    let task = db.set_task_status(&id, &status)?;
    // 選んだままの 1 件を一覧から完了にしたら、選択も外す (待ちと同じ)。
    // 終わったものを「次にやる」に据えたままだと、伏せる設定では一覧が
    // 薄いまま残る。集中中の完了は complete_current_task が受け持つので、
    // タイマーが止まっているときだけ
    if status == "done"
        && timer::state(&app).phase == timer::Phase::Idle
        && timer::state(&app).current_task_id.as_deref() == Some(id.as_str())
    {
        timer::set_current_task(&app, None)?;
    }
    let _ = app.emit(EV_TASKS_CHANGED, ());
    Ok(task)
}

/// Inbox の 1 件をタスクにする。貼り付けた文章は 1 行目が名前、全文がメモになる。
#[tauri::command]
pub fn promote_inbox(app: AppHandle, db: State<'_, Db>, id: String) -> R<Task> {
    let task = db.promote_inbox(&id)?;
    let _ = app.emit(EV_TASKS_CHANGED, ());
    Ok(task)
}

/// タスクを待ちにする。相手の動きが要因なので、着手対象からは外す。
#[tauri::command]
pub fn set_waiting(
    app: AppHandle,
    db: State<'_, Db>,
    id: String,
    waiting_for: Option<String>,
    waiting_until: Option<String>,
) -> R<Task> {
    // 待ちのタスクは手を動かせない。選んだままにしておく意味がない。
    // 子を選んでいて親を待ちにしたときも同じ (子だけ「次にやる」に残る)。
    // 待ちにした後は親の状態が変わるので、先に確かめる
    let release = current_is_under(&app, &db, &id);
    let task = db.set_waiting(&id, waiting_for.as_deref(), waiting_until.as_deref())?;
    if release {
        timer::set_current_task(&app, None)?;
    }
    let _ = app.emit(EV_TASKS_CHANGED, ());
    Ok(task)
}

#[tauri::command]
pub fn clear_waiting(app: AppHandle, db: State<'_, Db>, id: String) -> R<Task> {
    let task = db.clear_waiting(&id)?;
    let _ = app.emit(EV_TASKS_CHANGED, ());
    Ok(task)
}

/// タスクを一時メモに戻す。名前・メモ・サブタスクを 1 つの文章に畳む。
#[tauri::command]
pub fn demote_to_inbox(app: AppHandle, db: State<'_, Db>, id: String) -> R<Task> {
    // 着手対象だったもの (か、その子) が一時メモに畳まれたら、選択も外す。
    // 畳むとサブタスクは消えるので、先に確かめる
    let release = current_is_under(&app, &db, &id);
    let memo = db.demote_to_inbox(&id)?;
    if release {
        timer::set_current_task(&app, None)?;
    }
    let _ = app.emit(EV_TASKS_CHANGED, ());
    Ok(memo)
}

/// タスクをゴミ箱へ入れる。誤って消したときに戻せるようにするため、
/// 画面からの「削除」「捨てる」はすべてこちらを通す。
#[tauri::command]
pub fn trash_task(app: AppHandle, db: State<'_, Db>, id: String) -> R<()> {
    // 子も一緒にゴミ箱へ入るので、子を選んでいたときも外す
    let release = current_is_under(&app, &db, &id);
    db.trash_task(&id)?;
    if release {
        timer::set_current_task(&app, None)?;
    }
    let _ = app.emit(EV_TASKS_CHANGED, ());
    Ok(())
}

#[tauri::command]
pub fn restore_task(app: AppHandle, db: State<'_, Db>, id: String) -> R<Task> {
    let task = db.restore_task(&id)?;
    let _ = app.emit(EV_TASKS_CHANGED, ());
    Ok(task)
}

#[tauri::command]
pub fn list_trash(db: State<'_, Db>) -> R<Vec<Task>> {
    db.list_trash()
}

#[tauri::command]
pub fn empty_trash(app: AppHandle, db: State<'_, Db>) -> R<usize> {
    let removed = db.purge_trash()?;
    let _ = app.emit(EV_TASKS_CHANGED, ());
    Ok(removed)
}

/// ゴミ箱から完全に消す。戻せない。
#[tauri::command]
pub fn delete_task(app: AppHandle, db: State<'_, Db>, id: String) -> R<()> {
    // 消したタスク (か、一緒に消える子) が「次にやる 1 件」だった場合は選択も外す
    let release = current_is_under(&app, &db, &id);
    db.delete_task(&id)?;
    if release {
        timer::set_current_task(&app, None)?;
    }
    let _ = app.emit(EV_TASKS_CHANGED, ());
    Ok(())
}

/// タスクを別の位置へ動かす。並べ替えと階層の移動を兼ねる。
#[tauri::command]
pub fn move_task(
    app: AppHandle,
    db: State<'_, Db>,
    id: String,
    parent_id: Option<String>,
    after_id: Option<String>,
) -> R<()> {
    db.move_task(&id, parent_id.as_deref(), after_id.as_deref())?;
    let _ = app.emit(EV_TASKS_CHANGED, ());
    Ok(())
}

#[tauri::command]
pub fn reorder_tasks(app: AppHandle, db: State<'_, Db>, ids: Vec<String>) -> R<()> {
    db.reorder_tasks(&ids)?;
    let _ = app.emit(EV_TASKS_CHANGED, ());
    Ok(())
}

#[tauri::command]
pub fn inbox_count(db: State<'_, Db>) -> R<i64> {
    db.inbox_count()
}

/* ---------------- projects ----------------
 * プロジェクトの変化もタスクの変化として知らせる。一覧の色の帯と
 * 絞り込みは、タスクと一緒に読み直すため
 */

#[tauri::command]
pub fn list_projects(db: State<'_, Db>) -> R<Vec<Project>> {
    db.list_projects()
}

#[tauri::command]
pub fn create_project(app: AppHandle, db: State<'_, Db>, name: String) -> R<Project> {
    let p = db.create_project(&name)?;
    let _ = app.emit(EV_TASKS_CHANGED, ());
    Ok(p)
}

#[tauri::command]
pub fn update_project(app: AppHandle, db: State<'_, Db>, id: String, patch: ProjectPatch) -> R<Project> {
    let p = db.update_project(&id, &patch)?;
    let _ = app.emit(EV_TASKS_CHANGED, ());
    Ok(p)
}

#[tauri::command]
pub fn set_project_closed(app: AppHandle, db: State<'_, Db>, id: String, closed: bool) -> R<Project> {
    let p = db.set_project_closed(&id, closed)?;
    let _ = app.emit(EV_TASKS_CHANGED, ());
    Ok(p)
}

#[tauri::command]
pub fn delete_project(app: AppHandle, db: State<'_, Db>, id: String) -> R<()> {
    db.delete_project(&id)?;
    let _ = app.emit(EV_TASKS_CHANGED, ());
    Ok(())
}

#[tauri::command]
pub fn set_task_project(
    app: AppHandle,
    db: State<'_, Db>,
    id: String,
    project_id: Option<String>,
) -> R<Task> {
    let t = db.set_task_project(&id, project_id.as_deref())?;
    let _ = app.emit(EV_TASKS_CHANGED, ());
    Ok(t)
}

/// 親タスクをプロジェクトに変える。親は一覧から外れるので、親を選んでいたら外す
#[tauri::command]
pub fn convert_to_project(app: AppHandle, db: State<'_, Db>, id: String) -> R<Project> {
    let release = timer::state(&app).current_task_id.as_deref() == Some(id.as_str());
    let p = db.convert_to_project(&id)?;
    if release {
        timer::set_current_task(&app, None)?;
    }
    let _ = app.emit(EV_TASKS_CHANGED, ());
    Ok(p)
}

/* ---------------- timer ---------------- */

#[tauri::command]
pub fn timer_state(app: AppHandle) -> TimerSnapshot {
    timer::state(&app)
}

#[tauri::command]
pub fn timer_start(app: AppHandle, task_id: Option<String>) -> R<TimerSnapshot> {
    timer::start(&app, task_id)
}

/// 短い集中を始める。ポモドーロとしては数えない助走。
#[tauri::command]
pub fn timer_start_short(app: AppHandle, task_id: Option<String>) -> R<TimerSnapshot> {
    timer::start_short(&app, task_id)
}

#[tauri::command]
pub fn timer_pause(app: AppHandle) -> R<TimerSnapshot> {
    timer::pause(&app)
}

#[tauri::command]
pub fn timer_resume(app: AppHandle) -> R<TimerSnapshot> {
    timer::resume(&app)
}

#[tauri::command]
pub fn timer_skip(app: AppHandle) -> R<TimerSnapshot> {
    timer::skip(&app)
}

#[tauri::command]
pub fn timer_stop(app: AppHandle) -> R<TimerSnapshot> {
    timer::stop(&app)
}

#[tauri::command]
pub fn timer_interrupt(app: AppHandle, reason: String) -> R<TimerSnapshot> {
    timer::interrupt(&app, &reason)
}

/// 着手中のタスクを完了にする。集中中はタイマーを止めず、
/// 残り時間の使い道を待つ状態になる。
#[tauri::command]
pub fn complete_current_task(app: AppHandle) -> R<TimerSnapshot> {
    timer::complete_current_task(&app)
}

/// 着手中のタスクを待ちにする。要因と催促の日は管理画面と同じものを取る。
#[tauri::command]
pub fn wait_current_task(
    app: AppHandle,
    waiting_for: Option<String>,
    waiting_until: Option<String>,
) -> R<TimerSnapshot> {
    timer::wait_current_task(&app, waiting_for, waiting_until)
}

/// Focus View をモニタ 1 枚いっぱいに広げる / 小窓に戻す。
///
/// 広げる前に、今その窓が載っているモニタを行き先として覚える。
/// 補助モニタに出したいのに、次からどこに出るか分からないのでは困る。
#[tauri::command]
pub fn set_focus_fullscreen(app: AppHandle, on: bool) -> R<Settings> {
    let db = app.state::<Db>();
    let mut settings = db.get_settings()?;
    settings.focus_fullscreen = on;
    if on {
        windows::remember_focus_monitor(&app);
    }
    db.save_settings(&settings)?;
    windows::apply_focus_fullscreen(&app);
    let _ = app.emit(EV_SETTINGS_CHANGED, ());
    Ok(settings)
}

/// 小休止中の暗幕を外す / 掛け直す。今の小休止の間だけ効く。
#[tauri::command]
pub fn set_break_dim(app: AppHandle, on: bool) -> R<TimerSnapshot> {
    timer::set_dim(&app, on)
}

#[tauri::command]
pub fn choose_review(app: AppHandle) -> R<TimerSnapshot> {
    timer::choose_review(&app)
}

#[tauri::command]
pub fn choose_handoff(app: AppHandle, task_id: String) -> R<TimerSnapshot> {
    timer::choose_handoff(&app, task_id)
}

#[tauri::command]
pub fn choose_break(app: AppHandle) -> R<TimerSnapshot> {
    timer::choose_break(&app)
}

#[tauri::command]
pub fn next_candidates(app: AppHandle, limit: Option<i64>) -> R<Vec<Task>> {
    timer::next_candidates(&app, limit.unwrap_or(3))
}

/// 着手先を切り替える。同じ仕事の内訳の中での移動は中断に数えない。
#[tauri::command]
pub fn switch_current_task(app: AppHandle, task_id: String) -> R<TimerSnapshot> {
    timer::switch_current_task(&app, task_id)
}

#[tauri::command]
pub fn set_current_task(app: AppHandle, db: State<'_, Db>, task_id: Option<String>) -> R<()> {
    // 選び直したら、振り返りで決めた「次の出だし」は用済み
    let _ = db.set_raw_setting(START_TASK, None);
    timer::set_current_task(&app, task_id)
}

/// 振り返りで決めた「次の出だしの 1 件」。今すぐ選ぶうえに控えておき、
/// アプリを閉じて翌朝開いたときにも選んだ状態で始まるようにする
pub const START_TASK: &str = "start_task";

#[tauri::command]
pub fn set_start_task(app: AppHandle, db: State<'_, Db>, task_id: String) -> R<()> {
    timer::set_current_task(&app, Some(task_id.clone()))?;
    db.set_raw_setting(START_TASK, Some(&task_id))
}

/* ---------------- review ---------------- */

#[tauri::command]
pub fn review_data(db: State<'_, Db>, from: String, to: String) -> R<ReviewData> {
    db.review_data(&from, &to)
}

#[tauri::command]
pub fn get_review_note(db: State<'_, Db>, kind: String, key: String) -> R<Option<String>> {
    db.get_review_note(&kind, &key)
}

#[tauri::command]
pub fn set_review_note(db: State<'_, Db>, kind: String, key: String, body: String) -> R<()> {
    db.set_review_note(&kind, &key, &body)
}

/* ---------------- settings / stats ---------------- */

#[tauri::command]
pub fn get_settings(db: State<'_, Db>) -> R<Settings> {
    db.get_settings()
}

#[tauri::command]
pub fn save_settings(app: AppHandle, settings: Settings) -> R<Settings> {
    let previous = app.state::<Db>().get_settings()?;
    app.state::<Db>().save_settings(&settings)?;
    // ホットキーが変わったら登録し直す。ここを忘れると設定が効かない
    if previous.hotkey != settings.hotkey {
        crate::shortcut::rebind(&app, &previous.hotkey, &settings.hotkey)?;
    }
    if previous.start_hotkey != settings.start_hotkey {
        crate::shortcut::rebind_start(&app, &previous.start_hotkey, &settings.start_hotkey)?;
    }
    if previous.always_on_top != settings.always_on_top {
        windows::apply_always_on_top(&app, settings.always_on_top);
    }
    if previous.focus_fullscreen != settings.focus_fullscreen {
        if settings.focus_fullscreen {
            windows::remember_focus_monitor(&app);
        }
        windows::apply_focus_fullscreen(&app);
    }
    // 小休止中に切り替えたなら、その小休止から効かせる
    if previous.break_dim != settings.break_dim
        || previous.break_dim_strength != settings.break_dim_strength
    {
        windows::sync_dim(&app, timer::state(&app).phase);
    }
    let _ = app.emit(EV_SETTINGS_CHANGED, ());
    Ok(settings)
}

/// 次の予定 (会議など) の時刻。RFC3339。
///
/// 過ぎた予定は残さない。翌日に前日の予定が効いたままだと、
/// 理由の分からないまま開始ボタンが止まることになる。
#[tauri::command]
pub fn get_next_appointment(db: State<'_, Db>) -> R<Option<String>> {
    let Some(raw) = db.get_raw_setting(NEXT_APPOINTMENT)? else {
        return Ok(None);
    };
    match chrono::DateTime::parse_from_rfc3339(&raw) {
        Ok(at) if at > chrono::Utc::now() => Ok(Some(raw)),
        _ => {
            db.set_raw_setting(NEXT_APPOINTMENT, None)?;
            Ok(None)
        }
    }
}

#[tauri::command]
pub fn set_next_appointment(app: AppHandle, db: State<'_, Db>, at: Option<String>) -> R<()> {
    db.set_raw_setting(NEXT_APPOINTMENT, at.as_deref())?;
    let _ = app.emit(EV_SETTINGS_CHANGED, ());
    Ok(())
}

#[tauri::command]
pub fn today_stats(db: State<'_, Db>) -> R<TodayStats> {
    db.today_stats()
}

/* ---------------- 朝の整理 ---------------- */

/// 「残す」「今日やる」と決めた。動いていないタスクの数え直しの起点にする
#[tauri::command]
pub fn touch_task(app: AppHandle, db: State<'_, Db>, id: String) -> R<Task> {
    let task = db.touch_task(&id)?;
    let _ = app.emit(EV_TASKS_CHANGED, ());
    Ok(task)
}

/* ---------------- タイマーなしの知らせ ---------------- */

#[tauri::command]
pub fn nudge_info(app: AppHandle) -> crate::nudge::NudgeInfo {
    crate::nudge::info(&app)
}

/// 知らせから集中に入る。`title` があれば、その名前のタスクを一覧の先頭に
/// 作って始める (「今やっていたこと」を書いて始める)。`short` なら短い集中で
/// 始め、鳴ったら小休止に入る
#[tauri::command]
pub fn nudge_start(
    app: AppHandle,
    db: State<'_, Db>,
    task_id: Option<String>,
    title: Option<String>,
    short: Option<bool>,
) -> R<TimerSnapshot> {
    let id = match (task_id, title.as_deref().map(str::trim)) {
        (_, Some(t)) if !t.is_empty() => {
            let task = db.create_task_at(t, "todo", None, true)?;
            let _ = app.emit(EV_TASKS_CHANGED, ());
            task.id
        }
        (Some(id), _) => id,
        _ => return Err("task is required".into()),
    };
    crate::nudge::start(&app, id, short.unwrap_or(false))
}

/// 知らせを閉じる (30 分は出さない)
#[tauri::command]
pub fn nudge_snooze(app: AppHandle) {
    crate::nudge::snooze(&app, crate::nudge::LATER_MS);
}

/* ---------------- 会議中 ---------------- */

/// 会議中・休憩中にする。`minutes` 分後か、`until` (RFC3339) まで
#[tauri::command]
pub fn away_start(
    app: AppHandle,
    kind: crate::nudge::AwayKind,
    minutes: Option<i64>,
    until: Option<String>,
) -> R<()> {
    let now = timer::now_ms();
    let end = match (minutes, until.as_deref()) {
        // 長さで選んだときは、終わる時刻を 5 分の区切りにそろえる。基本は
        // 切り上げ (14:32 に 30 分 → 15:05)、過ぎて 1 分半未満なら切り捨て
        // (14:31 に 30 分 → 15:00)。指定した時刻はそのまま
        (Some(m), _) if m > 0 => crate::nudge::snap_to_5min(now + m * 60_000),
        (_, Some(s)) => chrono::DateTime::parse_from_rfc3339(s)
            .map_err(|e| e.to_string())?
            .timestamp_millis(),
        _ => return Err("minutes or until is required".into()),
    };
    if end <= now {
        return Err("end time is in the past".into());
    }
    // 小休止の途中から会議・休憩に入るときは、小休止を切り上げてから。
    // 会議・休憩は手が空いている (Idle) 間だけ続く
    if timer::state(&app).phase.is_break() {
        timer::skip(&app)?;
    }
    crate::nudge::away_start(&app, kind, end);
    Ok(())
}

#[tauri::command]
pub fn away_extend(app: AppHandle, minutes: i64) {
    crate::nudge::away_extend(&app, minutes.max(1) * 60_000);
}

#[tauri::command]
pub fn away_end(app: AppHandle) {
    crate::nudge::away_end(&app);
}

/// 会議・休憩の小窓を出す・隠す
#[tauri::command]
pub fn away_pill(app: AppHandle, show: bool) {
    crate::nudge::away_pill(&app, show);
}

/// 会議中・休憩中なら、その種類と終わる時刻。どちらでもなければ null
#[tauri::command]
pub fn away_info(app: AppHandle) -> Option<crate::nudge::AwayInfo> {
    crate::nudge::away_info(&app)
}

/// 知らせの窓を出して、管理画面を前に出す (タスクを選びに行く)
#[tauri::command]
pub fn nudge_open_manage(app: AppHandle) {
    crate::nudge::snooze(&app, crate::nudge::LATER_MS);
    windows::show_manage(&app);
}

/// 全画面の Focus View で、一時メモの入力欄を出す目印 (タスク名の行の横の中心と下端)
#[tauri::command]
pub fn set_capture_anchor(x: Option<f64>, y: Option<f64>) {
    windows::set_capture_anchor(x.zip(y));
}

#[tauri::command]
pub fn resize_nudge(app: AppHandle, height: f64) {
    windows::resize_nudge(&app, height);
}

/* ---------------- windows ---------------- */

#[tauri::command]
pub fn show_manage(app: AppHandle) {
    windows::show_manage(&app);
}

/// メモ中のリンクを既定のブラウザで開く。
///
/// webview 内で遷移させるとアプリ自体が別のページに化けるので、必ず外で開く。
/// メモは貼り付けた文章なので、http/https 以外は弾く。file: や custom scheme を
/// そのまま起動させない。
#[tauri::command]
pub fn open_url(app: AppHandle, url: String) -> R<()> {
    let ok = url.starts_with("http://") || url.starts_with("https://");
    if !ok {
        return Err(format!("refused to open non-web url: {url}"));
    }
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}

/// クリップボードの文字を読む (メモの右クリックの「貼り付け」)。
///
/// 画面の側 (navigator.clipboard.readText) から読むと、WebView2 が
/// 「クリップボードの参照を許可しますか」と毎回のように尋ねてくる。
/// 貼り付けのたびに聞かれては使えないので、こちらで読んで渡す。
/// 書き込み (コピー) は画面の側でも尋ねられないので、そのまま
#[tauri::command]
pub fn read_clipboard() -> R<String> {
    clip::read_text()
}

#[cfg(windows)]
mod clip {
    use std::ffi::c_void;

    const CF_UNICODETEXT: u32 = 13;

    #[link(name = "user32")]
    extern "system" {
        fn OpenClipboard(hwnd: *mut c_void) -> i32;
        fn CloseClipboard() -> i32;
        fn GetClipboardData(format: u32) -> *mut c_void;
        fn IsClipboardFormatAvailable(format: u32) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalLock(mem: *mut c_void) -> *mut c_void;
        fn GlobalUnlock(mem: *mut c_void) -> i32;
        fn GlobalSize(mem: *mut c_void) -> usize;
    }

    pub fn read_text() -> Result<String, String> {
        unsafe {
            if IsClipboardFormatAvailable(CF_UNICODETEXT) == 0 {
                // 画像だけなど、文字が無い。貼るものが無いだけで失敗ではない
                return Ok(String::new());
            }
            // ほかのアプリが開いている最中だと失敗する。少し待って何度か試す
            let mut opened = false;
            for _ in 0..5 {
                if OpenClipboard(std::ptr::null_mut()) != 0 {
                    opened = true;
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            if !opened {
                return Err("clipboard is busy".into());
            }
            let text = (|| {
                let h = GetClipboardData(CF_UNICODETEXT);
                if h.is_null() {
                    return Ok(String::new());
                }
                let p = GlobalLock(h) as *const u16;
                if p.is_null() {
                    return Err("clipboard lock failed".to_string());
                }
                // 終わりの 0 までを読む。念のため確保された大きさを超えない
                let max = GlobalSize(h) / 2;
                let mut len = 0;
                while len < max && *p.add(len) != 0 {
                    len += 1;
                }
                let s = String::from_utf16_lossy(std::slice::from_raw_parts(p, len));
                GlobalUnlock(h);
                Ok(s)
            })();
            CloseClipboard();
            // Windows の改行 (CRLF) は textarea では LF
            text.map(|s| s.replace("\r\n", "\n"))
        }
    }
}

#[cfg(not(windows))]
mod clip {
    pub fn read_text() -> Result<String, String> {
        Err("clipboard is not supported on this platform".into())
    }
}

/// ローカルまたはネットワークのパスをエクスプローラーで開く。
///
/// 受けるのは `C:\...` のようなドライブ付きのパスと `\\server\share` の
/// UNC パスだけ。それ以外の文字列を Explorer に渡さない。ファイルなら
/// そのフォルダを開いて選択状態にし、フォルダならそのまま開く。
///
/// async にしてあるのは、ネットワークのパスの存在確認が (相手が応答しない
/// と) 何秒も待つことがあるため。同期コマンドだとその間 UI ごと止まる。
/// 何を受けてどう解決したかは startup.log に残す — 会社の PC で開けない
/// ときに、手元で再現できなくても後から追えるように。
#[tauri::command]
pub async fn open_path(path: String) -> R<()> {
    let result = open_path_sync(&path);
    crate::log_line(&format!(
        "open_path {:?} -> {}",
        path,
        match &result {
            Ok(what) => what.clone(),
            Err(e) => format!("ERROR {e}"),
        }
    ));
    result.map(|_| ())
}

/// 実際の処理。開けたときは「何をどう開いたか」を返す (ログ用)
fn open_path_sync(path: &str) -> R<String> {
    let trimmed = path.trim().trim_matches('"');
    let bytes = trimmed.as_bytes();
    let drive = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/');
    let unc = trimmed.starts_with(r"\\") && trimmed.len() > 2;
    if !(drive || unc) || trimmed.chars().any(|c| c.is_control()) {
        return Err(format!("refused to open non-path: {path}"));
    }

    // 末尾の区切りは取る。`\\server\share\folder\` でも同じ場所
    let normalized = trimmed.trim_end_matches(['\\', '/']).to_string();
    let normalized = if normalized.len() < trimmed.len() && normalized.len() <= 2 {
        trimmed.to_string()
    } else {
        normalized
    };

    // 本文から切り出したパスは、後ろに文の続きが張り付いていることがある
    // (「\\server\share\wolです」)。無ければ、後ろから 1 文字ずつ削って
    // 実在するところまで戻る。それでも無ければ、実在する親まで戻る。
    let resolved = resolve_existing(&normalized)
        .ok_or_else(|| format!("見つかりません: {normalized}"))?;

    let target = std::path::Path::new(&resolved);
    let mut cmd = std::process::Command::new("explorer.exe");
    let how = if target.is_dir() {
        cmd.arg(&resolved);
        "dir"
    } else {
        // /select, とパスは 1 つの引数として渡す。分けると Explorer が読まない
        cmd.arg(format!("/select,{resolved}"));
        "select"
    };
    cmd.spawn()
        .map(|_| format!("{how} {resolved}"))
        .map_err(|e| format!("explorer.exe を起動できません: {e}"))
}

/// 実在するパスに寄せる。そのまま在ればそれ、無ければ末尾を削りながら探す。
fn resolve_existing(path: &str) -> Option<String> {
    if std::path::Path::new(path).exists() {
        return Some(path.to_string());
    }
    // 末尾に文が張り付いている場合: 1 文字ずつ削る (最大 24 文字)
    let mut cut = path.to_string();
    for _ in 0..24 {
        match cut.char_indices().next_back() {
            Some((i, _)) if i > 2 => cut.truncate(i),
            _ => break,
        }
        if cut.ends_with(['\\', '/']) {
            continue;
        }
        if std::path::Path::new(&cut).exists() {
            return Some(cut);
        }
    }
    // 途中のフォルダ名を打ち間違えた場合: 実在する親まで戻る
    let mut parent = std::path::Path::new(path).parent();
    while let Some(p) = parent {
        let s = p.to_string_lossy();
        if s.len() <= 2 {
            break;
        }
        if p.exists() {
            return Some(s.into_owned());
        }
        parent = p.parent();
    }
    None
}

/* ---------------- 定型タスク ---------------- */

#[tauri::command]
pub fn list_routines(db: State<'_, Db>) -> R<Vec<Routine>> {
    db.list_routines()
}

#[tauri::command]
pub fn create_routine(app: AppHandle, db: State<'_, Db>, title: String) -> R<Routine> {
    let r = db.create_routine(&title)?;
    let _ = app.emit(EV_ROUTINES_CHANGED, ());
    Ok(r)
}

#[tauri::command]
pub fn update_routine(
    app: AppHandle,
    db: State<'_, Db>,
    id: String,
    patch: RoutinePatch,
) -> R<Routine> {
    let r = db.update_routine(&id, &patch)?;
    let _ = app.emit(EV_ROUTINES_CHANGED, ());
    Ok(r)
}

/// 定型を並べ直す (ドラッグで並べ替えたとき)。`ids` は上からの順
#[tauri::command]
pub fn reorder_routines(app: AppHandle, db: State<'_, Db>, ids: Vec<String>) -> R<()> {
    db.reorder_routines(&ids)?;
    let _ = app.emit(EV_ROUTINES_CHANGED, ());
    Ok(())
}

#[tauri::command]
pub fn delete_routine(app: AppHandle, db: State<'_, Db>, id: String) -> R<()> {
    db.delete_routine(&id)?;
    let _ = app.emit(EV_ROUTINES_CHANGED, ());
    Ok(())
}

/// 定型から今すぐタスクに 1 件追加する (手動)。
#[tauri::command]
pub fn spawn_routine(app: AppHandle, db: State<'_, Db>, id: String) -> R<Task> {
    let t = db.spawn_routine(&id, chrono::Local::now().date_naive())?;
    let _ = app.emit(EV_TASKS_CHANGED, ());
    let _ = app.emit(EV_ROUTINES_CHANGED, ());
    Ok(t)
}

/// 中身の高さに合わせて Quick Capture を伸縮させる。
/// 貼り付けた文章が複数行になっても、書いている内容が見えるようにする。
#[tauri::command]
pub fn resize_capture(app: AppHandle, height: f64) {
    windows::resize_capture(&app, height.clamp(60.0, 360.0));
}

/// 中身の高さに合わせて Focus View を伸縮させる。
/// 高さの決め打ちはどこかで必ず見切れるので、測った値をそのまま渡してもらう。
#[tauri::command]
pub fn resize_focus(app: AppHandle, height: f64) {
    windows::resize_focus(&app, height.clamp(100.0, 640.0));
}

/// ホットキー以外の入り口。画面のボタンからも同じ入力欄を開けるようにする。
#[tauri::command]
pub fn show_capture(app: AppHandle) {
    windows::show_capture(&app);
}

#[tauri::command]
pub fn hide_capture(app: AppHandle) {
    windows::hide_capture(&app);
}
