use super::{
    CloudFilesListing, CloudWorkspaceFolders, DriveFileItem, ensure_item_parent_id,
    escape_drive_query_literal,
    native::{
        CloudState, FilePickerFilter, app_data_cloud_dir, create_drive_folder_raw,
        google_http_request, now_unix_millis, now_unix_secs, pick_local_files, pick_local_folder,
        pick_save_path, random_array, random_bytes, with_valid_token_and_workspace,
    },
    notes_cache::{
        CloudNoteDocument, CloudNoteNode, CloudNotesTree, NoteSyncState, NotesCache,
        RemoteNoteMeta, collect_markdown_folder_tree, sanitize_entry_name, sanitize_note_id,
        sort_nodes,
    },
    percent_encode_query_component, sanitize_drive_id,
    vault_crypto::{
        MAX_ENCRYPTED_SNAPSHOTS, VAULT_FILE_NAME, VaultCustomField, VaultEntry, VaultEntryKind,
        VaultEntrySummary, VaultEnvelope, VaultKdfParams, VaultPayload, VaultSession,
        decrypt_envelope, encrypt_payload, load_latest_snapshot, make_pad_hex, merge_vault_entries,
        normalize_idle_timeout, rekey_payload, save_encrypted_snapshot,
    },
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::Ordering,
};
use tauri::{AppHandle, Manager, State, WebviewWindow, Window};
use windows::Win32::Foundation::HWND;

const FOLDER_MIME: &str = "application/vnd.google-apps.folder";
const MAX_DRIVE_LIST_PAGES: usize = 5;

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
    pub offline_only: bool,
    pub has_conflict: bool,
    pub remote_modified_time: Option<String>,
    pub local_snapshot_count: usize,
}

