import { invoke } from "@tauri-apps/api/core";
import type {
  AwayKind,
  Project,
  Routine,
  RoutinePatch,
  Settings,
  Task,
  TaskStatus,
  TimerSnapshot,
  TodayStats,
} from "./types";
import type { ReviewData } from "./review";

export interface TaskPatch {
  title?: string;
  /** 空文字を渡すとメモを外す */
  note?: string;
  status?: TaskStatus;
  parentId?: string | null;
  urgency?: number | null;
  importance?: number | null;
  estimatePomodoros?: number | null;
  /** "YYYY-MM-DD"。空文字を渡すと期限を外す */
  due?: string;
  /** 完了したサブタスクを隠すか (親タスクごと) */
  hideDoneSubs?: boolean;
}


/* ---------- tasks ---------- */

export const listTasks = (statuses?: TaskStatus[]) =>
  invoke<Task[]>("list_tasks", { statuses: statuses ?? null });

/** `atTop` なら一覧の先頭に、省略すれば末尾に積む。サブタスクは親のプロジェクトに入る */
export const createTask = (
  title: string,
  status: TaskStatus,
  parentId?: string | null,
  atTop = false,
  projectId: string | null = null,
) => invoke<Task>("create_task", { title, status, parentId: parentId ?? null, atTop, projectId });

/** Quick Capture 専用。必ず inbox に入り、inbox://added を emit する */
export const quickCapture = (title: string, atTop = false) =>
  invoke<Task>("quick_capture", { title, atTop });

export const updateTask = (id: string, patch: TaskPatch) =>
  invoke<Task>("update_task", { id, patch });

export const setTaskStatus = (id: string, status: TaskStatus) =>
  invoke<Task>("set_task_status", { id, status });

/** Inbox の 1 件をタスクにする。貼り付けた文章は 1 行目が名前、全文がメモになる */
export const promoteInbox = (id: string) => invoke<Task>("promote_inbox", { id });

/* ---------- 待ち ---------- */

/** タスクを待ちにする。相手の動きが要因で、自分では進められない状態 */
export const setWaiting = (id: string, waitingFor: string, waitingUntil: string) =>
  invoke<Task>("set_waiting", {
    id,
    waitingFor: waitingFor || null,
    waitingUntil: waitingUntil || null,
  });

/** 待ちを解いて、また手を付けられる状態に戻す */
export const clearWaiting = (id: string) => invoke<Task>("clear_waiting", { id });

/** タスクを一時メモに戻す。名前・メモ・サブタスクが 1 つの文章に畳まれる */
export const demoteToInbox = (id: string) => invoke<Task>("demote_to_inbox", { id });

/* ---------- ゴミ箱 ---------- */

/** 画面からの「削除」「捨てる」はこちら。戻せる */
export const trashTask = (id: string) => invoke<void>("trash_task", { id });
export const restoreTask = (id: string) => invoke<Task>("restore_task", { id });
/* ---------- プロジェクト ---------- */

export interface ProjectPatch {
  name?: string;
  color?: string;
  /** 空文字を渡すとメモを外す */
  note?: string;
}

/** 終えたものも含めて全部 */
export const listProjects = () => invoke<Project[]>("list_projects");
export const createProject = (name: string) => invoke<Project>("create_project", { name });
export const updateProject = (id: string, patch: ProjectPatch) =>
  invoke<Project>("update_project", { id, patch });
/** 終える / 戻す。残っているタスクの扱いは先に済ませておく */
export const setProjectClosed = (id: string, closed: boolean) =>
  invoke<Project>("set_project_closed", { id, closed });
/** タスクが 1 件も付いていないときだけ消せる */
export const deleteProject = (id: string) => invoke<void>("delete_project", { id });
/** タスクのプロジェクトを付け替える (null で外す)。子も一緒に変わる */
export const setTaskProject = (id: string, projectId: string | null) =>
  invoke<Task>("set_task_project", { id, projectId });
/** 親タスクをプロジェクトに変える。子はそのプロジェクトのタスクとして親の位置に並ぶ */
export const convertToProject = (id: string) => invoke<Project>("convert_to_project", { id });

/* ---------- 定型タスク ---------- */

export const listRoutines = () => invoke<Routine[]>("list_routines");
export const createRoutine = (title: string) => invoke<Routine>("create_routine", { title });
export const updateRoutine = (id: string, patch: RoutinePatch) =>
  invoke<Routine>("update_routine", { id, patch });
