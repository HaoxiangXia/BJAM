use serde::Deserialize;
use std::collections::VecDeque;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, RunEvent, State};
use tokio::sync::watch;

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_STDERR_LINES: usize = 40;

#[derive(Clone, Debug)]
enum BackendStatus {
    Starting,
    Ready(String),
    Failed(String),
}

struct BackendState {
    status: watch::Sender<BackendStatus>,
    stderr_lines: Arc<Mutex<VecDeque<String>>>,
    child: Mutex<Option<Child>>,
    cache_dir: PathBuf,
    run_id: String,
    cleanup_session: Mutex<bool>,
}

impl BackendState {
    fn new(cache_dir: PathBuf, run_id: String) -> Self {
        let (status, _) = watch::channel(BackendStatus::Starting);
        Self {
            status,
            stderr_lines: Arc::new(Mutex::new(VecDeque::new())),
            child: Mutex::new(None),
            cache_dir,
            run_id,
            cleanup_session: Mutex::new(true),
        }
    }

    fn stderr_summary(&self) -> String {
        let lines = self
            .stderr_lines
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if lines.is_empty() {
            "（无 stderr 输出）".to_string()
        } else {
            lines
                .iter()
                .cloned()
                .collect::<Vec<String>>()
                .join("\n")
        }
    }

    fn set_status(&self, status: BackendStatus) {
        self.status.send_replace(status);
    }

    fn disable_session_cleanup(&self) {
        *self
            .cleanup_session
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = false;
    }

    fn kill_child(&self) {
        let child = self
            .child
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        if let Some(mut child) = child {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    fn cleanup_runtime_dirs(&self) {
        let should_cleanup = *self
            .cleanup_session
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !should_cleanup {
            return;
        }
        let session_dir = self.cache_dir.join("sessions").join(&self.run_id);
        let _ = fs::remove_dir_all(session_dir);
    }
}

#[derive(Deserialize)]
struct ReadyHandshake {
    ready: bool,
    port: u16,
}

fn sidecar_target_triple() -> &'static str {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        "x86_64-pc-windows-msvc"
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        "x86_64-unknown-linux-gnu"
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        "aarch64-apple-darwin"
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        "x86_64-apple-darwin"
    }
}

fn sidecar_candidates(app: &AppHandle) -> Vec<PathBuf> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("."));
    let triple = sidecar_target_triple();

    #[cfg(target_os = "windows")]
    let (plain, tripled) = ("bjam-backend.exe", format!("bjam-backend-{triple}.exe"));
    #[cfg(not(target_os = "windows"))]
    let (plain, tripled) = ("bjam-backend", format!("bjam-backend-{triple}"));

    let mut candidates = vec![exe_dir.join("bjam-backend").join(plain)];
    if let Ok(resource_dir) = app.path().resource_dir() {
        candidates.push(resource_dir.join("bjam-backend").join(plain));
    }
    candidates.push(exe_dir.join("resources").join("bjam-backend").join(plain));
    candidates.push(exe_dir.join(plain));
    candidates.push(exe_dir.join(&tripled));

    #[cfg(debug_assertions)]
    {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        candidates.push(manifest_dir.join("resources").join("bjam-backend").join(plain));
        candidates.push(manifest_dir.join("binaries").join(&tripled));
    }

    candidates
}

fn resolve_sidecar(app: &AppHandle) -> Result<PathBuf, String> {
    let candidates = sidecar_candidates(app);
    for candidate in &candidates {
        if candidate.is_file() {
            return Ok(candidate.clone());
        }
    }
    let searched = candidates
        .iter()
        .map(|path| path.display().to_string())
        .collect::<Vec<_>>()
        .join("; ");
    Err(format!("未找到后端 sidecar，已搜索：{searched}"))
}

fn launch_sidecar(app: &AppHandle, sidecar: &Path, cache_dir: &Path) -> Result<(), String> {
    let state = app.state::<BackendState>();
    let mut command = Command::new(sidecar);
    command
        .arg("--port")
        .arg("0")
        .arg("--parent-pid")
        .arg(std::process::id().to_string())
        .arg("--cache-dir")
        .arg(cache_dir)
        .env("BJAM_RUN_ID", &state.run_id)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = command.spawn().map_err(|error| {
        format!(
            "无法启动后端 sidecar {}：{error}",
            sidecar.display()
        )
    })?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "无法读取后端 sidecar 的 stdout 管道".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "无法读取后端 sidecar 的 stderr 管道".to_string())?;
    *state
        .child
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(child);

    // Drain stderr continuously, retaining only the newest lines for startup
    // failures and timeouts.
    let stderr_lines = state.stderr_lines.clone();
    std::thread::spawn(move || {
        let reader = BufReader::new(stderr);
        for line in reader.lines().map_while(Result::ok) {
            let mut lines = stderr_lines
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            while lines.len() >= MAX_STDERR_LINES {
                lines.pop_front();
            }
            lines.push_back(line.trim_end().chars().take(600).collect());
        }
    });

    // Reading the handshake before returning keeps cold start (PyInstaller
    // onefile extraction) out of the WebView invoke path until it is ready.
    // The blocking read runs on a helper thread so a hung sidecar is killed
    // after HANDSHAKE_TIMEOUT and its stderr can still be summarized.
    let (handshake_tx, handshake_rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = handshake_tx.send(read_handshake(BufReader::new(stdout)));
    });
    let result = match handshake_rx.recv_timeout(HANDSHAKE_TIMEOUT) {
        Ok(result) => result,
        Err(mpsc::RecvTimeoutError::Timeout) => Err(format!(
            "后端 sidecar 握手超时（{} 秒）",
            HANDSHAKE_TIMEOUT.as_secs()
        )),
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            Err("后端 sidecar 握手线程异常退出".to_string())
        }
    };
    match result {
        Ok(port) => {
            state.set_status(BackendStatus::Ready(format!("http://127.0.0.1:{port}")));
            Ok(())
        }
        Err(reason) => {
            state.kill_child();
            state.set_status(BackendStatus::Failed(reason));
            Err("后端 sidecar 握手失败".to_string())
        }
    }
}

