use super::{
    CloudFilesListing, CloudWorkspaceFolders, DriveFileItem,
    clipboard::DEFAULT_CLIPBOARD_CLEAR_SECS,
    ensure_item_parent_id, escape_drive_query_literal,
    native::{
        CloudState, FilePickerFilter, app_data_cloud_dir, create_drive_folder_raw,
        google_http_request, google_http_request_limited, now_unix_millis, now_unix_secs,
        pick_local_files, pick_local_folder, pick_save_path, random_array, random_bytes,
        with_valid_token_and_workspace,
    },
    notes_cache::{
        CloudNoteDocument, CloudNoteNode, CloudNotesTree, MAX_BATCH_UPLOAD_BYTES,
        MAX_MARKDOWN_FILE_BYTES, NoteSyncState, NotesCache, RemoteNoteMeta,
        build_conflict_copy_name, collect_markdown_folder_tree, is_reparse_point,
        normalize_markdown_filename, sanitize_entry_name, sanitize_note_id, sort_nodes,
    },
    percent_encode_query_component, sanitize_drive_id,
    vault_crypto::{
        MAX_ENCRYPTED_SNAPSHOTS, MAX_VAULT_IMPORT_BYTES, MasterKey, VAULT_FILE_NAME,
        VaultCustomField, VaultEntry, VaultEntryKind, VaultEntrySummary, VaultEnvelope,
        VaultIdleWatcher, VaultKdfParams, VaultPayload, VaultSession, compute_lockout_ms, ct_eq_32,
        decrypt_envelope, derive_key, encrypt_payload, load_latest_snapshot, make_pad_hex,
        merge_vault_entries, normalize_idle_timeout, rekey_payload, save_encrypted_snapshot,
        validate_payload,
    },
};
use crate::hud_config::VaultSecurityPreferences;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fmt,
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::atomic::Ordering,
    time::Instant,
};
use tauri::{AppHandle, Emitter, Manager, State, Url, WebviewWindow};
use windows::Win32::Foundation::HWND;
use zeroize::{Zeroize, Zeroizing};

const FOLDER_MIME: &str = "application/vnd.google-apps.folder";
const MAX_DRIVE_LIST_PAGES: usize = 5;
const MAX_MD_UPLOAD_FILES: usize = 100;