export const deleteRoutine = (id: string) => invoke<void>("delete_routine", { id });
/** 定型を並べ直す。ids は上からの順 */
export const reorderRoutines = (ids: string[]) => invoke<void>("reorder_routines", { ids });
/** 定型から今すぐ 1 件起こす */
export const spawnRoutine = (id: string) => invoke<Task>("spawn_routine", { id });

export const listTrash = () => invoke<Task[]>("list_trash");
export const emptyTrash = () => invoke<number>("empty_trash");

/** ゴミ箱から完全に消す。戻せない */
export const deleteTask = (id: string) => invoke<void>("delete_task", { id });

export const reorderTasks = (ids: string[]) => invoke<void>("reorder_tasks", { ids });

/**
 * タスクを別の位置へ動かす。並べ替えと階層の移動を兼ねる。
 * `parentId` が null なら最上位、`afterId` の直後に置く (null なら先頭)。
 */
export const moveTask = (id: string, parentId: string | null, afterId: string | null) =>
  invoke<void>("move_task", { id, parentId, afterId });

export const inboxCount = () => invoke<number>("inbox_count");

/* ---------- timer ---------- */

export const timerState = () => invoke<TimerSnapshot>("timer_state");
export const timerStart = (taskId: string | null) => invoke<TimerSnapshot>("timer_start", { taskId });
/** 短い集中を始める。助走なのでポモドーロとしては数えない */
export const timerStartShort = (taskId: string | null) =>
  invoke<TimerSnapshot>("timer_start_short", { taskId });
export const timerPause = () => invoke<TimerSnapshot>("timer_pause");
export const timerResume = () => invoke<TimerSnapshot>("timer_resume");
/** 現在のフェーズを完了扱いにせず次へ進める */
export const timerSkip = () => invoke<TimerSnapshot>("timer_skip");
/** セッションを中断して Idle に戻す */
export const timerStop = () => invoke<TimerSnapshot>("timer_stop");
/** タスク切り替え等の「割り込み」を記録する */
export const timerInterrupt = (reason: string) =>
  invoke<TimerSnapshot>("timer_interrupt", { reason });

export const setCurrentTask = (taskId: string | null) =>
  invoke<void>("set_current_task", { taskId });

/** 着手先を切り替える。同じ仕事の内訳の中での移動は中断に数えない */
export const switchCurrentTask = (taskId: string) =>
  invoke<TimerSnapshot>("switch_current_task", { taskId });

/* ---------- タスクが早く終わったとき ---------- */

/** 着手中のタスクを完了にする。集中中はタイマーを止めず選択待ちに入る */
export const completeCurrentTask = () => invoke<TimerSnapshot>("complete_current_task");
/** 着手中のタスクを待ちにする。完了と同じく、残り時間の使い道を聞く流れに入る */
export const waitCurrentTask = (waitingFor: string, waitingUntil: string) =>
  invoke<TimerSnapshot>("wait_current_task", {
    waitingFor: waitingFor || null,
    waitingUntil: waitingUntil || null,
  });
/** Focus View をモニタ 1 枚いっぱいに広げる / 小窓に戻す */
export const setFocusFullscreen = (on: boolean) =>
  invoke<Settings>("set_focus_fullscreen", { on });
/** 小休止中の暗幕を外す / 掛け直す。今の小休止の間だけ効く */
export const setBreakDim = (on: boolean) => invoke<TimerSnapshot>("set_break_dim", { on });
/** 残り時間を見直しに充てる */
export const chooseReview = () => invoke<TimerSnapshot>("choose_review");
/** 同じセッションを引き継いで次の 1 件へ */
export const chooseHandoff = (taskId: string) =>
  invoke<TimerSnapshot>("choose_handoff", { taskId });
/** 残り時間を切り上げて小休止へ。ポモドーロは完了として数える */
export const chooseBreak = () => invoke<TimerSnapshot>("choose_break");
/** 「次にやる」候補。兄弟サブタスク優先、次に期限の近い順 */
export const nextCandidates = (limit = 3) => invoke<Task[]>("next_candidates", { limit });

/* ---------- settings / stats ---------- */

export const getSettings = () => invoke<Settings>("get_settings");
export const saveSettings = (settings: Settings) => invoke<Settings>("save_settings", { settings });
export const todayStats = () => invoke<TodayStats>("today_stats");

/* ---------------- 振り返り ---------------- */

/** 振り返りの材料。from 以上 to 未満 (UTC の ISO 文字列) */
export const reviewData = (from: string, to: string) => invoke<ReviewData>("review_data", { from, to });
/** 振り返りの一言メモ (day / week) と、朝の整理の記録 (tidy: その日に済ませたか飛ばしたか) */
export type NoteKind = "day" | "week" | "tidy";
export const getReviewNote = (kind: NoteKind, key: string) =>
  invoke<string | null>("get_review_note", { kind, key });