fn read_handshake(mut reader: BufReader<std::process::ChildStdout>) -> Result<u16, String> {
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => {
                return Err("后端 sidecar 在握手前退出".to_string());
            }
            Ok(_) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let handshake: ReadyHandshake = serde_json::from_str(trimmed)
                    .map_err(|error| format!("后端 sidecar 握手 JSON 非法：{error}"))?;
                if !handshake.ready {
                    return Err("后端 sidecar 报告 ready=false".to_string());
                }
                if handshake.port == 0 {
                    return Err("后端 sidecar 返回了无效端口 0".to_string());
                }
                return Ok(handshake.port);
            }
            Err(error) => {
                return Err(format!("读取后端 sidecar 握手失败：{error}"));
            }
        }
    }
}

fn start_backend(app: AppHandle) {
    let cache_dir = app.state::<BackendState>().cache_dir.clone();

    if let Ok(override_url) = std::env::var("BJAM_BACKEND_URL") {
        let trimmed = override_url.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            let state = app.state::<BackendState>();
            state.disable_session_cleanup();
            state.set_status(BackendStatus::Ready(trimmed.to_string()));
            return;
        }
    }

    let state = app.state::<BackendState>();
    let sidecar = match resolve_sidecar(&app) {
        Ok(path) => path,
        Err(message) => {
            state.set_status(BackendStatus::Failed(message));
            return;
        }
    };

    if let Err(error) = launch_sidecar(&app, &sidecar, &cache_dir) {
        let state = app.state::<BackendState>();
        let current = state.status.borrow().clone();
        if !matches!(current, BackendStatus::Failed(_)) {
            state.set_status(BackendStatus::Failed(error));
        }
    }
}

async fn wait_for_backend(state: &BackendState) -> Result<String, String> {
    let mut receiver = state.status.subscribe();
    let deadline = tokio::time::Instant::now() + HANDSHAKE_TIMEOUT;

    loop {
        let current = { receiver.borrow().clone() };
        match current {
            BackendStatus::Ready(url) => return Ok(url),
            BackendStatus::Failed(reason) => {
                return Err(format!(
                    "后端启动失败：{reason}\nstderr 摘要：\n{}",
                    state.stderr_summary()
                ));
            }
            BackendStatus::Starting => {}
        }

        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err(format!(
                "后端启动超时（{} 秒）。stderr 摘要：\n{}",
                HANDSHAKE_TIMEOUT.as_secs(),
                state.stderr_summary()
            ));
        }
        match tokio::time::timeout(remaining, receiver.changed()).await {
            Ok(Ok(())) => continue,
            Ok(Err(_)) => {
                return Err(format!(
                    "后端状态通道已关闭。stderr 摘要：\n{}",
                    state.stderr_summary()
                ));
            }
            Err(_) => {
                return Err(format!(
                    "后端启动超时（{} 秒）。stderr 摘要：\n{}",
                    HANDSHAKE_TIMEOUT.as_secs(),
                    state.stderr_summary()
                ));
            }
        }
    }
}

#[tauri::command]
async fn get_backend_url(state: State<'_, BackendState>) -> Result<String, String> {
    wait_for_backend(state.inner()).await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![get_backend_url])
        .setup(|app| {
            let exe_dir = std::env::current_exe()
                .ok()
                .and_then(|path| path.parent().map(Path::to_path_buf))
                .unwrap_or_else(|| PathBuf::from("."));
            let cache_dir = exe_dir.join(".cache");
            let run_id = format!(
                "run-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|duration| duration.as_nanos())
                    .unwrap_or_default()
            );
            app.manage(BackendState::new(cache_dir, run_id));

            let handle = app.handle().clone();
            std::thread::spawn(move || start_backend(handle));

            let show_handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(8));
                if let Some(window) = show_handle.get_webview_window("main") {
                    if !window.is_visible().unwrap_or(false) {
                        let _ = window.show();
                    }
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build BJAM Slicer");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = handle.try_state::<BackendState>() {
                state.kill_child();
                state.cleanup_runtime_dirs();
            }
        }
    });
}