#[derive(Clone, Debug, Deserialize)]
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
    let web_view_link = raw.web_view_link.or_else(|| {
        if is_folder {
            Some(format!("https://drive.google.com/drive/folders/{}", raw.id))
        } else {
            Some(format!("https://drive.google.com/file/d/{}/view", raw.id))
        }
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

fn list_children_raw(
    access_token: &str,
    parent_id: &str,
    search: Option<&str>,
) -> Result<Vec<DriveFileItem>, String> {
    let escaped_parent = escape_drive_query_literal(parent_id);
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
) -> (String, Vec<u8>) {
    let boundary = format!("jarvis_boundary_{}", now_unix_millis());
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
    (format!("multipart/related; boundary={boundary}"), body)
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
            serde_json::json!({ "name": name, "parents": [parent] })
        }
    } else {
        serde_json::json!({ "name": name })
    };
    let meta_bytes = serde_json::to_vec(&metadata).map_err(|_| "序列化文件元数据失败")?;
    let (content_type, body) = build_multipart_body(&meta_bytes, mime_type, data);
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

fn download_file_bytes(access_token: &str, file_id: &str) -> Result<Vec<u8>, String> {
    let safe_id = sanitize_drive_id(file_id)?;
    let url = format!("https://www.googleapis.com/drive/v3/files/{safe_id}?alt=media");
    google_http_request("GET", &url, Some(access_token), None, None, 30_000)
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

/* =========================================================================
 * 12.2 云端文件（Files — 只读浏览 + 跳转 Google Drive 管理）
 * ========================================================================= */

#[tauri::command]
pub(crate) async fn cloud_list_files(
    app: AppHandle,
    _state: State<'_, CloudState>,
    folder_id: Option<String>,
    query: Option<String>,
) -> Result<CloudFilesListing, String> {
    run_blocking("读取云端文件列表", move || {
        let state = app.state::<CloudState>();
        with_valid_token_and_workspace(&app, state.inner(), move |token, ws| {
            let target = match folder_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(id) => sanitize_drive_id(id)?,
                None => ws.files_id.clone(),
            };
            let mut items = list_children_raw(token, &target, query.as_deref())?;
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
        if item.is_folder {
            out.push(RemoteNoteMeta {
                remote_id: item.id.clone(),
                name: item.name,
                parent_id: logical_parent.map(str::to_owned),
                is_folder: true,
                modified_time: item.modified_time,
                size: 0,
            });
            crawl_notes_tree_remote(access_token, &item.id, Some(&item.id), out, depth + 1)?;
        } else if item.name.to_ascii_lowercase().ends_with(".md")
            || item.mime_type == "text/markdown"
            || item.mime_type == "text/plain"
        {
            out.push(RemoteNoteMeta {
                remote_id: item.id,
                name: item.name,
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
    app: AppHandle,
    _state: State<'_, CloudState>,
    refresh_remote: bool,
) -> Result<CloudNotesTree, String> {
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

#[tauri::command]
pub(crate) async fn cloud_notes_read(
    app: AppHandle,
    _state: State<'_, CloudState>,
    note_id: String,
) -> Result<CloudNoteDocument, String> {
    let safe_id = sanitize_note_id(&note_id)?;
    run_blocking("读取云端笔记内容", move || {
        let state = app.state::<CloudState>();
        let cache = notes_cache(&app)?;
        let nodes = cache.load_nodes()?;
        let node = nodes
            .into_iter()
            .find(|n| n.id == safe_id)
            .ok_or("找不到指定的笔记")?;

        let cached_content = cache.read_content(&safe_id)?;
        if let Some(local) = cached_content {
            if node.sync_state == NoteSyncState::Conflict
                && let Some(rid) = node.remote_id.clone()
            {
                let remote_bytes =
                    with_valid_token_and_workspace(&app, state.inner(), move |token, _ws| {
                        download_file_bytes(token, &rid)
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
            download_file_bytes(token, &rid)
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
    app: AppHandle,
    note_id: Option<String>,
    name: String,
    parent_id: Option<String>,
    content: String,
) -> Result<CloudNoteNode, String> {
    let id = match note_id.filter(|s| !s.trim().is_empty()) {
        Some(existing) => sanitize_note_id(&existing)?,
        None => format!("draft-{}", now_unix_millis()),
    };
    run_blocking("保存本地笔记草稿", move || {
        let cache = notes_cache(&app)?;
        cache.upsert_local_draft(&id, &name, parent_id, &content, now_unix_secs())
    })
    .await
}

fn ensure_remote_folder_chain(
    token: &str,
    ws: &CloudWorkspaceFolders,
    cache: &NotesCache,
    folder_id: Option<&str>,
) -> Result<String, String> {
    let Some(fid) = folder_id.filter(|s| !s.trim().is_empty()) else {
        return Ok(ws.notes_id.clone());
    };
    let nodes = cache.load_nodes()?;
    let Some(idx) = nodes.iter().position(|n| n.id == fid && n.is_folder) else {
        return Ok(fid.to_owned());
    };
    if let Some(rid) = nodes[idx].remote_id.clone() {
        return Ok(rid);
    }
    let parent_local = nodes[idx].parent_id.clone();
    let folder_name = nodes[idx].name.clone();
    let remote_parent = ensure_remote_folder_chain(token, ws, cache, parent_local.as_deref())?;
    let new_remote_id = create_drive_folder_raw(token, &folder_name, Some(&remote_parent))?;
    let meta = fetch_file_meta(token, &new_remote_id)?;
    let meta_id = meta.id.clone();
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
    Ok(meta.id)
}

#[tauri::command]
pub(crate) async fn cloud_notes_sync(
    app: AppHandle,
    _state: State<'_, CloudState>,
    note_id: String,
    strategy: Option<String>,
) -> Result<CloudNoteDocument, String> {
    let safe_id = sanitize_note_id(&note_id)?;
    run_blocking("同步云端笔记", move || {
        let state = app.state::<CloudState>();
        let cache = notes_cache(&app)?;
        let nodes = cache.load_nodes()?;
        let node = nodes
            .into_iter()
            .find(|n| n.id == safe_id)
            .ok_or("找不到要同步的笔记")?;
        let local_content = cache.read_content(&safe_id)?.unwrap_or_default();
        let mode = strategy.unwrap_or_default();

        if mode == "use_remote" {
            let rid = node.remote_id.clone().ok_or("此笔记尚未关联云端文件")?;
            let (meta, remote_bytes) =
                with_valid_token_and_workspace(&app, state.inner(), move |token, _ws| {
                    let meta = fetch_file_meta(token, &rid)?;
                    let data = download_file_bytes(token, &rid)?;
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
            let stem = node.name.trim_end_matches(".md");
            let copy_name = format!("{stem}-冲突副本-{}.md", now_unix_secs() % 10000);
            let parent_for_copy = node.parent_id.clone();
            let copy_bytes = local_content.as_bytes().to_vec();
            let uploaded =
                with_valid_token_and_workspace(&app, state.inner(), move |token, ws| {
                    let parent = parent_for_copy
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or(&ws.notes_id);
                    upload_bytes_multipart(
                        token,
                        None,
                        &copy_name,
                        Some(parent),
                        "text/markdown; charset=utf-8",
                        &copy_bytes,
                    )
                })?;
            let new_id = uploaded.id.clone();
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
                    let remote_bytes = download_file_bytes(token, rid)?;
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
    app: AppHandle,
    _state: State<'_, CloudState>,
    parent_id: Option<String>,
    name: String,
) -> Result<CloudNoteNode, String> {
    let safe_name = sanitize_entry_name(&name, false)?;
    let logical_parent = parent_id.filter(|s| !s.trim().is_empty());
    run_blocking("创建云端笔记目录", move || {
        let state = app.state::<CloudState>();
        let cache = notes_cache(&app)?;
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
                let draft_id = format!("dir-draft-{}", now_unix_millis());
                cache.upsert_local_folder(&draft_id, &safe_name, logical_parent, now_unix_secs())
            }
        }
    })
    .await
}

#[tauri::command]
pub(crate) async fn cloud_notes_move(
    app: AppHandle,
    _state: State<'_, CloudState>,
    item_id: String,
    target_parent_id: Option<String>,
) -> Result<CloudNoteNode, String> {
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
                        Some(pid) => local_cache
                            .load_nodes()?
                            .into_iter()
                            .find(|n| n.id == pid)
                            .and_then(|n| n.remote_id)
                            .unwrap_or_else(|| ws.notes_id.clone()),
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
    app: AppHandle,
    _state: State<'_, CloudState>,
    item_id: String,
    new_name: String,
) -> Result<CloudNoteNode, String> {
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
    let owner = window.hwnd().map_err(|e| e.to_string())?.0 as usize;
    let paths = tauri::async_runtime::spawn_blocking(move || {
        pick_local_files(HWND(owner as _), true, FilePickerFilter::Markdown)
    })
    .await
    .map_err(|_| "打开文件选择器失败".to_owned())??;

    if paths.is_empty() {
        return Ok(Vec::new());
    }

    run_blocking("上传 Markdown 笔记", move || {
        let state = app.state::<CloudState>();
        let cache = notes_cache(&app)?;
        let logical_parent = parent_id.filter(|s| !s.trim().is_empty());
        let mut created = Vec::with_capacity(paths.len());

        for path in paths {
            let meta = fs::metadata(&path).map_err(|_| "无法读取所选 Markdown 文件")?;
            if meta.len() > 2 * 1024 * 1024 {
                return Err("单篇 Markdown 笔记上限为 2 MB".into());
            }
            let raw_name = path
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or("文件名包含无效编码")?;
            let safe_name = sanitize_entry_name(raw_name, true)?;
            let content = fs::read_to_string(&path)
                .map_err(|_| format!("读取「{safe_name}」失败，请确认文件为 UTF-8 编码"))?;

            let draft_id = format!("draft-{}", now_unix_millis());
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
            if let Ok(uploaded) =
                with_valid_token_and_workspace(&app, state.inner(), move |token, ws| {
                    let target_parent = upload_parent
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or(&ws.notes_id);
                    upload_bytes_multipart(
                        token,
                        None,
                        &upload_name,
                        Some(target_parent),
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
        let base_parent = parent_id.filter(|s| !s.trim().is_empty());
        let base_ts = now_unix_millis();

        let mut key_to_id: std::collections::HashMap<String, String> =
            std::collections::HashMap::new();
        let mut created = Vec::with_capacity(scanned.len());

        for (idx, entry) in scanned.into_iter().enumerate() {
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
                            let draft_id = format!("dir-draft-{base_ts}-{idx}");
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
                let content = fs::read_to_string(&entry.path)
                    .map_err(|_| format!("读取「{}」失败，请确认文件为 UTF-8 编码", entry.name))?;
                let draft_id = format!("draft-{base_ts}-{idx}");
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
    app: AppHandle,
    _state: State<'_, CloudState>,
    item_id: String,
) -> Result<(), String> {
    let safe_id = sanitize_note_id(&item_id)?;
    run_blocking("删除云端笔记节点", move || {
        let state = app.state::<CloudState>();
        let cache = notes_cache(&app)?;
        let nodes = cache.load_nodes()?;
        if let Some(node) = nodes.into_iter().find(|n| n.id == safe_id) {
            if let Some(rid) = node.remote_id {
                let _ = with_valid_token_and_workspace(&app, state.inner(), move |token, _ws| {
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
 * 12.4 密码本（Cipher Vault — 单文件端到端加密库）
 * ========================================================================= */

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
        let bytes = download_file_bytes(token, &meta.id)?;
        let env: VaultEnvelope =
            serde_json::from_slice(&bytes).map_err(|_| "云端密码库文件格式无效或已损坏")?;
        Ok(Some((meta, env)))
    })
}

fn build_vault_status(app: &AppHandle, state: &CloudState) -> Result<VaultPublicStatus, String> {
    let snap_dir = vault_snapshot_dir(app)?;
    let snap_count = count_snapshots(&snap_dir);
    let idle = normalize_idle_timeout(state.vault_idle_minutes.load(Ordering::Relaxed));
    let session_guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
    if let Some(session) = session_guard.as_ref() {
        return Ok(VaultPublicStatus {
            initialized: true,
            unlocked: true,
            entry_count: Some(session.payload.entries.len()),
            idle_lock_minutes: idle,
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
        offline_only: false,
        has_conflict: false,
        remote_modified_time: None,
        local_snapshot_count: snap_count,
    })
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
    save_encrypted_snapshot(
        &snap_dir,
        &bytes,
        now_unix_millis(),
        MAX_ENCRYPTED_SNAPSHOTS,
    )?;

    with_valid_token_and_workspace(app, state, move |token, ws| {
        if let Some(ref rid) = existing_remote_id
            && !force_overwrite
        {
            let remote_meta = fetch_file_meta(token, rid)?;
            if let (Some(local_m), Some(remote_m)) =
                (&expected_remote_mod, &remote_meta.modified_time)
                && local_m != remote_m
            {
                let remote_bytes = download_file_bytes(token, rid)?;
                let remote_env: VaultEnvelope =
                    serde_json::from_slice(&remote_bytes).map_err(|_| "云端冲突版本格式损坏")?;
                return Ok((None, Some((remote_meta, remote_env))));
            }
        }
        let uploaded = upload_bytes_multipart(
            token,
            existing_remote_id.as_deref(),
            VAULT_FILE_NAME,
            Some(&ws.vault_id),
            "application/octet-stream",
            &bytes,
        )?;
        Ok((Some(uploaded), None))
    })
}

#[tauri::command]
pub(crate) async fn cloud_vault_status(
    app: AppHandle,
    _state: State<'_, CloudState>,
) -> Result<VaultPublicStatus, String> {
    run_blocking("读取密码本状态", move || {
        let state = app.state::<CloudState>();
        build_vault_status(&app, state.inner())
    })
    .await
}

#[tauri::command]
pub(crate) async fn cloud_vault_init(
    app: AppHandle,
    _state: State<'_, CloudState>,
    master_password: String,
) -> Result<VaultPublicStatus, String> {
    if master_password.chars().count() < 6 {
        return Err("主密码长度至少需要 6 个字符".into());
    }
    run_blocking("初始化加密密码库", move || {
        let state = app.state::<CloudState>();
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
        });
        drop(guard);
        build_vault_status(&app, state.inner())
    })
    .await
}

#[tauri::command]
pub(crate) async fn cloud_vault_unlock(
    app: AppHandle,
    _state: State<'_, CloudState>,
    master_password: String,
) -> Result<VaultPublicStatus, String> {
    run_blocking("解锁密码本", move || {
        let state = app.state::<CloudState>();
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
        let (key, payload) = decrypt_envelope(&master_password, &envelope)?;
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
        });
        drop(guard);
        build_vault_status(&app, state.inner())
    })
    .await
}

#[tauri::command]
pub(crate) fn cloud_vault_lock(state: State<'_, CloudState>) -> Result<VaultPublicStatus, String> {
    if let Ok(mut guard) = state.vault_session.lock()
        && let Some(mut session) = guard.take()
    {
        session.lock();
    }
    Ok(VaultPublicStatus {
        initialized: true,
        unlocked: false,
        entry_count: None,
        idle_lock_minutes: normalize_idle_timeout(state.vault_idle_minutes.load(Ordering::Relaxed)),
        offline_only: false,
        has_conflict: false,
        remote_modified_time: None,
        local_snapshot_count: 0,
    })
}

#[tauri::command]
pub(crate) fn cloud_vault_list_summaries(
    state: State<'_, CloudState>,
) -> Result<Vec<VaultEntrySummary>, String> {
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
    state: State<'_, CloudState>,
    entry_id: String,
) -> Result<VaultEntry, String> {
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

fn persist_current_session(
    app: &AppHandle,
    state: &CloudState,
    force_overwrite: bool,
) -> Result<VaultPublicStatus, String> {
    let nonce = random_array::<12>()?;
    let pad = make_pad_hex(&random_bytes(32 + (nonce[0] as usize % 64))?);
    let (envelope, remote_id, remote_mod) = {
        let guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
        let session = guard.as_ref().ok_or("密码本已锁定，请先解锁")?;
        let env = encrypt_payload(&session.key, &session.kdf, &session.payload, nonce, pad)?;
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
    app: AppHandle,
    _state: State<'_, CloudState>,
    entry: VaultEntryInput,
) -> Result<(VaultEntrySummary, VaultPublicStatus), String> {
    if entry.title.trim().is_empty() {
        return Err("请填写卡片名称".into());
    }
    run_blocking("保存密码本条目", move || {
        let state = app.state::<CloudState>();
        let now = now_unix_secs();
        let id = entry
            .id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("vlt-{}", now_unix_millis()));
        let summary = {
            let mut guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
            let session = guard.as_mut().ok_or("密码本已锁定，请先解锁")?;
            let created_at = session
                .payload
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
                password: entry.password,
                contact: entry.contact.trim().to_owned(),
                base_url: entry.base_url.trim().to_owned(),
                host: entry.host.trim().to_owned(),
                port: entry.port.trim().to_owned(),
                notes: entry.notes,
                tags: entry
                    .tags
                    .into_iter()
                    .map(|t| t.trim().to_owned())
                    .filter(|t| !t.is_empty())
                    .collect(),
                favorite: entry.favorite,
                custom_fields: entry
                    .custom_fields
                    .into_iter()
                    .filter(|f| !f.label.trim().is_empty() || !f.value.is_empty())
                    .collect(),
                created_at,
                updated_at: now,
            };
            let sum = built.to_summary();
            if let Some(pos) = session.payload.entries.iter().position(|e| e.id == id) {
                session.payload.entries[pos] = built;
            } else {
                session.payload.entries.push(built);
            }
            session.payload.updated_at = now;
            sum
        };
        let status = persist_current_session(&app, state.inner(), false)?;
        Ok((summary, status))
    })
    .await
}

#[tauri::command]
pub(crate) async fn cloud_vault_delete_entry(
    app: AppHandle,
    _state: State<'_, CloudState>,
    entry_id: String,
) -> Result<VaultPublicStatus, String> {
    run_blocking("删除密码本条目", move || {
        let state = app.state::<CloudState>();
        {
            let mut guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
            let session = guard.as_mut().ok_or("密码本已锁定，请先解锁")?;
            session.payload.entries.retain(|e| e.id != entry_id);
            session.payload.updated_at = now_unix_secs();
        }
        persist_current_session(&app, state.inner(), false)
    })
    .await
}

#[tauri::command]
pub(crate) async fn cloud_vault_resolve_conflict(
    app: AppHandle,
    _state: State<'_, CloudState>,
    strategy: String,
    master_password: Option<String>,
) -> Result<VaultPublicStatus, String> {
    run_blocking("处理密码本冲突", move || {
        let state = app.state::<CloudState>();
        match strategy.as_str() {
            "overwrite_remote" => persist_current_session(&app, state.inner(), true),
            "reload_remote" | "merge_entries" => {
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
                let (remote_key, remote_payload) = decrypt_envelope(&pw, &remote_env)?;
                {
                    let mut guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
                    let session = guard.as_mut().ok_or("密码本已锁定")?;
                    if strategy == "reload_remote" {
                        session.payload = remote_payload;
                        session.key = remote_key;
                        session.kdf = remote_env.kdf;
                    } else {
                        session.payload.entries =
                            merge_vault_entries(&session.payload.entries, &remote_payload.entries);
                        session.payload.updated_at = now_unix_secs();
                    }
                    session.remote_modified_time = remote_mod;
                    session.conflict_remote_envelope = None;
                    session.conflict_remote_modified_time = None;
                }
                if strategy == "merge_entries" {
                    persist_current_session(&app, state.inner(), true)
                } else {
                    build_vault_status(&app, state.inner())
                }
            }
            _ => Err("未知的冲突处理策略".into()),
        }
    })
    .await
}

#[tauri::command]
pub(crate) async fn cloud_vault_change_master_password(
    app: AppHandle,
    _state: State<'_, CloudState>,
    current_password: String,
    new_password: String,
) -> Result<VaultPublicStatus, String> {
    if new_password.chars().count() < 6 {
        return Err("新主密码至少需要 6 个字符".into());
    }
    run_blocking("修改密码本主密码", move || {
        let state = app.state::<CloudState>();
        let verify_env = {
            let guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
            let session = guard.as_ref().ok_or("密码本已锁定，请先解锁")?;
            let nonce = random_array::<12>()?;
            let pad = make_pad_hex(&random_bytes(32)?);
            encrypt_payload(&session.key, &session.kdf, &session.payload, nonce, pad)?
        };
        let (_verified_key, payload) = decrypt_envelope(&current_password, &verify_env)?;

        let new_salt = random_array::<32>()?;
        let new_nonce = random_array::<12>()?;
        let new_pad = make_pad_hex(&random_bytes(32 + (new_nonce[0] as usize % 64))?);
        let new_kdf = VaultKdfParams::default_with_salt(&new_salt);
        let (new_key, new_env) =
            rekey_payload(&new_password, &payload, new_kdf.clone(), new_nonce, new_pad)?;

        let (remote_id, remote_mod) = {
            let guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
            let session = guard.as_ref().ok_or("密码本已锁定")?;
            (
                session.remote_file_id.clone(),
                session.remote_modified_time.clone(),
            )
        };
        let (uploaded_opt, conflict_opt) =
            commit_vault_envelope(&app, state.inner(), &new_env, remote_id, remote_mod, false)?;
        if conflict_opt.is_some() {
            return Err("云端密码库刚被其他设备更新，请先刷新并处理冲突后再修改主密码".into());
        }
        let mut guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
        let session = guard.as_mut().ok_or("密码本已锁定")?;
        session.key = new_key;
        session.kdf = new_kdf;
        if let Some(uploaded) = uploaded_opt {
            session.remote_file_id = Some(uploaded.id);
            session.remote_modified_time = uploaded.modified_time;
        }
        drop(guard);
        build_vault_status(&app, state.inner())
    })
    .await
}

#[tauri::command]
pub(crate) fn cloud_vault_set_idle_timeout(
    state: State<'_, CloudState>,
    minutes: u32,
) -> Result<u32, String> {
    let normalized = normalize_idle_timeout(minutes);
    state
        .vault_idle_minutes
        .store(normalized, Ordering::Relaxed);
    if let Ok(mut guard) = state.vault_session.lock()
        && let Some(session) = guard.as_mut()
    {
        session.idle_lock_minutes = normalized;
    }
    Ok(normalized)
}

#[tauri::command]
pub(crate) async fn cloud_vault_export_encrypted(
    app: AppHandle,
    window: Window,
    _state: State<'_, CloudState>,
) -> Result<Option<String>, String> {
    let app_for_encrypt = app.clone();
    let envelope = run_blocking("加密密码本备份", move || {
        let state = app_for_encrypt.state::<CloudState>();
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
        let bytes = serde_json::to_vec_pretty(&envelope).map_err(|_| "序列化加密备份失败")?;
        fs::write(&target, bytes).map_err(|_| "写入加密备份文件失败")?;
        Ok(Some(target.to_string_lossy().to_string()))
    })
    .await
}

#[tauri::command]
pub(crate) async fn cloud_vault_import_encrypted(
    app: AppHandle,
    window: Window,
    _state: State<'_, CloudState>,
    master_password: String,
) -> Result<VaultPublicStatus, String> {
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
        let raw = fs::read(&path).map_err(|_| "读取导入的加密备份失败")?;
        let env: VaultEnvelope =
            serde_json::from_slice(&raw).map_err(|_| "所选文件不是有效的 .jcv 加密密码库")?;
        let (key, payload) = decrypt_envelope(&master_password, &env)?;
        let (remote_id, remote_mod) = {
            let guard = state.vault_session.lock().map_err(|_| "密码本状态锁异常")?;
            if let Some(session) = guard.as_ref() {
                (
                    session.remote_file_id.clone(),
                    session.remote_modified_time.clone(),
                )
            } else {
                (None, None)
            }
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
        });
        drop(guard);
        build_vault_status(&app, state.inner())
    })
    .await
}