/** 空文字なら消える */
export const setReviewNote = (kind: NoteKind, key: string, body: string) =>
  invoke<void>("set_review_note", { kind, key, body });

/* ---------- 朝の整理 ---------- */

/** 「残す」「今日やる」と決めた。動いていない日数をここから数え直す */
export const touchTask = (id: string) => invoke<Task>("touch_task", { id });

/* ---------- タイマーなしの知らせ ---------- */

export interface NudgeInfo {
  /** タイマーなしで作業を始めた時刻 */
  since: string | null;
  minutes: number;
  /** 選んでいるタスク */
  currentTask: Task | null;
  /** ボタンに出す長さ (分) */
  focusMinutes: number;
  shortFocusMinutes: number;
}
export const nudgeInfo = () => invoke<NudgeInfo>("nudge_info");
/**
 * 知らせから集中に入る。title があれば、その名前のタスクを作って始める。
 * short なら短い集中で始め、鳴ったら小休止に入る
 */
export const nudgeStart = (taskId: string | null, title: string | null, short = false) =>
  invoke<TimerSnapshot>("nudge_start", { taskId, title, short });
/** 知らせを閉じる (30 分は出さない) */
export const nudgeSnooze = () => invoke<void>("nudge_snooze");

/* ---------- 会議・休憩 ---------- */

export interface AwayInfo {
  kind: AwayKind;
  /** 終わる時刻 (ISO) */
  until: string;
  /** 右下の小窓を出しているか */
  pillShown: boolean;
}

/** 会議中・休憩中にする。minutes 分後か、until (ISO) まで。その間はタイマーなしの時間を数えない */
export const awayStart = (kind: AwayKind, minutes: number | null, until: string | null) =>
  invoke<void>("away_start", { kind, minutes, until });
/** 延ばす */
export const awayExtend = (minutes: number) => invoke<void>("away_extend", { minutes });
/** 終えた。ここからタイマーなしの時間を数え直す */
export const awayEnd = () => invoke<void>("away_end");
/** 会議中・休憩中なら、その種類と終わる時刻。どちらでもなければ null */
export const awayInfo = () => invoke<AwayInfo | null>("away_info");
/** 右下の小窓を出す・隠す。会議・休憩は続く */
export const awayPill = (show: boolean) => invoke<void>("away_pill", { show });
/** 知らせを閉じて管理画面を出す */
export const nudgeOpenManage = () => invoke<void>("nudge_open_manage");
export const resizeNudge = (height: number) => invoke<void>("resize_nudge", { height });

/** 全画面の Focus View で、一時メモの入力欄を出す目印 (タスク名の行の横の中心と下端)。null で外す */
export const setCaptureAnchor = (anchor: { x: number; y: number } | null) =>
  invoke<void>("set_capture_anchor", { x: anchor?.x ?? null, y: anchor?.y ?? null });
/** 次の出だしの 1 件。今すぐ選び、アプリを開き直したときにも選んだ状態で始まる */
export const setStartTask = (taskId: string) => invoke<void>("set_start_task", { taskId });

/* ---------- 次の予定 ---------- */

/** 次の予定 (RFC3339)。過ぎた予定は自動で消えて null が返る */
export const getNextAppointment = () => invoke<string | null>("get_next_appointment");
export const setNextAppointment = (at: string | null) =>
  invoke<void>("set_next_appointment", { at });

/* ---------- windows ---------- */

export const showManage = () => invoke<void>("show_manage");
/** ホットキー以外の入り口。画面のボタンから入力欄を開く */
export const showCapture = () => invoke<void>("show_capture");
export const hideCapture = () => invoke<void>("hide_capture");
/** 中身の高さに合わせて Focus View を伸縮させる (下端固定で上に伸びる) */
export const resizeFocus = (height: number) => invoke<void>("resize_focus", { height });
/** 中身の高さに合わせて Quick Capture を伸縮させる */
export const resizeCapture = (height: number) => invoke<void>("resize_capture", { height });
/** メモ中のリンクを既定のブラウザで開く (http/https のみ) */
export const openUrl = (url: string) => invoke<void>("open_url", { url });
/** ローカル / ネットワークのパスをエクスプローラーで開く */
export const openPath = (path: string) => invoke<void>("open_path", { path });
/** クリップボードの文字を読む。画面の側から読むと WebView2 が許可を尋ねてくるため */
export const readClipboard = () => invoke<string>("read_clipboard");

/** メモを保存する。空文字を渡すと「メモなし」になる */
export const setNote = (id: string, note: string) => updateTask(id, { note });