async fn run_blocking<T, F>(task_name: &'static str, f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|_| format!("{task_name}任务意外中断"))?
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultPublicStatus {
    pub initialized: bool,
    pub unlocked: bool,
    pub entry_count: Option<usize>,
    pub idle_lock_minutes: u32,
    pub lock_on_hide: bool,
    pub offline_only: bool,
    pub has_conflict: bool,
    pub remote_modified_time: Option<String>,
    pub local_snapshot_count: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopySecretResult {
    pub clear_after_seconds: u64,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultEntryInput {
    pub id: Option<String>,
    pub kind: VaultEntryKind,
    pub title: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub contact: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: String,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub favorite: bool,
    #[serde(default)]
    pub custom_fields: Vec<VaultCustomField>,
}

impl fmt::Debug for VaultEntryInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VaultEntryInput")
            .field("id", &self.id)
            .field("kind", &self.kind)
            .field("title", &"[REDACTED]")
            .field("url", &"[REDACTED]")
            .field("username", &"[REDACTED]")
            .field("password", &"[REDACTED]")
            .field("contact", &"[REDACTED]")
            .field("base_url", &"[REDACTED]")
            .field("host", &"[REDACTED]")
            .field("port", &"[REDACTED]")
            .field("notes", &"[REDACTED]")
            .field("tags_count", &self.tags.len())
            .field("favorite", &self.favorite)
            .field("custom_fields_count", &self.custom_fields.len())
            .finish()
    }
}

impl Drop for VaultEntryInput {
    fn drop(&mut self) {
        self.title.zeroize();
        self.url.zeroize();
        self.username.zeroize();
        self.password.zeroize();
        self.contact.zeroize();
        self.base_url.zeroize();
        self.host.zeroize();
        self.port.zeroize();
        self.notes.zeroize();
        for tag in &mut self.tags {
            tag.zeroize();
        }
        self.tags.clear();
        self.custom_fields.clear();
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawDriveFile {
    id: String,
    name: String,
    mime_type: Option<String>,
    size: Option<String>,
    modified_time: Option<String>,
    parents: Option<Vec<String>>,
    web_view_link: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawDriveList {
    files: Option<Vec<RawDriveFile>>,
    next_page_token: Option<String>,
}

fn validate_drive_web_view_link(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 2048
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return None;
    }
    let url = Url::parse(trimmed).ok()?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let host = url.host_str()?;
    if host.eq_ignore_ascii_case("drive.google.com") || host.eq_ignore_ascii_case("docs.google.com")
    {
        Some(url.as_str().to_owned())
    } else {
        None
    }
}

fn to_drive_item(raw: RawDriveFile) -> DriveFileItem {
    let mime_type = raw
        .mime_type
        .unwrap_or_else(|| "application/octet-stream".to_owned());
    let is_folder = mime_type == FOLDER_MIME;
    let size = raw
        .size
        .as_deref()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    let safe_id = sanitize_drive_id(&raw.id).ok();
    let web_view_link = raw
        .web_view_link
        .as_deref()
        .and_then(validate_drive_web_view_link)
        .or_else(|| {
            safe_id.as_ref().map(|sid| {
                if is_folder {
                    format!("https://drive.google.com/drive/folders/{sid}")
                } else {
                    format!("https://drive.google.com/file/d/{sid}/view")
                }
            })
        });
    DriveFileItem {
        id: raw.id,
        name: raw.name,
        mime_type,
        is_folder,
        size,
        modified_time: raw.modified_time,
        parents: raw.parents.unwrap_or_default(),
        web_view_link,
    }
}

fn validate_files_folder_access(
    target_id: &str,
    ws: &CloudWorkspaceFolders,
    allowed: &HashSet<String>,
) -> Result<String, String> {
    let safe_id = sanitize_drive_id(target_id)?;
    if safe_id.eq_ignore_ascii_case("root")
        || safe_id == ws.root_id
        || safe_id == ws.notes_id
        || safe_id == ws.vault_id
    {
        return Err("不允许访问云端文件目录以外的云盘位置".into());
    }
    if safe_id == ws.files_id || allowed.contains(&safe_id) {
        Ok(safe_id)
    } else {
        Err("目标目录不在云端文件工作区边界内，请先从根目录刷新".into())
    }
}

fn list_children_raw(
    access_token: &str,
    parent_id: &str,
    search: Option<&str>,
) -> Result<Vec<DriveFileItem>, String> {
    let safe_parent = sanitize_drive_id(parent_id)?;
    let escaped_parent = escape_drive_query_literal(&safe_parent);
    let mut query = format!("'{escaped_parent}' in parents and trashed = false");
    if let Some(q) = search.map(str::trim).filter(|s| !s.is_empty()) {
        let escaped_q = escape_drive_query_literal(q);
        query.push_str(&format!(" and name contains '{escaped_q}'"));
    }
    let encoded_query = percent_encode_query_component(&query);
    let mut items = Vec::new();
    let mut page_token: Option<String> = None;

    for _ in 0..MAX_DRIVE_LIST_PAGES {
        let mut url = format!(
            "https://www.googleapis.com/drive/v3/files?q={encoded_query}&fields=nextPageToken,files(id,name,mimeType,size,modifiedTime,parents,webViewLink)&pageSize=200&orderBy=folder,name_natural&spaces=drive"
        );
        if let Some(token) = page_token.as_deref() {
            url.push_str(&format!(
                "&pageToken={}",
                percent_encode_query_component(token)
            ));
        }
        let body = google_http_request("GET", &url, Some(access_token), None, None, 20_000)?;
        let parsed: RawDriveList =
            serde_json::from_slice(&body).map_err(|_| "解析 Google Drive 文件列表失败")?;
        if let Some(files) = parsed.files {
            items.extend(files.into_iter().map(to_drive_item));
        }
        page_token = parsed
            .next_page_token
            .map(|t| t.trim().to_owned())
            .filter(|t| !t.is_empty());
        if page_token.is_none() {
            break;
        }
    }
    Ok(items)
}

fn fetch_file_meta(access_token: &str, file_id: &str) -> Result<DriveFileItem, String> {
    let safe_id = sanitize_drive_id(file_id)?;
    let url = format!(
        "https://www.googleapis.com/drive/v3/files/{safe_id}?fields=id,name,mimeType,size,modifiedTime,parents,webViewLink"
    );
    let body = google_http_request("GET", &url, Some(access_token), None, None, 15_000)?;
    let raw: RawDriveFile =
        serde_json::from_slice(&body).map_err(|_| "解析 Google Drive 文件信息失败")?;
    Ok(to_drive_item(raw))
}

fn build_multipart_body(
    metadata_json: &[u8],
    content_type: &str,
    data: &[u8],
) -> Result<(String, Vec<u8>), String> {
    if content_type.contains(['\r', '\n', '\0']) {
        return Err("无效的上传内容类型".into());
    }
    let rand_bytes = random_array::<16>()?;
    let boundary = format!("trove_mp_{}", make_pad_hex(&rand_bytes));
    let mut body = Vec::with_capacity(metadata_json.len() + data.len() + 256);
    body.extend_from_slice(
        format!("--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n").as_bytes(),
    );
    body.extend_from_slice(metadata_json);
    body.extend_from_slice(
        format!("\r\n--{boundary}\r\nContent-Type: {content_type}\r\n\r\n").as_bytes(),
    );
    body.extend_from_slice(data);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    Ok((format!("multipart/related; boundary={boundary}"), body))
}

fn upload_bytes_multipart(
    access_token: &str,
    existing_file_id: Option<&str>,
    name: &str,
    parent_id: Option<&str>,
    mime_type: &str,
    data: &[u8],
) -> Result<DriveFileItem, String> {
    let metadata = if let Some(parent) = parent_id {
        if existing_file_id.is_some() {
            serde_json::json!({ "name": name })
        } else {
            let safe_parent = sanitize_drive_id(parent)?;
            serde_json::json!({ "name": name, "parents": [safe_parent] })
        }
    } else {
        serde_json::json!({ "name": name })
    };
    let meta_bytes = serde_json::to_vec(&metadata).map_err(|_| "序列化文件元数据失败")?;
    let (content_type, body) = build_multipart_body(&meta_bytes, mime_type, data)?;
    let (method, url) = if let Some(fid) = existing_file_id {
        let safe_id = sanitize_drive_id(fid)?;
        (
            "PATCH",
            format!(
                "https://www.googleapis.com/upload/drive/v3/files/{safe_id}?uploadType=multipart&fields=id,name,mimeType,size,modifiedTime,parents,webViewLink"
            ),
        )
    } else {
        (
            "POST",
            "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,size,modifiedTime,parents,webViewLink".to_owned(),
        )
    };
    let resp = google_http_request(
        method,
        &url,
        Some(access_token),
        Some(&content_type),
        Some(&body),
        60_000,
    )?;
    let raw: RawDriveFile = serde_json::from_slice(&resp).map_err(|_| "解析上传响应失败")?;
    Ok(to_drive_item(raw))
}

fn download_file_bytes_limited(
    access_token: &str,
    file_id: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    let safe_id = sanitize_drive_id(file_id)?;
    let url = format!("https://www.googleapis.com/drive/v3/files/{safe_id}?alt=media");
    google_http_request_limited(
        "GET",
        &url,
        Some(access_token),
        None,
        None,
        30_000,
        max_bytes,
    )
}

fn trash_drive_file(access_token: &str, file_id: &str) -> Result<(), String> {
    let safe_id = sanitize_drive_id(file_id)?;
    let url = format!("https://www.googleapis.com/drive/v3/files/{safe_id}?fields=id");
    let body = br#"{"trashed":true}"#;
    google_http_request(
        "PATCH",
        &url,
        Some(access_token),
        Some("application/json; charset=utf-8"),
        Some(body),
        15_000,
    )?;
    Ok(())
}

fn rename_drive_file(
    access_token: &str,
    file_id: &str,
    new_name: &str,
) -> Result<DriveFileItem, String> {
    let safe_id = sanitize_drive_id(file_id)?;
    let url = format!(
        "https://www.googleapis.com/drive/v3/files/{safe_id}?fields=id,name,mimeType,size,modifiedTime,parents,webViewLink"
    );
    let body =
        serde_json::to_vec(&serde_json::json!({ "name": new_name })).map_err(|_| "序列化失败")?;
    let resp = google_http_request(
        "PATCH",
        &url,
        Some(access_token),
        Some("application/json; charset=utf-8"),
        Some(&body),
        15_000,
    )?;
    let raw: RawDriveFile = serde_json::from_slice(&resp).map_err(|_| "解析重命名响应失败")?;
    Ok(to_drive_item(raw))
}

fn move_drive_file(
    access_token: &str,
    file_id: &str,
    old_parent_id: &str,
    new_parent_id: &str,
) -> Result<DriveFileItem, String> {
    let safe_id = sanitize_drive_id(file_id)?;
    let safe_old = sanitize_drive_id(old_parent_id)?;
    let safe_new = sanitize_drive_id(new_parent_id)?;
    let url = format!(
        "https://www.googleapis.com/drive/v3/files/{safe_id}?addParents={safe_new}&removeParents={safe_old}&fields=id,name,mimeType,size,modifiedTime,parents,webViewLink"
    );
    let resp = google_http_request(
        "PATCH",
        &url,
        Some(access_token),
        Some("application/json; charset=utf-8"),
        Some(b"{}"),
        15_000,
    )?;
    let raw: RawDriveFile = serde_json::from_slice(&resp).map_err(|_| "解析移动响应失败")?;
    Ok(to_drive_item(raw))
}

fn new_unique_id(prefix: &str) -> Result<String, String> {
    let rand = random_array::<4>()?;
    let suffix = u32::from_be_bytes(rand);
    Ok(format!("{prefix}-{}-{suffix:08x}", now_unix_millis()))
}

fn read_regular_file_bounded(
    path: &Path,
    max_bytes: u64,
    size_err: &str,
) -> Result<Vec<u8>, String> {
    let meta = fs::symlink_metadata(path).map_err(|_| "无法读取所选文件")?;
    if is_reparse_point(&meta) {
        return Err("出于安全原因，禁止导入符号链接或重定向文件".into());
    }
    if !meta.is_file() {
        return Err("所选路径不是普通文件".into());
    }
    if meta.len() > max_bytes {
        return Err(size_err.to_owned());
    }
    let file = File::open(path).map_err(|_| "无法打开所选文件")?;
    let mut buf = Vec::with_capacity((meta.len().min(max_bytes)) as usize);
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|_| "读取文件内容失败")?;
    if buf.len() as u64 > max_bytes {
        return Err(size_err.to_owned());
    }
    Ok(buf)
}

fn validate_local_parent_folder(
    cache: &NotesCache,
    parent_id: Option<&str>,
) -> Result<Option<String>, String> {
    let Some(raw_pid) = parent_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let safe_pid = sanitize_note_id(raw_pid)?;
    let nodes = cache.load_nodes()?;
    let exists_as_folder = nodes.iter().any(|n| n.id == safe_pid && n.is_folder);
    if !exists_as_folder {
        return Err("指定的目标笔记目录不存在".into());
    }
    Ok(Some(safe_pid))
}

/* =========================================================================
 * 12.2 云端文件（Files — 只读浏览 + 跳转 Google Drive 管理）
 * ========================================================================= */

#[tauri::command]
pub(crate) async fn cloud_list_files(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
    folder_id: Option<String>,
    query: Option<String>,
) -> Result<CloudFilesListing, String> {
    crate::desktop::ensure_main_window(&window)?;
    run_blocking("读取云端文件列表", move || {
        let state = app.state::<CloudState>();
        with_valid_token_and_workspace(&app, state.inner(), move |token, ws| {
            let target = match folder_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(id) => {
                    let allowed = state
                        .allowed_files_folders
                        .lock()
                        .map_err(|_| "云端文件边界锁异常")?;
                    validate_files_folder_access(id, ws, &allowed)?
                }
                None => ws.files_id.clone(),
            };
            let mut items = list_children_raw(token, &target, query.as_deref())?;
            if let Ok(mut allowed) = state.allowed_files_folders.lock() {
                allowed.insert(ws.files_id.clone());
                for item in &items {
                    if item.is_folder
                        && let Ok(safe_child) = sanitize_drive_id(&item.id)
                        && !safe_child.eq_ignore_ascii_case("root")
                        && safe_child != ws.root_id
                        && safe_child != ws.notes_id
                        && safe_child != ws.vault_id
                    {
                        allowed.insert(safe_child);
                    }
                }
            }
            for item in &mut items {
                ensure_item_parent_id(item, &target);
            }
            Ok(CloudFilesListing {
                current_folder_id: target,
                files_root_id: ws.files_id.clone(),
                items,
            })
        })
    })
    .await
}

/* =========================================================================
 * 12.3 笔记本（Notes）
 * ========================================================================= */

fn notes_cache(app: &AppHandle) -> Result<NotesCache, String> {
    Ok(NotesCache::new(
        app_data_cloud_dir(app)?.join("notes-cache"),
    ))
}

fn crawl_notes_tree_remote(
    access_token: &str,
    folder_id: &str,
    logical_parent: Option<&str>,
    out: &mut Vec<RemoteNoteMeta>,
    depth: u32,
) -> Result<(), String> {
    if depth > 6 {
        return Ok(());
    }
    let items = list_children_raw(access_token, folder_id, None)?;
    for item in items {
        let Ok(safe_id) = sanitize_drive_id(&item.id) else {
            continue;
        };
        if sanitize_note_id(&safe_id).is_err() {
            continue;
        }
        if item.is_folder {
            let Ok(safe_name) = sanitize_entry_name(&item.name, false) else {
                continue;
            };
            out.push(RemoteNoteMeta {
                remote_id: safe_id.clone(),
                name: safe_name,
                parent_id: logical_parent.map(str::to_owned),
                is_folder: true,
                modified_time: item.modified_time,
                size: 0,
            });
            crawl_notes_tree_remote(access_token, &safe_id, Some(&safe_id), out, depth + 1)?;
        } else if item.name.to_ascii_lowercase().ends_with(".md")
            || item.mime_type == "text/markdown"
            || item.mime_type == "text/plain"
        {
            let Ok(safe_name) = sanitize_entry_name(&item.name, true) else {
                continue;
            };
            out.push(RemoteNoteMeta {
                remote_id: safe_id,
                name: safe_name,
                parent_id: logical_parent.map(str::to_owned),
                is_folder: false,
                modified_time: item.modified_time,
                size: item.size,
            });
        }
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn cloud_notes_list(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
    refresh_remote: bool,
) -> Result<CloudNotesTree, String> {
    crate::desktop::ensure_main_window(&window)?;
    run_blocking("读取云端笔记列表", move || {
        let state = app.state::<CloudState>();
        let cache = notes_cache(&app)?;
        if !refresh_remote {
            let mut nodes = cache.load_nodes()?;
            sort_nodes(&mut nodes);
            return Ok(CloudNotesTree {
                nodes,
                offline: false,
                notice: None,
            });
        }

        match with_valid_token_and_workspace(&app, state.inner(), |token, ws| {
            let mut collected = Vec::new();
            crawl_notes_tree_remote(token, &ws.notes_id, None, &mut collected, 0)?;
            Ok(collected)
        }) {
            Ok(remote) => {
                let nodes = cache.merge_remote_list(&remote, now_unix_secs())?;
                Ok(CloudNotesTree {
                    nodes,
                    offline: false,
                    notice: None,
                })
            }
            Err(err) => {
                let mut nodes = cache.load_nodes()?;
                sort_nodes(&mut nodes);
                Ok(CloudNotesTree {
                    nodes,
                    offline: true,
                    notice: Some(format!("当前离线展示本地缓存（{err}）")),
                })
            }
        }
    })
    .await
}

fn ensure_note_file_node(node: &CloudNoteNode) -> Result<(), String> {
    if node.is_folder {
        return Err("不能对目录节点执行笔记正文读取或同步".into());
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn cloud_notes_read(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
    note_id: String,
) -> Result<CloudNoteDocument, String> {
    crate::desktop::ensure_main_window(&window)?;
    let safe_id = sanitize_note_id(&note_id)?;
    run_blocking("读取云端笔记内容", move || {
        let state = app.state::<CloudState>();
        let cache = notes_cache(&app)?;
        let nodes = cache.load_nodes()?;
        let node = nodes
            .into_iter()
            .find(|n| n.id == safe_id)
            .ok_or("找不到指定的笔记")?;
        ensure_note_file_node(&node)?;

        let cached_content = cache.read_content(&safe_id)?;
        if let Some(local) = cached_content {
            if node.sync_state == NoteSyncState::Conflict
                && let Some(rid) = node.remote_id.clone()
            {
                let remote_bytes =
                    with_valid_token_and_workspace(&app, state.inner(), move |token, _ws| {
                        download_file_bytes_limited(token, &rid, MAX_MARKDOWN_FILE_BYTES as usize)
                    })
                    .ok();
                let remote_text = remote_bytes.map(|b| String::from_utf8_lossy(&b).to_string());
                return Ok(CloudNoteDocument {
                    node,
                    content: local,
                    remote_conflict_content: remote_text,
                });
            }
            return Ok(CloudNoteDocument {
                node,
                content: local,
                remote_conflict_content: None,
            });
        }

        let Some(rid) = node.remote_id.clone() else {
            return Ok(CloudNoteDocument {
                node,
                content: String::new(),
                remote_conflict_content: None,
            });
        };
        let bytes = with_valid_token_and_workspace(&app, state.inner(), move |token, _ws| {
            download_file_bytes_limited(token, &rid, MAX_MARKDOWN_FILE_BYTES as usize)
        })?;
        let content = String::from_utf8_lossy(&bytes).to_string();
        cache.write_content(&safe_id, &content)?;
        Ok(CloudNoteDocument {
            node,
            content,
            remote_conflict_content: None,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn cloud_notes_save_local(
    window: WebviewWindow,
    app: AppHandle,
    note_id: Option<String>,
    name: String,
    parent_id: Option<String>,
    content: String,
) -> Result<CloudNoteNode, String> {
    crate::desktop::ensure_main_window(&window)?;
    if content.len() as u64 > MAX_MARKDOWN_FILE_BYTES {
        return Err("单篇 Markdown 笔记上限为 2 MB".into());
    }
    let id = match note_id.filter(|s| !s.trim().is_empty()) {
        Some(existing) => sanitize_note_id(&existing)?,
        None => new_unique_id("draft")?,
    };
    run_blocking("保存本地笔记草稿", move || {
        let cache = notes_cache(&app)?;
        let safe_parent = validate_local_parent_folder(&cache, parent_id.as_deref())?;
        cache.upsert_local_draft(&id, &name, safe_parent, &content, now_unix_secs())
    })
    .await
}

fn ensure_remote_folder_chain_inner(
    token: &str,
    ws: &CloudWorkspaceFolders,
    cache: &NotesCache,
    folder_id: Option<&str>,
    visited: &mut HashSet<String>,
) -> Result<String, String> {
    let Some(raw_fid) = folder_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(ws.notes_id.clone());
    };
    let fid = sanitize_note_id(raw_fid)?;
    if !visited.insert(fid.clone()) || visited.len() > 16 {
        return Err("笔记目录层级存在循环或过深".into());
    }
    let nodes = cache.load_nodes()?;
    let Some(node) = nodes.into_iter().find(|n| n.id == fid && n.is_folder) else {
        return Err("目标目录不在笔记工作区边界内".into());
    };
    if let Some(rid) = node.remote_id {
        let safe_rid = sanitize_drive_id(&rid)?;
        if safe_rid.eq_ignore_ascii_case("root")
            || safe_rid == ws.root_id
            || safe_rid == ws.vault_id
            || safe_rid == ws.files_id
        {
            return Err("目标目录越出笔记工作区边界".into());
        }
        return Ok(safe_rid);
    }
    let remote_parent =
        ensure_remote_folder_chain_inner(token, ws, cache, node.parent_id.as_deref(), visited)?;
    let new_remote_id = create_drive_folder_raw(token, &node.name, Some(&remote_parent))?;
    let meta = fetch_file_meta(token, &new_remote_id)?;
    let meta_id = sanitize_drive_id(&meta.id)?;
    let meta_mod = meta.modified_time;
    cache.mutate_nodes(|latest| {
        if let Some(item) = latest.iter_mut().find(|n| n.id == fid) {
            item.remote_id = Some(meta_id.clone());
            item.sync_state = NoteSyncState::Synced;
            item.remote_modified_time = meta_mod;
            item.local_updated_at = now_unix_secs();
        }
        Ok(())
    })?;
    Ok(meta_id)
}

fn ensure_remote_folder_chain(
    token: &str,
    ws: &CloudWorkspaceFolders,
    cache: &NotesCache,
    folder_id: Option<&str>,
) -> Result<String, String> {
    let mut visited = HashSet::new();
    ensure_remote_folder_chain_inner(token, ws, cache, folder_id, &mut visited)
}

#[tauri::command]
pub(crate) async fn cloud_notes_sync(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
    note_id: String,
    strategy: Option<String>,
) -> Result<CloudNoteDocument, String> {
    crate::desktop::ensure_main_window(&window)?;
    let safe_id = sanitize_note_id(&note_id)?;
    run_blocking("同步云端笔记", move || {
        let state = app.state::<CloudState>();
        let cache = notes_cache(&app)?;
        let nodes = cache.load_nodes()?;
        let node = nodes
            .into_iter()
            .find(|n| n.id == safe_id)
            .ok_or("找不到要同步的笔记")?;
        ensure_note_file_node(&node)?;
        let local_content = cache.read_content(&safe_id)?.unwrap_or_default();
        if local_content.len() as u64 > MAX_MARKDOWN_FILE_BYTES {
            return Err("单篇 Markdown 笔记上限为 2 MB".into());
        }
        let mode = strategy.unwrap_or_default();

        if mode == "use_remote" {
            let rid = node.remote_id.clone().ok_or("此笔记尚未关联云端文件")?;
            let (meta, remote_bytes) =
                with_valid_token_and_workspace(&app, state.inner(), move |token, _ws| {
                    let meta = fetch_file_meta(token, &rid)?;
                    let data =
                        download_file_bytes_limited(token, &rid, MAX_MARKDOWN_FILE_BYTES as usize)?;
                    Ok((meta, data))
                })?;
            let text = String::from_utf8_lossy(&remote_bytes).to_string();
            cache.write_content(&safe_id, &text)?;
            let updated = cache.mark_synced(
                &safe_id,
                &meta.id,
                &meta.name,
                node.parent_id,
                meta.modified_time,
                text.len() as u64,
                now_unix_secs(),
            )?;
            return Ok(CloudNoteDocument {
                node: updated,
                content: text,
                remote_conflict_content: None,
            });
        }

        if mode == "save_copy" {
            let copy_name = build_conflict_copy_name(&node.name, now_unix_secs() % 10000)?;
            let parent_for_copy = node.parent_id.clone();
            let copy_bytes = local_content.as_bytes().to_vec();
            let cache_root = cache.root().to_path_buf();
            let uploaded =
                with_valid_token_and_workspace(&app, state.inner(), move |token, ws| {
                    let parent = ensure_remote_folder_chain(
                        token,
                        ws,
                        &NotesCache::new(cache_root),
                        parent_for_copy.as_deref(),
                    )?;
                    upload_bytes_multipart(
                        token,
                        None,
                        &copy_name,
                        Some(&parent),
                        "text/markdown; charset=utf-8",
                        &copy_bytes,
                    )
                })?;
            let new_id = sanitize_note_id(&uploaded.id)?;
            cache.write_content(&new_id, &local_content)?;
            let created = cache.mark_synced(
                &new_id,
                &uploaded.id,
                &uploaded.name,
                node.parent_id,
                uploaded.modified_time,
                local_content.len() as u64,
                now_unix_secs(),
            )?;
            return Ok(CloudNoteDocument {
                node: created,
                content: local_content,
                remote_conflict_content: None,
            });
        }

        let existing_rid = node.remote_id.clone();
        let expected_mod = node.remote_modified_time.clone();
        let file_name = node.name.clone();
        let parent_opt = node.parent_id.clone();
        let body_bytes = local_content.as_bytes().to_vec();
        let force_overwrite = mode == "overwrite_remote";
        let cache_root = cache.root().to_path_buf();

        let outcome = with_valid_token_and_workspace(&app, state.inner(), move |token, ws| {
            if let Some(ref rid) = existing_rid
                && !force_overwrite
            {
                let remote_meta = fetch_file_meta(token, rid)?;
                if let (Some(local_m), Some(remote_m)) = (&expected_mod, &remote_meta.modified_time)
                    && local_m != remote_m
                {
                    let remote_bytes =
                        download_file_bytes_limited(token, rid, MAX_MARKDOWN_FILE_BYTES as usize)?;
                    let remote_text = String::from_utf8_lossy(&remote_bytes).to_string();
                    return Ok((None, Some(remote_text)));
                }
            }
            let target_parent = ensure_remote_folder_chain(
                token,
                ws,
                &NotesCache::new(cache_root),
                parent_opt.as_deref(),
            )?;
            let item = upload_bytes_multipart(
                token,
                existing_rid.as_deref(),
                &file_name,
                Some(&target_parent),
                "text/markdown; charset=utf-8",
                &body_bytes,
            )?;
            Ok((Some(item), None))
        })?;

        if let Some(remote_text) = outcome.1 {
            let conflict_node = cache.mutate_nodes(|all| {
                if let Some(item) = all.iter_mut().find(|n| n.id == safe_id) {
                    item.sync_state = NoteSyncState::Conflict;
                    return Ok(item.clone());
                }
                let mut fallback = node.clone();
                fallback.sync_state = NoteSyncState::Conflict;
                Ok(fallback)
            })?;
            return Ok(CloudNoteDocument {
                node: conflict_node,
                content: local_content,
                remote_conflict_content: Some(remote_text),
            });
        }

        let uploaded = outcome.0.ok_or("同步笔记失败")?;
        let synced = cache.mark_synced(
            &safe_id,
            &uploaded.id,
            &uploaded.name,
            node.parent_id,
            uploaded.modified_time,
            local_content.len() as u64,
            now_unix_secs(),
        )?;
        Ok(CloudNoteDocument {
            node: synced,
            content: local_content,
            remote_conflict_content: None,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn cloud_notes_create_folder(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
    parent_id: Option<String>,
    name: String,
) -> Result<CloudNoteNode, String> {
    crate::desktop::ensure_main_window(&window)?;
    let safe_name = sanitize_entry_name(&name, false)?;
    run_blocking("创建云端笔记目录", move || {
        let state = app.state::<CloudState>();
        let cache = notes_cache(&app)?;
        let logical_parent = validate_local_parent_folder(&cache, parent_id.as_deref())?;
        let cache_root = cache.root().to_path_buf();
        let safe_name_remote = safe_name.clone();
        let logical_parent_remote = logical_parent.clone();

        match with_valid_token_and_workspace(&app, state.inner(), move |token, ws| {
            let parent = ensure_remote_folder_chain(
                token,
                ws,
                &NotesCache::new(cache_root),
                logical_parent_remote.as_deref(),
            )?;
            let id = create_drive_folder_raw(token, &safe_name_remote, Some(&parent))?;
            fetch_file_meta(token, &id)
        }) {
            Ok(created) => {
                let node = CloudNoteNode {
                    id: created.id.clone(),
                    remote_id: Some(created.id),
                    name: created.name,
                    parent_id: logical_parent,
                    is_folder: true,
                    sync_state: NoteSyncState::Synced,
                    remote_modified_time: created.modified_time,
                    local_updated_at: now_unix_secs(),
                    size: 0,
                };
                cache.mutate_nodes(|nodes| {
                    if let Some(existing) = nodes.iter_mut().find(|n| n.id == node.id) {
                        *existing = node.clone();
                    } else {
                        nodes.push(node.clone());
                    }
                    sort_nodes(nodes);
                    Ok(())
                })?;
                Ok(node)
            }
            Err(_) => {
                let draft_id = new_unique_id("dir-draft")?;
                cache.upsert_local_folder(&draft_id, &safe_name, logical_parent, now_unix_secs())
            }
        }
    })
    .await
}

#[tauri::command]
pub(crate) async fn cloud_notes_move(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
    item_id: String,
    target_parent_id: Option<String>,
) -> Result<CloudNoteNode, String> {
    crate::desktop::ensure_main_window(&window)?;
    let safe_id = sanitize_note_id(&item_id)?;
    run_blocking("移动云端笔记节点", move || {
        let state = app.state::<CloudState>();
        let cache = notes_cache(&app)?;
        let before = cache.load_nodes()?;
        let existing = before
            .iter()
            .find(|n| n.id == safe_id)
            .ok_or("找不到指定笔记或目录")?
            .clone();
        let old_parent_local = existing.parent_id.clone();
        let mut updated = cache.move_node(&safe_id, target_parent_id, now_unix_secs())?;
        if let Some(rid) = existing.remote_id.clone() {
            let cache_root = cache.root().to_path_buf();
            let target_opt = updated.parent_id.clone();
            let old_opt = old_parent_local;
            if let Ok(meta) =
                with_valid_token_and_workspace(&app, state.inner(), move |token, ws| {
                    let local_cache = NotesCache::new(cache_root);
                    let old_remote = match old_opt.as_deref() {
                        Some(pid) => ensure_remote_folder_chain(token, ws, &local_cache, Some(pid))
                            .unwrap_or_else(|_| ws.notes_id.clone()),
                        None => ws.notes_id.clone(),
                    };
                    let new_remote =
                        ensure_remote_folder_chain(token, ws, &local_cache, target_opt.as_deref())?;
                    if old_remote == new_remote {
                        return fetch_file_meta(token, &rid);
                    }
                    move_drive_file(token, &rid, &old_remote, &new_remote)
                })
            {
                updated = cache.mutate_nodes(|nodes| {
                    if let Some(item) = nodes.iter_mut().find(|n| n.id == safe_id) {
                        item.remote_modified_time = meta.modified_time;
                        item.sync_state = NoteSyncState::Synced;
                        return Ok(item.clone());
                    }
                    Ok(updated.clone())
                })?;
            }
        }
        Ok(updated)
    })
    .await
}

#[tauri::command]
pub(crate) async fn cloud_notes_rename(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
    item_id: String,
    new_name: String,
) -> Result<CloudNoteNode, String> {
    crate::desktop::ensure_main_window(&window)?;
    let safe_id = sanitize_note_id(&item_id)?;
    run_blocking("重命名云端笔记节点", move || {
        let state = app.state::<CloudState>();
        let cache = notes_cache(&app)?;
        let existing = cache
            .load_nodes()?
            .into_iter()
            .find(|n| n.id == safe_id)
            .ok_or("找不到指定笔记或目录")?;
        let safe_name = sanitize_entry_name(&new_name, !existing.is_folder)?;

        // Perform network I/O outside `INDEX_IO_LOCK`, then patch only this node atomically.
        let remote_result = existing.remote_id.clone().map(|rid| {
            let rename_name = safe_name.clone();
            with_valid_token_and_workspace(&app, state.inner(), move |token, _ws| {
                rename_drive_file(token, &rid, &rename_name)
            })
        });

        cache.mutate_nodes(|nodes| {
            let idx = nodes
                .iter()
                .position(|n| n.id == safe_id)
                .ok_or("找不到指定笔记或目录")?;
            match remote_result {
                Some(Ok(meta)) => {
                    nodes[idx].name = meta.name;
                    nodes[idx].remote_modified_time = meta.modified_time;
                }
                Some(Err(_)) => {
                    nodes[idx].name = safe_name;
                    if nodes[idx].sync_state == NoteSyncState::Synced {
                        nodes[idx].sync_state = NoteSyncState::Dirty;
                    }
                }
                None => {
                    nodes[idx].name = safe_name;
                }
            }
            nodes[idx].local_updated_at = now_unix_secs();
            let updated = nodes[idx].clone();
            sort_nodes(nodes);
            Ok(updated)
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn cloud_notes_upload_md_files(
    app: AppHandle,
    window: WebviewWindow,
    _state: State<'_, CloudState>,
    parent_id: Option<String>,
) -> Result<Vec<CloudNoteNode>, String> {
    crate::desktop::ensure_main_window(&window)?;
    let owner = window.hwnd().map_err(|e| e.to_string())?.0 as usize;
    let paths = tauri::async_runtime::spawn_blocking(move || {
        pick_local_files(HWND(owner as _), true, FilePickerFilter::Markdown)
    })
    .await
    .map_err(|_| "打开文件选择器失败".to_owned())??;

    if paths.is_empty() {
        return Ok(Vec::new());
    }
    if paths.len() > MAX_MD_UPLOAD_FILES {
        return Err(format!(
            "单次最多选择上传 {MAX_MD_UPLOAD_FILES} 篇 Markdown 笔记"
        ));
    }

    run_blocking("上传 Markdown 笔记", move || {
        let state = app.state::<CloudState>();
        let cache = notes_cache(&app)?;
        let logical_parent = validate_local_parent_folder(&cache, parent_id.as_deref())?;
        let cache_root = cache.root().to_path_buf();
        let mut created = Vec::with_capacity(paths.len());
        let mut total_bytes: u64 = 0;

        for path in paths {
            let raw_name = path
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or("文件名包含无效编码")?;
            let safe_name = normalize_markdown_filename(raw_name)?;
            let raw_bytes = read_regular_file_bounded(
                &path,
                MAX_MARKDOWN_FILE_BYTES,
                "单篇 Markdown 笔记上限为 2 MB",
            )?;
            total_bytes = total_bytes.saturating_add(raw_bytes.len() as u64);
            if total_bytes > MAX_BATCH_UPLOAD_BYTES {
                return Err("单次批量上传总大小超过 32 MB 上限".into());
            }
            let content = String::from_utf8(raw_bytes)
                .map_err(|_| format!("读取「{safe_name}」失败，请确认文件为 UTF-8 编码"))?;

            let draft_id = new_unique_id("draft")?;
            let mut node = cache.upsert_local_draft(
                &draft_id,
                &safe_name,
                logical_parent.clone(),
                &content,
                now_unix_secs(),
            )?;

            let upload_name = safe_name.clone();
            let upload_parent = logical_parent.clone();
            let upload_bytes = content.as_bytes().to_vec();
            let cache_root_clone = cache_root.clone();
            if let Ok(uploaded) =
                with_valid_token_and_workspace(&app, state.inner(), move |token, ws| {
                    let target_parent = ensure_remote_folder_chain(
                        token,
                        ws,
                        &NotesCache::new(cache_root_clone),
                        upload_parent.as_deref(),
                    )?;
                    upload_bytes_multipart(
                        token,
                        None,
                        &upload_name,
                        Some(&target_parent),
                        "text/markdown; charset=utf-8",
                        &upload_bytes,
                    )
                })
            {
                node = cache.mark_synced(
                    &draft_id,
                    &uploaded.id,
                    &uploaded.name,
                    logical_parent.clone(),
                    uploaded.modified_time,
                    content.len() as u64,
                    now_unix_secs(),
                )?;
            }
            created.push(node);
        }

        Ok(created)
    })
    .await
}

#[tauri::command]
pub(crate) async fn cloud_notes_upload_folder(
    app: AppHandle,
    window: WebviewWindow,
    _state: State<'_, CloudState>,
    parent_id: Option<String>,
) -> Result<Vec<CloudNoteNode>, String> {
    crate::desktop::ensure_main_window(&window)?;
    let owner = window.hwnd().map_err(|e| e.to_string())?.0 as usize;
    let Some(root_path) = tauri::async_runtime::spawn_blocking(move || {
        pick_local_folder(HWND(owner as _), "选择要上传的笔记文件夹")
    })
    .await
    .map_err(|_| "打开文件夹选择器失败".to_owned())??
    else {
        return Ok(Vec::new());
    };

    run_blocking("上传笔记文件夹", move || {
        let state = app.state::<CloudState>();
        let scanned = collect_markdown_folder_tree(&root_path)?;
        let cache = notes_cache(&app)?;
        let cache_root = cache.root().to_path_buf();
        let base_parent = validate_local_parent_folder(&cache, parent_id.as_deref())?;
        let mut total_bytes: u64 = 0;

        let mut key_to_id: std::collections::HashMap<String, String> =
            std::collections::HashMap::new();
        let mut created = Vec::with_capacity(scanned.len());

        for entry in scanned {
            let logical_parent = match entry.parent_key {
                Some(ref pkey) => key_to_id.get(pkey).cloned(),
                None => base_parent.clone(),
            };

            if entry.is_folder {
                let folder_name = entry.name.clone();
                let parent_for_remote = logical_parent.clone();
                let cache_root_clone = cache_root.clone();
                let node =
                    match with_valid_token_and_workspace(&app, state.inner(), move |token, ws| {
                        let target_parent = ensure_remote_folder_chain(
                            token,
                            ws,
                            &NotesCache::new(cache_root_clone),
                            parent_for_remote.as_deref(),
                        )?;
                        let id =
                            create_drive_folder_raw(token, &folder_name, Some(&target_parent))?;
                        fetch_file_meta(token, &id)
                    }) {
                        Ok(remote_meta) => {
                            let folder_node = CloudNoteNode {
                                id: remote_meta.id.clone(),
                                remote_id: Some(remote_meta.id),
                                name: remote_meta.name,
                                parent_id: logical_parent,
                                is_folder: true,
                                sync_state: NoteSyncState::Synced,
                                remote_modified_time: remote_meta.modified_time,
                                local_updated_at: now_unix_secs(),
                                size: 0,
                            };
                            cache.mutate_nodes(|nodes| {
                                if let Some(existing) =
                                    nodes.iter_mut().find(|n| n.id == folder_node.id)
                                {
                                    *existing = folder_node.clone();
                                } else {
                                    nodes.push(folder_node.clone());
                                }
                                sort_nodes(nodes);
                                Ok(())
                            })?;
                            folder_node
                        }
                        Err(_) => {
                            let draft_id = new_unique_id("dir-draft")?;
                            cache.upsert_local_folder(
                                &draft_id,
                                &entry.name,
                                logical_parent,
                                now_unix_secs(),
                            )?
                        }
                    };
                key_to_id.insert(entry.local_key, node.id.clone());
                created.push(node);
            } else {
                let raw_bytes = read_regular_file_bounded(
                    &entry.path,
                    MAX_MARKDOWN_FILE_BYTES,
                    "单篇 Markdown 笔记上限为 2 MB",
                )?;
                total_bytes = total_bytes.saturating_add(raw_bytes.len() as u64);
                if total_bytes > MAX_BATCH_UPLOAD_BYTES {
                    return Err("单次批量上传总大小超过 32 MB 上限".into());
                }
                let content = String::from_utf8(raw_bytes)
                    .map_err(|_| format!("读取「{}」失败，请确认文件为 UTF-8 编码", entry.name))?;
                let draft_id = new_unique_id("draft")?;
                let mut node = cache.upsert_local_draft(
                    &draft_id,
                    &entry.name,
                    logical_parent.clone(),
                    &content,
                    now_unix_secs(),
                )?;

                let upload_name = entry.name.clone();
                let upload_parent = logical_parent.clone();
                let upload_bytes = content.as_bytes().to_vec();
                let cache_root_clone = cache_root.clone();
                if let Ok(uploaded) =
                    with_valid_token_and_workspace(&app, state.inner(), move |token, ws| {
                        let target_parent = ensure_remote_folder_chain(
                            token,
                            ws,
                            &NotesCache::new(cache_root_clone),
                            upload_parent.as_deref(),
                        )?;
                        upload_bytes_multipart(
                            token,
                            None,
                            &upload_name,
                            Some(&target_parent),
                            "text/markdown; charset=utf-8",
                            &upload_bytes,
                        )
                    })
                {
                    node = cache.mark_synced(
                        &draft_id,
                        &uploaded.id,
                        &uploaded.name,
                        logical_parent,
                        uploaded.modified_time,
                        content.len() as u64,
                        now_unix_secs(),
                    )?;
                }
                created.push(node);
            }
        }

        Ok(created)
    })
    .await
}

#[tauri::command]
pub(crate) async fn cloud_notes_trash(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
    item_id: String,
) -> Result<(), String> {
    crate::desktop::ensure_main_window(&window)?;
    let safe_id = sanitize_note_id(&item_id)?;
    run_blocking("删除云端笔记节点", move || {
        let state = app.state::<CloudState>();
        let cache = notes_cache(&app)?;
        let nodes = cache.load_nodes()?;
        if let Some(node) = nodes.into_iter().find(|n| n.id == safe_id) {
            if let Some(rid) = node.remote_id {
                with_valid_token_and_workspace(&app, state.inner(), move |token, _ws| {
                    trash_drive_file(token, &rid)
                })?;
            }
            let _ = cache.remove_subtree(&safe_id)?;
        }
        Ok(())
    })
    .await
}

/* =========================================================================
 * 12.4 密码本（Cipher Vault — 单文件端到端加密库 + 全生命周期安全锁）
 * ========================================================================= */

pub(crate) fn lock_vault_internal(app: &AppHandle, reason: &str) -> bool {
    let state = app.state::<CloudState>();
    let was_unlocked = if let Ok(mut guard) = state.vault_session.lock() {
        if let Some(mut session) = guard.take() {
            session.lock();
            true
        } else {
            false
        }
    } else {
        false
    };
    state.idle_watch.disarm();
    let _ = state.clipboard.clear_if_owned(Some(app));
    if was_unlocked || reason == "manual" {
        let _ = app.emit(
            "trove:vault-locked",
            serde_json::json!({ "reason": reason }),
        );
    }
    was_unlocked
}

pub(crate) fn on_main_window_hidden(app: &AppHandle) {
    let state = app.state::<CloudState>();
    if state.vault_lock_on_hide.load(Ordering::Relaxed) {
        lock_vault_internal(app, "window_hidden");
    }
}

pub(crate) fn start_vault_idle_watcher(app: AppHandle) -> std::io::Result<VaultIdleWatcher> {
    let control = app.state::<CloudState>().idle_watch.clone();
    VaultIdleWatcher::start(control, move || {
        let should_lock = {
            let state = app.state::<CloudState>();
            state
                .vault_session
                .lock()
                .ok()
                .and_then(|guard| guard.as_ref().map(VaultSession::is_idle_expired))
                .unwrap_or(false)
        };
        if should_lock {
            lock_vault_internal(&app, "idle");
        }
    })
}

fn check_and_touch_session(app: &AppHandle, state: &CloudState) -> Result<(), String> {
    let expired = {
        let mut guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
        let Some(session) = guard.as_mut() else {
            return Err("密码本已锁定，请先解锁".into());
        };
        if session.is_idle_expired() {
            true
        } else {
            session.touch();
            let mins = normalize_idle_timeout(state.vault_idle_minutes.load(Ordering::Relaxed));
            session.idle_lock_minutes = mins;
            state.idle_watch.arm_minutes(mins);
            false
        }
    };
    if expired {
        lock_vault_internal(app, "idle");
        return Err("密码本已因空闲自动锁定，请重新输入主密码解锁".into());
    }
    Ok(())
}

fn check_unlock_lockout(state: &CloudState) -> Result<(), String> {
    let now_ms = now_unix_millis() as u64;
    let until_ms = state.vault_lockout_until_ms.load(Ordering::Relaxed);
    if now_ms < until_ms {
        let wait_secs = until_ms.saturating_sub(now_ms).div_ceil(1_000).max(1);
        return Err(format!("主密码尝试过于频繁，请 {wait_secs} 秒后再试"));
    }
    Ok(())
}

fn record_unlock_failure(state: &CloudState) {
    let failures = state
        .vault_failed_attempts
        .fetch_add(1, Ordering::Relaxed)
        .saturating_add(1);
    let backoff_ms = compute_lockout_ms(failures);
    if backoff_ms > 0 {
        let until = (now_unix_millis() as u64).saturating_add(backoff_ms);
        state.vault_lockout_until_ms.store(until, Ordering::Relaxed);
    }
}

fn reset_unlock_failures(state: &CloudState) {
    state.vault_failed_attempts.store(0, Ordering::Relaxed);
    state.vault_lockout_until_ms.store(0, Ordering::Relaxed);
}

fn vault_snapshot_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_cloud_dir(app)?.join("vault-snapshots"))
}

fn count_snapshots(dir: &Path) -> usize {
    fs::read_dir(dir).map_or(0, |entries| {
        entries
            .filter_map(|e| e.ok())
            .filter(|e| {
                e.file_name()
                    .to_str()
                    .is_some_and(|n| n.starts_with("vault-") && n.ends_with(".jcv.bak"))
            })
            .count()
    })
}

fn find_remote_vault(
    access_token: &str,
    ws: &CloudWorkspaceFolders,
) -> Result<Option<DriveFileItem>, String> {
    let items = list_children_raw(access_token, &ws.vault_id, Some(VAULT_FILE_NAME))?;
    Ok(items
        .into_iter()
        .find(|f| !f.is_folder && f.name == VAULT_FILE_NAME))
}

fn remote_vault_exists(app: &AppHandle, state: &CloudState) -> Result<bool, String> {
    with_valid_token_and_workspace(app, state, |token, ws| {
        Ok(find_remote_vault(token, ws)?.is_some())
    })
}

fn fetch_remote_vault_envelope(
    app: &AppHandle,
    state: &CloudState,
) -> Result<Option<(DriveFileItem, VaultEnvelope)>, String> {
    with_valid_token_and_workspace(app, state, |token, ws| {
        let Some(meta) = find_remote_vault(token, ws)? else {
            return Ok(None);
        };
        let bytes = download_file_bytes_limited(token, &meta.id, MAX_VAULT_IMPORT_BYTES as usize)?;
        let env: VaultEnvelope =
            serde_json::from_slice(&bytes).map_err(|_| "云端密码库文件格式无效或已损坏")?;
        Ok(Some((meta, env)))
    })
}

fn build_vault_status(app: &AppHandle, state: &CloudState) -> Result<VaultPublicStatus, String> {
    // Check idle timeout before reporting status.
    let expired = state
        .vault_session
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(VaultSession::is_idle_expired))
        .unwrap_or(false);
    if expired {
        lock_vault_internal(app, "idle");
    }

    let snap_dir = vault_snapshot_dir(app)?;
    let snap_count = count_snapshots(&snap_dir);
    let idle = normalize_idle_timeout(state.vault_idle_minutes.load(Ordering::Relaxed));
    let lock_on_hide = state.vault_lock_on_hide.load(Ordering::Relaxed);
    let session_guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
    if let Some(session) = session_guard.as_ref() {
        return Ok(VaultPublicStatus {
            initialized: true,
            unlocked: true,
            entry_count: Some(session.payload.entries.len()),
            idle_lock_minutes: idle,
            lock_on_hide,
            offline_only: session.offline_only,
            has_conflict: session.conflict_remote_envelope.is_some(),
            remote_modified_time: session.remote_modified_time.clone(),
            local_snapshot_count: snap_count,
        });
    }
    drop(session_guard);

    let remote_exists = remote_vault_exists(app, state).unwrap_or(snap_count > 0);
    Ok(VaultPublicStatus {
        initialized: remote_exists || snap_count > 0,
        unlocked: false,
        entry_count: None,
        idle_lock_minutes: idle,
        lock_on_hide,
        offline_only: false,
        has_conflict: false,
        remote_modified_time: None,
        local_snapshot_count: snap_count,
    })
}

fn commit_vault_bytes_with_snapshot<F>(
    snap_dir: &Path,
    bytes: &[u8],
    timestamp_ms: u128,
    upload: F,
) -> Result<
    (
        Option<DriveFileItem>,
        Option<(DriveFileItem, VaultEnvelope)>,
    ),
    String,
>
where
    F: FnOnce(
        &[u8],
    ) -> Result<
        (
            Option<DriveFileItem>,
            Option<(DriveFileItem, VaultEnvelope)>,
        ),
        String,
    >,
{
    let outcome = upload(bytes)?;
    // Only rotate/persist the local committed snapshot after remote upload succeeds
    // (never overwrite healthy snapshots with failed or conflicted candidates).
    if outcome.0.is_some() && outcome.1.is_none() {
        save_encrypted_snapshot(snap_dir, bytes, timestamp_ms, MAX_ENCRYPTED_SNAPSHOTS)?;
    }
    Ok(outcome)
}

fn commit_vault_envelope(
    app: &AppHandle,
    state: &CloudState,
    envelope: &VaultEnvelope,
    existing_remote_id: Option<String>,
    expected_remote_mod: Option<String>,
    force_overwrite: bool,
) -> Result<
    (
        Option<DriveFileItem>,
        Option<(DriveFileItem, VaultEnvelope)>,
    ),
    String,
> {
    let bytes = serde_json::to_vec(envelope).map_err(|_| "序列化加密密码库失败")?;
    let snap_dir = vault_snapshot_dir(app)?;
    commit_vault_bytes_with_snapshot(&snap_dir, &bytes, now_unix_millis(), |payload_bytes| {
        with_valid_token_and_workspace(app, state, move |token, ws| {
            if let Some(ref rid) = existing_remote_id
                && !force_overwrite
            {
                let remote_meta = fetch_file_meta(token, rid)?;
                if let (Some(local_m), Some(remote_m)) =
                    (&expected_remote_mod, &remote_meta.modified_time)
                    && local_m != remote_m
                {
                    let remote_bytes =
                        download_file_bytes_limited(token, rid, MAX_VAULT_IMPORT_BYTES as usize)?;
                    let remote_env: VaultEnvelope = serde_json::from_slice(&remote_bytes)
                        .map_err(|_| "云端冲突版本格式损坏")?;
                    return Ok((None, Some((remote_meta, remote_env))));
                }
            }
            let uploaded = upload_bytes_multipart(
                token,
                existing_remote_id.as_deref(),
                VAULT_FILE_NAME,
                Some(&ws.vault_id),
                "application/octet-stream",
                payload_bytes,
            )?;
            Ok((Some(uploaded), None))
        })
    })
}

#[tauri::command]
pub(crate) async fn cloud_vault_status(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
) -> Result<VaultPublicStatus, String> {
    crate::desktop::ensure_main_window(&window)?;
    run_blocking("读取密码本状态", move || {
        let state = app.state::<CloudState>();
        build_vault_status(&app, state.inner())
    })
    .await
}

#[tauri::command]
pub(crate) async fn cloud_vault_init(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
    master_password: String,
) -> Result<VaultPublicStatus, String> {
    crate::desktop::ensure_main_window(&window)?;
    let master_password = Zeroizing::new(master_password);
    if master_password.chars().count() < 6 {
        return Err("主密码长度至少需要 6 个字符".into());
    }
    run_blocking("初始化加密密码库", move || {
        let state = app.state::<CloudState>();
        let _write_guard = state
            .vault_write_lock
            .lock()
            .map_err(|_| "密码本写锁异常")?;
        if matches!(remote_vault_exists(&app, state.inner()), Ok(true)) {
            return Err("云端已存在加密密码库，请直接输入主密码解锁".into());
        }
        let salt = random_array::<32>()?;
        let nonce = random_array::<12>()?;
        let pad = make_pad_hex(&random_bytes(32 + (nonce[0] as usize % 64))?);
        let kdf = VaultKdfParams::default_with_salt(&salt);
        let payload = VaultPayload::new(now_unix_secs());
        let (key, envelope) = rekey_payload(&master_password, &payload, kdf.clone(), nonce, pad)?;

        let (uploaded_opt, _) =
            commit_vault_envelope(&app, state.inner(), &envelope, None, None, true)?;
        let uploaded = uploaded_opt.ok_or("初始化云端密码库失败")?;
        let idle = normalize_idle_timeout(state.vault_idle_minutes.load(Ordering::Relaxed));
        let mut guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
        *guard = Some(VaultSession {
            key,
            kdf,
            payload,
            remote_file_id: Some(uploaded.id),
            remote_modified_time: uploaded.modified_time,
            offline_only: false,
            conflict_remote_envelope: None,
            conflict_remote_modified_time: None,
            idle_lock_minutes: idle,
            last_activity: Instant::now(),
        });
        drop(guard);
        state.idle_watch.arm_minutes(idle);
        reset_unlock_failures(state.inner());
        build_vault_status(&app, state.inner())
    })
    .await
}

#[tauri::command]
pub(crate) async fn cloud_vault_unlock(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
    master_password: String,
) -> Result<VaultPublicStatus, String> {
    crate::desktop::ensure_main_window(&window)?;
    let master_password = Zeroizing::new(master_password);
    run_blocking("解锁密码本", move || {
        let state = app.state::<CloudState>();
        check_unlock_lockout(state.inner())?;
        let snap_dir = vault_snapshot_dir(&app)?;
        let (envelope, remote_meta, offline_only) =
            match fetch_remote_vault_envelope(&app, state.inner()) {
                Ok(Some((meta, env))) => {
                    if let Ok(raw) = serde_json::to_vec(&env) {
                        let _ = save_encrypted_snapshot(
                            &snap_dir,
                            &raw,
                            now_unix_millis(),
                            MAX_ENCRYPTED_SNAPSHOTS,
                        );
                    }
                    (env, Some(meta), false)
                }
                Ok(None) => return Err("云端尚未创建密码库，请先设置主密码初始化".into()),
                Err(_) => {
                    let Some(local_bytes) = load_latest_snapshot(&snap_dir)? else {
                        return Err("当前无法连接云端，且本机没有加密快照".into());
                    };
                    let env: VaultEnvelope =
                        serde_json::from_slice(&local_bytes).map_err(|_| "本地加密快照损坏")?;
                    (env, None, true)
                }
            };
        let kdf = envelope.kdf.clone();
        let (key, payload) = match decrypt_envelope(&master_password, &envelope) {
            Ok(pair) => {
                reset_unlock_failures(state.inner());
                pair
            }
            Err(err) => {
                record_unlock_failure(state.inner());
                return Err(err);
            }
        };
        let idle = normalize_idle_timeout(state.vault_idle_minutes.load(Ordering::Relaxed));
        let mut guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
        *guard = Some(VaultSession {
            key,
            kdf,
            payload,
            remote_file_id: remote_meta.as_ref().map(|m| m.id.clone()),
            remote_modified_time: remote_meta.and_then(|m| m.modified_time),
            offline_only,
            conflict_remote_envelope: None,
            conflict_remote_modified_time: None,
            idle_lock_minutes: idle,
            last_activity: Instant::now(),
        });
        drop(guard);
        state.idle_watch.arm_minutes(idle);
        build_vault_status(&app, state.inner())
    })
    .await
}

#[tauri::command]
pub(crate) async fn cloud_vault_lock(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
) -> Result<VaultPublicStatus, String> {
    crate::desktop::ensure_main_window(&window)?;
    run_blocking("锁定密码本", move || {
        let state = app.state::<CloudState>();
        lock_vault_internal(&app, "manual");
        build_vault_status(&app, state.inner())
    })
    .await
}

#[tauri::command]
pub(crate) fn cloud_vault_list_summaries(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, CloudState>,
) -> Result<Vec<VaultEntrySummary>, String> {
    crate::desktop::ensure_main_window(&window)?;
    check_and_touch_session(&app, state.inner())?;
    let guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
    let session = guard.as_ref().ok_or("密码本已锁定，请先解锁")?;
    let mut list: Vec<VaultEntrySummary> = session
        .payload
        .entries
        .iter()
        .map(VaultEntry::to_summary)
        .collect();
    list.sort_by(|a, b| {
        b.favorite
            .cmp(&a.favorite)
            .then_with(|| b.updated_at.cmp(&a.updated_at))
            .then_with(|| a.title.cmp(&b.title))
    });
    Ok(list)
}

#[tauri::command]
pub(crate) fn cloud_vault_get_entry(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, CloudState>,
    entry_id: String,
) -> Result<VaultEntry, String> {
    crate::desktop::ensure_main_window(&window)?;
    check_and_touch_session(&app, state.inner())?;
    let guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
    let session = guard.as_ref().ok_or("密码本已锁定，请先解锁")?;
    session
        .payload
        .entries
        .iter()
        .find(|e| e.id == entry_id)
        .cloned()
        .ok_or("未找到该密钥条目".into())
}

#[tauri::command]
pub(crate) async fn cloud_vault_copy_secret(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
    entry_id: String,
    field: String,
    custom_index: Option<usize>,
) -> Result<CopySecretResult, String> {
    crate::desktop::ensure_main_window(&window)?;
    let owner_hwnd = window.hwnd().ok().map(|h| h.0 as usize);
    run_blocking("复制敏感字段", move || {
        let state = app.state::<CloudState>();
        check_and_touch_session(&app, state.inner())?;
        let secret = {
            let guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
            let session = guard.as_ref().ok_or("密码本已锁定，请先解锁")?;
            let entry = session
                .payload
                .entries
                .iter()
                .find(|e| e.id == entry_id)
                .ok_or("未找到该密钥条目")?;
            let value = match field.as_str() {
                "password" => entry.password.clone(),
                "notes" => entry.notes.clone(),
                "custom" => {
                    let idx = custom_index.ok_or("缺少自定义字段索引")?;
                    entry
                        .custom_fields
                        .get(idx)
                        .map(|cf| cf.value.clone())
                        .ok_or("未找到对应的自定义字段")?
                }
                _ => return Err("不支持复制的字段类型".into()),
            };
            Zeroizing::new(value)
        };
        if secret.is_empty() {
            return Err("该字段内容为空".into());
        }
        let clear_after_seconds = state.clipboard.copy_secret_with_privacy(
            &secret,
            owner_hwnd,
            app.clone(),
            DEFAULT_CLIPBOARD_CLEAR_SECS,
        )?;
        Ok(CopySecretResult {
            clear_after_seconds,
        })
    })
    .await
}

#[tauri::command]
pub(crate) fn cloud_vault_clear_clipboard(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, CloudState>,
) -> Result<bool, String> {
    crate::desktop::ensure_main_window(&window)?;
    Ok(state.clipboard.clear_if_owned(Some(&app)))
}

#[tauri::command]
pub(crate) fn cloud_vault_touch_activity(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, CloudState>,
) -> Result<(), String> {
    crate::desktop::ensure_main_window(&window)?;
    let expired = {
        let mut guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
        if let Some(session) = guard.as_mut() {
            if session.is_idle_expired() {
                true
            } else {
                session.touch();
                let mins = normalize_idle_timeout(state.vault_idle_minutes.load(Ordering::Relaxed));
                state.idle_watch.arm_minutes(mins);
                false
            }
        } else {
            false
        }
    };
    if expired {
        lock_vault_internal(&app, "idle");
    }
    Ok(())
}

fn commit_candidate_payload(
    app: &AppHandle,
    state: &CloudState,
    candidate_payload: VaultPayload,
    force_overwrite: bool,
) -> Result<VaultPublicStatus, String> {
    validate_payload(&candidate_payload)?;
    let nonce = random_array::<12>()?;
    let pad = make_pad_hex(&random_bytes(32 + (nonce[0] as usize % 64))?);
    let (envelope, remote_id, remote_mod) = {
        let guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
        let session = guard.as_ref().ok_or("密码本已锁定，请先解锁")?;
        let env = encrypt_payload(&session.key, &session.kdf, &candidate_payload, nonce, pad)?;
        (
            env,
            session.remote_file_id.clone(),
            session.remote_modified_time.clone(),
        )
    };
    let (uploaded_opt, conflict_opt) = commit_vault_envelope(
        app,
        state,
        &envelope,
        remote_id,
        remote_mod,
        force_overwrite,
    )?;
    let mut guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
    let session = guard.as_mut().ok_or("密码本已锁定")?;
    session.payload = candidate_payload;
    session.touch();
    if let Some((meta, remote_env)) = conflict_opt {
        session.conflict_remote_envelope = Some(remote_env);
        session.conflict_remote_modified_time = meta.modified_time;
        session.remote_file_id = Some(meta.id);
    } else if let Some(uploaded) = uploaded_opt {
        session.remote_file_id = Some(uploaded.id);
        session.remote_modified_time = uploaded.modified_time;
        session.offline_only = false;
        session.conflict_remote_envelope = None;
        session.conflict_remote_modified_time = None;
    }
    drop(guard);
    build_vault_status(app, state)
}

#[tauri::command]
pub(crate) async fn cloud_vault_upsert_entry(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
    entry: VaultEntryInput,
) -> Result<(VaultEntrySummary, VaultPublicStatus), String> {
    crate::desktop::ensure_main_window(&window)?;
    if entry.title.trim().is_empty() {
        return Err("请填写卡片名称".into());
    }
    run_blocking("保存密码本条目", move || {
        let state = app.state::<CloudState>();
        let _write_guard = state
            .vault_write_lock
            .lock()
            .map_err(|_| "密码本写锁异常")?;
        check_and_touch_session(&app, state.inner())?;
        let now = now_unix_secs();
        let id = match entry.id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(existing) => existing.to_owned(),
            None => new_unique_id("vlt")?,
        };
        let (candidate_payload, summary) = {
            let guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
            let session = guard.as_ref().ok_or("密码本已锁定，请先解锁")?;
            let mut candidate = session.payload.clone();
            let created_at = candidate
                .entries
                .iter()
                .find(|e| e.id == id)
                .map_or(now, |e| e.created_at);
            let built = VaultEntry {
                id: id.clone(),
                kind: entry.kind,
                title: entry.title.trim().to_owned(),
                url: entry.url.trim().to_owned(),
                username: entry.username.trim().to_owned(),
                password: entry.password.clone(),
                contact: entry.contact.trim().to_owned(),
                base_url: entry.base_url.trim().to_owned(),
                host: entry.host.trim().to_owned(),
                port: entry.port.trim().to_owned(),
                notes: entry.notes.clone(),
                tags: entry
                    .tags
                    .iter()
                    .map(|t| t.trim().to_owned())
                    .filter(|t| !t.is_empty())
                    .collect(),
                favorite: entry.favorite,
                custom_fields: entry
                    .custom_fields
                    .iter()
                    .filter(|f| !f.label.trim().is_empty() || !f.value.is_empty())
                    .cloned()
                    .collect(),
                created_at,
                updated_at: now,
            };
            let sum = built.to_summary();
            if let Some(pos) = candidate.entries.iter().position(|e| e.id == id) {
                candidate.entries[pos] = built;
            } else {
                candidate.entries.push(built);
            }
            candidate.updated_at = now;
            (candidate, sum)
        };
        // Transactional commit: only updates `session.payload` after remote commit succeeds.
        let status = commit_candidate_payload(&app, state.inner(), candidate_payload, false)?;
        Ok((summary, status))
    })
    .await
}

#[tauri::command]
pub(crate) async fn cloud_vault_delete_entry(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
    entry_id: String,
) -> Result<VaultPublicStatus, String> {
    crate::desktop::ensure_main_window(&window)?;
    run_blocking("删除密码本条目", move || {
        let state = app.state::<CloudState>();
        let _write_guard = state
            .vault_write_lock
            .lock()
            .map_err(|_| "密码本写锁异常")?;
        check_and_touch_session(&app, state.inner())?;
        let candidate_payload = {
            let guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
            let session = guard.as_ref().ok_or("密码本已锁定，请先解锁")?;
            let mut candidate = session.payload.clone();
            candidate.entries.retain(|e| e.id != entry_id);
            candidate.updated_at = now_unix_secs();
            candidate
        };
        commit_candidate_payload(&app, state.inner(), candidate_payload, false)
    })
    .await
}

#[tauri::command]
pub(crate) async fn cloud_vault_resolve_conflict(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
    strategy: String,
    master_password: Option<String>,
) -> Result<VaultPublicStatus, String> {
    crate::desktop::ensure_main_window(&window)?;
    let master_password = master_password.map(Zeroizing::new);
    run_blocking("处理密码本冲突", move || {
        let state = app.state::<CloudState>();
        let _write_guard = state
            .vault_write_lock
            .lock()
            .map_err(|_| "密码本写锁异常")?;
        check_and_touch_session(&app, state.inner())?;
        match strategy.as_str() {
            "overwrite_remote" => {
                let candidate = {
                    let guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
                    guard.as_ref().ok_or("密码本已锁定")?.payload.clone()
                };
                commit_candidate_payload(&app, state.inner(), candidate, true)
            }
            "reload_remote" | "merge_entries" => {
                check_unlock_lockout(state.inner())?;
                let pw = master_password.ok_or("请输入当前主密码以解密云端冲突版本")?;
                let (remote_env, remote_mod) = {
                    let guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
                    let session = guard.as_ref().ok_or("密码本已锁定")?;
                    let env = session
                        .conflict_remote_envelope
                        .clone()
                        .ok_or("当前没有待处理的同步冲突")?;
                    (env, session.conflict_remote_modified_time.clone())
                };
                let (remote_key, remote_payload) = match decrypt_envelope(&pw, &remote_env) {
                    Ok(pair) => {
                        reset_unlock_failures(state.inner());
                        pair
                    }
                    Err(err) => {
                        record_unlock_failure(state.inner());
                        return Err(err);
                    }
                };
                if strategy == "reload_remote" {
                    let mut guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
                    let session = guard.as_mut().ok_or("密码本已锁定")?;
                    session.payload = remote_payload;
                    session.key = remote_key;
                    session.kdf = remote_env.kdf;
                    session.remote_modified_time = remote_mod;
                    session.conflict_remote_envelope = None;
                    session.conflict_remote_modified_time = None;
                    session.touch();
                    drop(guard);
                    build_vault_status(&app, state.inner())
                } else {
                    let merged_payload = {
                        let guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
                        let session = guard.as_ref().ok_or("密码本已锁定")?;
                        let mut next = session.payload.clone();
                        next.entries =
                            merge_vault_entries(&session.payload.entries, &remote_payload.entries);
                        next.updated_at = now_unix_secs();
                        next
                    };
                    commit_candidate_payload(&app, state.inner(), merged_payload, true)
                }
            }
            _ => Err("未知的冲突处理策略".into()),
        }
    })
    .await
}

#[tauri::command]
pub(crate) async fn cloud_vault_change_master_password(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
    current_password: String,
    new_password: String,
) -> Result<VaultPublicStatus, String> {
    crate::desktop::ensure_main_window(&window)?;
    let current_password = Zeroizing::new(current_password);
    let new_password = Zeroizing::new(new_password);
    if new_password.chars().count() < 6 {
        return Err("新主密码至少需要 6 个字符".into());
    }
    run_blocking("修改密码本主密码", move || {
        let state = app.state::<CloudState>();
        let _write_guard = state
            .vault_write_lock
            .lock()
            .map_err(|_| "密码本写锁异常")?;
        check_unlock_lockout(state.inner())?;
        check_and_touch_session(&app, state.inner())?;

        // Verify current master password using constant-time key comparison instead of re-encrypting the vault.
        let (kdf_copy, expected_key, payload, remote_id, remote_mod) = {
            let guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
            let session = guard.as_ref().ok_or("密码本已锁定，请先解锁")?;
            (
                session.kdf.clone(),
                MasterKey(session.key.0),
                session.payload.clone(),
                session.remote_file_id.clone(),
                session.remote_modified_time.clone(),
            )
        };
        let candidate_key = derive_key(&current_password, &kdf_copy)?;
        if !ct_eq_32(&candidate_key.0, &expected_key.0) {
            record_unlock_failure(state.inner());
            return Err("当前主密码不正确".into());
        }
        reset_unlock_failures(state.inner());

        let new_salt = random_array::<32>()?;
        let new_nonce = random_array::<12>()?;
        let new_pad = make_pad_hex(&random_bytes(32 + (new_nonce[0] as usize % 64))?);
        let new_kdf = VaultKdfParams::default_with_salt(&new_salt);
        let (new_key, new_env) =
            rekey_payload(&new_password, &payload, new_kdf.clone(), new_nonce, new_pad)?;

        let (uploaded_opt, conflict_opt) =
            commit_vault_envelope(&app, state.inner(), &new_env, remote_id, remote_mod, false)?;
        if conflict_opt.is_some() {
            return Err("云端密码库刚被其他设备更新，请先刷新并处理冲突后再修改主密码".into());
        }
        let mut guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
        let session = guard.as_mut().ok_or("密码本已锁定")?;
        session.key = new_key;
        session.kdf = new_kdf;
        session.touch();
        if let Some(uploaded) = uploaded_opt {
            session.remote_file_id = Some(uploaded.id);
            session.remote_modified_time = uploaded.modified_time;
        }
        drop(guard);
        build_vault_status(&app, state.inner())
    })
    .await
}

fn apply_and_persist_vault_security_prefs(
    app: &AppHandle,
    state: &CloudState,
    idle_lock_minutes: u32,
    lock_on_hide: bool,
) -> Result<VaultSecurityPreferences, String> {
    let normalized = normalize_idle_timeout(idle_lock_minutes);
    let saved = crate::hud_config::persist_vault_preferences(
        app,
        VaultSecurityPreferences {
            idle_lock_minutes: normalized,
            lock_on_hide,
        },
    )?;
    state.apply_vault_preferences(saved);
    if let Ok(mut guard) = state.vault_session.lock()
        && let Some(session) = guard.as_mut()
    {
        session.idle_lock_minutes = saved.idle_lock_minutes;
        session.touch();
        state.idle_watch.arm_minutes(saved.idle_lock_minutes);
    }
    Ok(saved)
}

#[tauri::command]
pub(crate) async fn cloud_vault_set_idle_timeout(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
    minutes: u32,
) -> Result<u32, String> {
    crate::desktop::ensure_main_window(&window)?;
    run_blocking("保存密码本空闲锁定时间", move || {
        let state = app.state::<CloudState>();
        let lock_on_hide = state.vault_lock_on_hide.load(Ordering::Relaxed);
        let saved =
            apply_and_persist_vault_security_prefs(&app, state.inner(), minutes, lock_on_hide)?;
        Ok(saved.idle_lock_minutes)
    })
    .await
}

#[tauri::command]
pub(crate) async fn cloud_vault_set_security_prefs(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, CloudState>,
    idle_lock_minutes: u32,
    lock_on_hide: bool,
) -> Result<VaultSecurityPreferences, String> {
    crate::desktop::ensure_main_window(&window)?;
    run_blocking("保存密码本安全偏好", move || {
        let state = app.state::<CloudState>();
        apply_and_persist_vault_security_prefs(&app, state.inner(), idle_lock_minutes, lock_on_hide)
    })
    .await
}

#[tauri::command]
pub(crate) async fn cloud_vault_export_encrypted(
    app: AppHandle,
    window: WebviewWindow,
    _state: State<'_, CloudState>,
) -> Result<Option<String>, String> {
    crate::desktop::ensure_main_window(&window)?;
    let app_for_encrypt = app.clone();
    let envelope = run_blocking("加密密码本备份", move || {
        let state = app_for_encrypt.state::<CloudState>();
        check_and_touch_session(&app_for_encrypt, state.inner())?;
        let guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
        let session = guard.as_ref().ok_or("请先解锁密码本再导出加密备份")?;
        let nonce = random_array::<12>()?;
        let pad = make_pad_hex(&random_bytes(32 + (nonce[0] as usize % 64))?);
        encrypt_payload(&session.key, &session.kdf, &session.payload, nonce, pad)
    })
    .await?;

    let owner = window.hwnd().map_err(|e| e.to_string())?.0 as usize;
    let default_name = format!("jarvis-vault-backup-{}.jcv", now_unix_secs());
    let target_opt = tauri::async_runtime::spawn_blocking(move || {
        pick_save_path(HWND(owner as _), &default_name)
    })
    .await
    .map_err(|_| "打开保存对话框失败".to_owned())??;
    let Some(target) = target_opt else {
        return Ok(None);
    };
    run_blocking("写入加密备份文件", move || {
        if let Ok(meta) = fs::symlink_metadata(&target)
            && meta.file_type().is_symlink()
        {
            return Err("出于安全原因，禁止向符号链接路径导出备份".into());
        }
        let bytes = serde_json::to_vec_pretty(&envelope).map_err(|_| "序列化加密备份失败")?;
        let tmp = target.with_extension(format!("jcv.{}.tmp", std::process::id()));
        {
            let mut f = File::create(&tmp).map_err(|_| "写入加密备份临时文件失败")?;
            f.write_all(&bytes)
                .map_err(|_| "写入加密备份临时文件失败")?;
            f.sync_all().map_err(|_| "同步加密备份文件失败")?;
        }
        if crate::shell::atomic_replace_file(&tmp, &target).is_err() {
            let _ = fs::remove_file(&tmp);
            return Err("保存加密备份文件失败".into());
        }
        Ok(Some(target.to_string_lossy().to_string()))
    })
    .await
}

#[tauri::command]
pub(crate) async fn cloud_vault_import_encrypted(
    app: AppHandle,
    window: WebviewWindow,
    _state: State<'_, CloudState>,
    master_password: String,
    overwrite_remote: Option<bool>,
) -> Result<VaultPublicStatus, String> {
    crate::desktop::ensure_main_window(&window)?;
    let master_password = Zeroizing::new(master_password);
    let allow_overwrite = overwrite_remote.unwrap_or(false);
    let owner = window.hwnd().map_err(|e| e.to_string())?.0 as usize;
    let paths = tauri::async_runtime::spawn_blocking(move || {
        pick_local_files(HWND(owner as _), false, FilePickerFilter::Jcv)
    })
    .await
    .map_err(|_| "打开文件选择器失败".to_owned())??;

    run_blocking("导入加密密码库", move || {
        let state = app.state::<CloudState>();
        let Some(path) = paths.into_iter().next() else {
            return build_vault_status(&app, state.inner());
        };
        let raw = read_regular_file_bounded(
            &path,
            MAX_VAULT_IMPORT_BYTES,
            "导入的加密密码库文件超过 8 MB 安全上限",
        )?;
        let env: VaultEnvelope =
            serde_json::from_slice(&raw).map_err(|_| "所选文件不是有效的 .jcv 加密密码库")?;
        let (key, payload) = decrypt_envelope(&master_password, &env)?;
        validate_payload(&payload)?;

        let _write_guard = state
            .vault_write_lock
            .lock()
            .map_err(|_| "密码本写锁异常")?;

        // Inspect remote Drive first to prevent duplicate vault.jcv creation or unintended overwrite.
        let existing_remote = with_valid_token_and_workspace(&app, state.inner(), |token, ws| {
            let Some(meta) = find_remote_vault(token, ws)? else {
                return Ok(None);
            };
            let bytes =
                download_file_bytes_limited(token, &meta.id, MAX_VAULT_IMPORT_BYTES as usize)?;
            Ok(Some((meta, bytes)))
        })?;

        let (remote_id, remote_mod) = if let Some((meta, existing_bytes)) = existing_remote {
            // Back up current remote encrypted vault locally before any overwrite.
            let snap_dir = vault_snapshot_dir(&app)?;
            let _ = save_encrypted_snapshot(
                &snap_dir,
                &existing_bytes,
                now_unix_millis(),
                MAX_ENCRYPTED_SNAPSHOTS,
            );
            if !allow_overwrite {
                return Err(
                    "云端已存在加密密码库，已自动保存本地快照备份；若确认覆盖云端请重新确认导入"
                        .into(),
                );
            }
            (Some(meta.id), meta.modified_time)
        } else {
            (None, None)
        };

        let (uploaded_opt, _) =
            commit_vault_envelope(&app, state.inner(), &env, remote_id, remote_mod, true)?;
        let idle = normalize_idle_timeout(state.vault_idle_minutes.load(Ordering::Relaxed));
        let mut guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
        *guard = Some(VaultSession {
            key,
            kdf: env.kdf,
            payload,
            remote_file_id: uploaded_opt.as_ref().map(|m| m.id.clone()),
            remote_modified_time: uploaded_opt.and_then(|m| m.modified_time),
            offline_only: false,
            conflict_remote_envelope: None,
            conflict_remote_modified_time: None,
            idle_lock_minutes: idle,
            last_activity: Instant::now(),
        });
        drop(guard);
        state.idle_watch.arm_minutes(idle);
        reset_unlock_failures(state.inner());
        build_vault_status(&app, state.inner())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_workspace() -> CloudWorkspaceFolders {
        CloudWorkspaceFolders {
            root_name: "JARVIS_CloudVault".into(),
            root_id: "root_ws_id".into(),
            files_id: "files_ws_id".into(),
            notes_id: "notes_ws_id".into(),
            vault_id: "vault_ws_id".into(),
        }
    }

    #[test]
    fn files_workspace_boundary_blocks_root_vault_notes_and_unseen_folders() {
        let ws = test_workspace();
        let mut allowed = HashSet::new();
        allowed.insert(ws.files_id.clone());
        allowed.insert("sub_folder_1".into());

        assert_eq!(
            validate_files_folder_access(&ws.files_id, &ws, &allowed).unwrap(),
            ws.files_id
        );
        assert_eq!(
            validate_files_folder_access("sub_folder_1", &ws, &allowed).unwrap(),
            "sub_folder_1"
        );

        for forbidden in [
            "root",
            "ROOT",
            "root_ws_id",
            "notes_ws_id",
            "vault_ws_id",
            "arbitrary_external_folder_id",
        ] {
            assert!(
                validate_files_folder_access(forbidden, &ws, &allowed).is_err(),
                "must reject folder id {forbidden}"
            );
        }
    }

    #[test]
    fn drive_web_view_link_validation_allows_only_official_google_hosts() {
        assert!(
            validate_drive_web_view_link("https://drive.google.com/file/d/abc123/view").is_some()
        );
        assert!(
            validate_drive_web_view_link("https://docs.google.com/document/d/abc123/edit")
                .is_some()
        );
        for bad in [
            "http://drive.google.com/file/d/abc123/view",
            "https://evil.example/drive.google.com",
            "https://user:pass@drive.google.com/file/d/abc/view",
            "javascript:alert(1)",
        ] {
            assert!(
                validate_drive_web_view_link(bad).is_none(),
                "must reject link {bad}"
            );
        }
    }

    #[test]
    fn vault_entry_input_debug_redacts_all_secrets() {
        let input = VaultEntryInput {
            id: Some("e1".into()),
            kind: VaultEntryKind::Website,
            title: "Bank".into(),
            url: "https://bank.example/login".into(),
            username: "alice".into(),
            password: "TopSecretPassword!".into(),
            contact: "13800138000".into(),
            base_url: String::new(),
            host: String::new(),
            port: String::new(),
            notes: "recovery codes 1234".into(),
            tags: vec!["finance".into()],
            favorite: false,
            custom_fields: vec![],
        };
        let dbg = format!("{input:?}");
        assert!(!dbg.contains("TopSecretPassword!"));
        assert!(!dbg.contains("recovery codes 1234"));
        assert!(!dbg.contains("alice"));
        assert!(!dbg.contains("13800138000"));
        assert!(dbg.contains("[REDACTED]"));
    }

    #[test]
    fn ensure_remote_folder_chain_rejects_unknown_or_cross_zone_folder_ids() {
        let dir = std::env::temp_dir().join(format!(
            "jarvis-drive-ops-chain-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let cache = NotesCache::new(dir.clone());
        let ws = test_workspace();

        // Unknown folder id (e.g., attacker passes ws.vault_id directly) must be rejected.
        assert!(ensure_remote_folder_chain("tok", &ws, &cache, Some(&ws.vault_id)).is_err());
        assert!(ensure_remote_folder_chain("tok", &ws, &cache, Some("unknown_id")).is_err());
        // None resolves cleanly to ws.notes_id.
        assert_eq!(
            ensure_remote_folder_chain("tok", &ws, &cache, None).unwrap(),
            ws.notes_id
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn unique_draft_ids_do_not_collide_in_tight_loop() {
        let mut seen = HashSet::new();
        for _ in 0..200 {
            let id = new_unique_id("draft").expect("generate id");
            assert!(seen.insert(id), "collision detected in draft_id");
        }
    }

    #[test]
    fn note_file_guard_rejects_folder_nodes() {
        let folder = CloudNoteNode {
            id: "dir-1".into(),
            remote_id: Some("r-dir-1".into()),
            name: "Folder".into(),
            parent_id: None,
            is_folder: true,
            sync_state: NoteSyncState::Synced,
            remote_modified_time: None,
            local_updated_at: 1,
            size: 0,
        };
        let file = CloudNoteNode {
            id: "note-1".into(),
            remote_id: Some("r-note-1".into()),
            name: "Note.md".into(),
            parent_id: Some("dir-1".into()),
            is_folder: false,
            sync_state: NoteSyncState::Synced,
            remote_modified_time: None,
            local_updated_at: 1,
            size: 10,
        };
        assert!(ensure_note_file_node(&folder).is_err());
        assert!(ensure_note_file_node(&file).is_ok());
    }

    #[test]
    fn failed_remote_commit_does_not_overwrite_local_vault_snapshots() {
        let dir = std::env::temp_dir().join(format!(
            "jarvis-vault-commit-gate-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        save_encrypted_snapshot(&dir, b"healthy-committed", 100, MAX_ENCRYPTED_SNAPSHOTS)
            .expect("seed healthy snapshot");

        // Remote upload fails -> must not rotate or overwrite snapshots.
        let fail_res = commit_vault_bytes_with_snapshot(&dir, b"uncommitted-bad", 200, |_| {
            Err("network down".into())
        });
        assert!(fail_res.is_err());
        assert_eq!(count_snapshots(&dir), 1);
        assert_eq!(
            load_latest_snapshot(&dir).unwrap().as_deref(),
            Some(b"healthy-committed".as_slice())
        );

        // Remote upload succeeds -> persists new committed snapshot.
        let ok_res = commit_vault_bytes_with_snapshot(&dir, b"committed-v2", 300, |_| {
            Ok((
                Some(DriveFileItem {
                    id: "remote-1".into(),
                    name: VAULT_FILE_NAME.into(),
                    mime_type: "application/octet-stream".into(),
                    is_folder: false,
                    size: 12,
                    modified_time: Some("2026-12-26T00:00:00Z".into()),
                    parents: vec![],
                    web_view_link: None,
                }),
                None,
            ))
        });
        assert!(ok_res.is_ok());
        assert_eq!(count_snapshots(&dir), 2);
        assert_eq!(
            load_latest_snapshot(&dir).unwrap().as_deref(),
            Some(b"committed-v2".as_slice())
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
