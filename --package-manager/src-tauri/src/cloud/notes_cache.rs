use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::Mutex,
};

static INDEX_IO_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NoteSyncState {
    Synced,
    Dirty,
    OfflineDraft,
    Conflict,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudNoteNode {
    pub id: String,
    pub remote_id: Option<String>,
    pub name: String,
    pub parent_id: Option<String>,
    pub is_folder: bool,
    pub sync_state: NoteSyncState,
    pub remote_modified_time: Option<String>,
    pub local_updated_at: u64,
    pub size: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudNotesTree {
    pub nodes: Vec<CloudNoteNode>,
    pub offline: bool,
    pub notice: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudNoteDocument {
    pub node: CloudNoteNode,
    pub content: String,
    pub remote_conflict_content: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct NotesIndexFile {
    nodes: Vec<CloudNoteNode>,
}

#[derive(Clone, Debug)]
pub struct RemoteNoteMeta {
    pub remote_id: String,
    pub name: String,
    pub parent_id: Option<String>,
    pub is_folder: bool,
    pub modified_time: Option<String>,
    pub size: u64,
}

pub fn sanitize_note_id(id: &str) -> Result<String, String> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > 160 {
        return Err("笔记 ID 无效".into());
    }
    if trimmed.contains("..")
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err("笔记 ID 包含非法字符".into());
    }
    Ok(trimmed.to_owned())
}

pub fn sanitize_entry_name(name: &str, ensure_md: bool) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("名称不能为空".into());
    }
    if trimmed.len() > 140 {
        return Err("名称过长".into());
    }
    if trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.chars().any(|c| c.is_control())
    {
        return Err("名称包含非法路径字符".into());
    }
    if ensure_md && !trimmed.to_ascii_lowercase().ends_with(".md") {
        Ok(format!("{trimmed}.md"))
    } else {
        Ok(trimmed.to_owned())
    }
}

pub struct NotesCache {
    root: PathBuf,
}

impl NotesCache {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }

    fn index_path(&self) -> PathBuf {
        self.root.join("index.json")
    }

    fn content_path(&self, id: &str) -> Result<PathBuf, String> {
        let safe = sanitize_note_id(id)?;
        Ok(self.root.join("content").join(format!("{safe}.md")))
    }

    fn load_nodes_unlocked(&self) -> Result<Vec<CloudNoteNode>, String> {
        match fs::read(self.index_path()) {
            Ok(bytes) => {
                let parsed: NotesIndexFile =
                    serde_json::from_slice(&bytes).map_err(|_| "本地笔记索引损坏")?;
                Ok(parsed.nodes)
            }
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(Vec::new()),
            Err(_) => Err("读取本地笔记索引失败".into()),
        }
    }

    fn save_nodes_unlocked(&self, nodes: &[CloudNoteNode]) -> Result<(), String> {
        fs::create_dir_all(&self.root).map_err(|_| "创建本地笔记缓存目录失败")?;
        let data = serde_json::to_vec_pretty(&NotesIndexFile {
            nodes: nodes.to_vec(),
        })
        .map_err(|_| "序列化本地笔记索引失败")?;
        let tmp = self.root.join("index.json.tmp");
        fs::write(&tmp, data).map_err(|_| "写入本地笔记临时索引失败")?;
        let target = self.index_path();
        if target.exists() {
            let _ = fs::remove_file(&target);
        }
        fs::rename(&tmp, &target).map_err(|_| {
            let _ = fs::remove_file(&tmp);
            "更新本地笔记索引失败".to_owned()
        })
    }

    pub fn load_nodes(&self) -> Result<Vec<CloudNoteNode>, String> {
        let _lock = INDEX_IO_LOCK
            .lock()
            .map_err(|_| "本地笔记索引锁异常".to_owned())?;
        self.load_nodes_unlocked()
    }

    /// Atomically runs a read-modify-write transaction on `index.json` under `INDEX_IO_LOCK`.
    /// Callers must never perform slow network I/O inside `change`.
    pub fn mutate_nodes<R>(
        &self,
        change: impl FnOnce(&mut Vec<CloudNoteNode>) -> Result<R, String>,
    ) -> Result<R, String> {
        let _lock = INDEX_IO_LOCK
            .lock()
            .map_err(|_| "本地笔记索引锁异常".to_owned())?;
        let mut nodes = self.load_nodes_unlocked()?;
        let result = change(&mut nodes)?;
        self.save_nodes_unlocked(&nodes)?;
        Ok(result)
    }

    pub fn read_content(&self, id: &str) -> Result<Option<String>, String> {
        let path = self.content_path(id)?;
        match fs::read_to_string(path) {
            Ok(text) => Ok(Some(text)),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
            Err(_) => Err("读取本地笔记内容失败".into()),
        }
    }

    pub fn write_content(&self, id: &str, content: &str) -> Result<(), String> {
        let path = self.content_path(id)?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|_| "创建笔记内容缓存目录失败")?;
        }
        fs::write(path, content).map_err(|_| "保存本地笔记内容失败".into())
    }

    pub fn remove_content(&self, id: &str) {
        if let Ok(path) = self.content_path(id) {
            let _ = fs::remove_file(path);
        }
    }

    pub fn upsert_local_draft(
        &self,
        id: &str,
        name: &str,
        parent_id: Option<String>,
        content: &str,
        now: u64,
    ) -> Result<CloudNoteNode, String> {
        let safe_id = sanitize_note_id(id)?;
        let safe_name = sanitize_entry_name(name, true)?;
        self.mutate_nodes(|nodes| {
            let node = if let Some(existing) = nodes.iter_mut().find(|n| n.id == safe_id) {
                existing.name = safe_name;
                existing.parent_id = parent_id;
                existing.local_updated_at = now;
                existing.size = content.len() as u64;
                existing.sync_state = if existing.remote_id.is_some() {
                    if existing.sync_state == NoteSyncState::Conflict {
                        NoteSyncState::Conflict
                    } else {
                        NoteSyncState::Dirty
                    }
                } else {
                    NoteSyncState::OfflineDraft
                };
                existing.clone()
            } else {
                let created = CloudNoteNode {
                    id: safe_id.clone(),
                    remote_id: None,
                    name: safe_name,
                    parent_id,
                    is_folder: false,
                    sync_state: NoteSyncState::OfflineDraft,
                    remote_modified_time: None,
                    local_updated_at: now,
                    size: content.len() as u64,
                };
                nodes.push(created.clone());
                created
            };
            self.write_content(&safe_id, content)?;
            Ok(node)
        })
    }

    pub fn merge_remote_list(
        &self,
        remote: &[RemoteNoteMeta],
        now: u64,
    ) -> Result<Vec<CloudNoteNode>, String> {
        self.mutate_nodes(|nodes| {
            let local = std::mem::take(nodes);
            let mut by_remote: BTreeMap<String, CloudNoteNode> = BTreeMap::new();
            let mut drafts: Vec<CloudNoteNode> = Vec::new();
            for node in local {
                if let Some(rid) = node.remote_id.clone() {
                    by_remote.insert(rid, node);
                } else {
                    drafts.push(node);
                }
            }

            let mut merged = Vec::with_capacity(remote.len() + drafts.len());
            for item in remote {
                if let Some(mut existing) = by_remote.remove(&item.remote_id) {
                    let remote_changed = item.modified_time.is_some()
                        && existing.remote_modified_time != item.modified_time;
                    existing.name = item.name.clone();
                    existing.parent_id = item.parent_id.clone();
                    existing.is_folder = item.is_folder;
                    existing.size = item.size;
                    if !item.is_folder && remote_changed {
                        match existing.sync_state {
                            NoteSyncState::Dirty | NoteSyncState::Conflict => {
                                existing.sync_state = NoteSyncState::Conflict;
                            }
                            _ => {
                                existing.remote_modified_time = item.modified_time.clone();
                                existing.sync_state = NoteSyncState::Synced;
                            }
                        }
                    }
                    merged.push(existing);
                } else {
                    merged.push(CloudNoteNode {
                        id: item.remote_id.clone(),
                        remote_id: Some(item.remote_id.clone()),
                        name: item.name.clone(),
                        parent_id: item.parent_id.clone(),
                        is_folder: item.is_folder,
                        sync_state: NoteSyncState::Synced,
                        remote_modified_time: item.modified_time.clone(),
                        local_updated_at: now,
                        size: item.size,
                    });
                }
            }

            // Preserve unsynced local offline drafts even when remote refreshes.
            merged.extend(drafts);
            sort_nodes(&mut merged);
            *nodes = merged;
            Ok(nodes.clone())
        })
    }

    pub fn mark_synced(
        &self,
        local_id: &str,
        remote_id: &str,
        name: &str,
        parent_id: Option<String>,
        remote_modified_time: Option<String>,
        size: u64,
        now: u64,
    ) -> Result<CloudNoteNode, String> {
        self.mutate_nodes(|nodes| {
            let updated = if let Some(node) = nodes.iter_mut().find(|n| n.id == local_id) {
                node.remote_id = Some(remote_id.to_owned());
                node.name = name.to_owned();
                node.parent_id = parent_id;
                node.sync_state = NoteSyncState::Synced;
                node.remote_modified_time = remote_modified_time;
                node.local_updated_at = now;
                node.size = size;
                node.clone()
            } else {
                let node = CloudNoteNode {
                    id: local_id.to_owned(),
                    remote_id: Some(remote_id.to_owned()),
                    name: name.to_owned(),
                    parent_id,
                    is_folder: false,
                    sync_state: NoteSyncState::Synced,
                    remote_modified_time,
                    local_updated_at: now,
                    size,
                };
                nodes.push(node.clone());
                node
            };
            sort_nodes(nodes);
            Ok(updated)
        })
    }

    pub fn upsert_local_folder(
        &self,
        id: &str,
        name: &str,
        parent_id: Option<String>,
        now: u64,
    ) -> Result<CloudNoteNode, String> {
        let safe_id = sanitize_note_id(id)?;
        let safe_name = sanitize_entry_name(name, false)?;
        self.mutate_nodes(|nodes| {
            let node = CloudNoteNode {
                id: safe_id,
                remote_id: None,
                name: safe_name,
                parent_id,
                is_folder: true,
                sync_state: NoteSyncState::OfflineDraft,
                remote_modified_time: None,
                local_updated_at: now,
                size: 0,
            };
            nodes.push(node.clone());
            sort_nodes(nodes);
            Ok(node)
        })
    }

    pub fn move_node(
        &self,
        item_id: &str,
        target_parent_id: Option<String>,
        now: u64,
    ) -> Result<CloudNoteNode, String> {
        let safe_id = sanitize_note_id(item_id)?;
        let target_parent = match target_parent_id {
            Some(ref pid) if !pid.trim().is_empty() => Some(sanitize_note_id(pid)?),
            _ => None,
        };
        self.mutate_nodes(|nodes| {
            let idx = nodes
                .iter()
                .position(|n| n.id == safe_id)
                .ok_or("找不到指定笔记或目录")?;
            if let Some(ref pid) = target_parent {
                let parent_node = nodes
                    .iter()
                    .find(|n| n.id == *pid)
                    .ok_or("目标目录不存在")?;
                if !parent_node.is_folder {
                    return Err("目标位置不是目录".into());
                }
                if nodes[idx].is_folder {
                    let mut cur = Some(pid.as_str());
                    while let Some(cid) = cur {
                        if cid == safe_id {
                            return Err("不能将目录移动到自身或其子目录中".into());
                        }
                        cur = nodes
                            .iter()
                            .find(|n| n.id == cid)
                            .and_then(|n| n.parent_id.as_deref());
                    }
                }
            }
            nodes[idx].parent_id = target_parent;
            nodes[idx].local_updated_at = now;
            if nodes[idx].remote_id.is_some() && nodes[idx].sync_state == NoteSyncState::Synced {
                nodes[idx].sync_state = NoteSyncState::Dirty;
            }
            let updated = nodes[idx].clone();
            sort_nodes(nodes);
            Ok(updated)
        })
    }

    pub fn remove_subtree(&self, item_id: &str) -> Result<Vec<CloudNoteNode>, String> {
        let safe_id = sanitize_note_id(item_id)?;
        self.mutate_nodes(|nodes| {
            let existing = std::mem::take(nodes);
            let mut to_remove = vec![safe_id.clone()];
            let mut cursor = 0;
            while cursor < to_remove.len() {
                let parent = to_remove[cursor].clone();
                cursor += 1;
                for node in &existing {
                    if node.parent_id.as_deref() == Some(parent.as_str())
                        && !to_remove.iter().any(|id| id == &node.id)
                    {
                        to_remove.push(node.id.clone());
                    }
                }
            }
            let mut removed = Vec::new();
            let mut kept = Vec::with_capacity(existing.len());
            for node in existing {
                if to_remove.iter().any(|id| id == &node.id) {
                    if !node.is_folder {
                        self.remove_content(&node.id);
                    }
                    removed.push(node);
                } else {
                    kept.push(node);
                }
            }
            *nodes = kept;
            Ok(removed)
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScannedFolderEntry {
    pub local_key: String,
    pub parent_key: Option<String>,
    pub name: String,
    pub is_folder: bool,
    pub path: PathBuf,
}

const MAX_FOLDER_IMPORT_DEPTH: usize = 10;
const MAX_FOLDER_IMPORT_ENTRIES: usize = 500;
const MAX_MARKDOWN_FILE_BYTES: u64 = 2 * 1024 * 1024;
#[cfg(test)]
const MAX_CLOUD_UPLOAD_DEPTH: usize = 16;
#[cfg(test)]
const MAX_CLOUD_UPLOAD_ENTRIES: usize = 500;

fn is_skipped_import_dir(name: &str) -> bool {
    name.starts_with('.') || name.eq_ignore_ascii_case("node_modules")
}

#[cfg(test)]
fn is_skipped_cloud_file(name: &str) -> bool {
    name.starts_with('.')
        || name.eq_ignore_ascii_case("thumbs.db")
        || name.eq_ignore_ascii_case("desktop.ini")
}

fn is_markdown_file_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".md") || lower.ends_with(".markdown")
}

/// Recursively collects the selected folder itself, all non-hidden subfolders,
/// and all `.md`/`.markdown` files in parent-before-child order.
pub fn collect_markdown_folder_tree(root: &Path) -> Result<Vec<ScannedFolderEntry>, String> {
    let root_meta = fs::symlink_metadata(root).map_err(|_| "无法访问所选文件夹")?;
    if !root_meta.is_dir() {
        return Err("所选路径不是有效文件夹".into());
    }
    let root_raw = root
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("文件夹名称无效")?;
    let root_name = sanitize_entry_name(root_raw, false)?;

    let mut entries = Vec::new();
    let root_key = "0".to_owned();
    entries.push(ScannedFolderEntry {
        local_key: root_key.clone(),
        parent_key: None,
        name: root_name,
        is_folder: true,
        path: root.to_path_buf(),
    });

    fn walk(
        dir: &Path,
        parent_key: &str,
        depth: usize,
        out: &mut Vec<ScannedFolderEntry>,
    ) -> Result<(), String> {
        if depth >= MAX_FOLDER_IMPORT_DEPTH {
            return Ok(());
        }
        let rd = fs::read_dir(dir).map_err(|_| "读取文件夹内容失败")?;
        let mut children: Vec<(bool, String, PathBuf)> = Vec::new();
        for item in rd.flatten() {
            let path = item.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            let Some(raw_name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if meta.is_dir() {
                if is_skipped_import_dir(raw_name) {
                    continue;
                }
                if let Ok(safe) = sanitize_entry_name(raw_name, false) {
                    children.push((true, safe, path));
                }
            } else if meta.is_file() && is_markdown_file_name(raw_name) {
                if meta.len() > MAX_MARKDOWN_FILE_BYTES {
                    return Err(format!("「{raw_name}」超过单篇 2 MB 上限"));
                }
                let normalized = if raw_name.to_ascii_lowercase().ends_with(".markdown") {
                    format!("{}.md", &raw_name[..raw_name.len() - ".markdown".len()])
                } else {
                    raw_name.to_owned()
                };
                if let Ok(safe) = sanitize_entry_name(&normalized, true) {
                    children.push((false, safe, path));
                }
            }
        }
        children.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then_with(|| a.1.to_lowercase().cmp(&b.1.to_lowercase()))
        });

        for (is_dir, name, path) in children {
            if out.len() >= MAX_FOLDER_IMPORT_ENTRIES {
                return Err(format!(
                    "单次上传最多包含 {MAX_FOLDER_IMPORT_ENTRIES} 个目录与笔记"
                ));
            }
            let key = out.len().to_string();
            out.push(ScannedFolderEntry {
                local_key: key.clone(),
                parent_key: Some(parent_key.to_owned()),
                name,
                is_folder: is_dir,
                path: path.clone(),
            });
            if is_dir {
                walk(&path, &key, depth + 1, out)?;
            }
        }
        Ok(())
    }

    walk(root, &root_key, 0, &mut entries)?;
    Ok(entries)
}

/// Recursively collects arbitrary local files and folders for Cloud Files upload
/// in strict parent-before-child order, preserving empty subdirectories while
/// skipping symlinks and hidden/dependency directories (e.g. `.git`, `node_modules`).
#[cfg(test)]
pub fn collect_upload_paths_tree(paths: &[PathBuf]) -> Result<Vec<ScannedFolderEntry>, String> {
    fn walk_dir(
        dir: &Path,
        parent_key: &str,
        depth: usize,
        out: &mut Vec<ScannedFolderEntry>,
    ) -> Result<(), String> {
        if depth >= MAX_CLOUD_UPLOAD_DEPTH {
            return Ok(());
        }
        let rd = fs::read_dir(dir).map_err(|_| "读取文件夹内容失败")?;
        let mut children: Vec<(bool, String, PathBuf)> = Vec::new();
        for item in rd.flatten() {
            let path = item.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            let Some(raw_name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if meta.is_dir() {
                if is_skipped_import_dir(raw_name) {
                    continue;
                }
                if let Ok(safe) = sanitize_entry_name(raw_name, false) {
                    children.push((true, safe, path));
                }
            } else if meta.is_file() {
                if is_skipped_cloud_file(raw_name) {
                    continue;
                }
                if let Ok(safe) = sanitize_entry_name(raw_name, false) {
                    children.push((false, safe, path));
                }
            }
        }
        children.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then_with(|| a.1.to_lowercase().cmp(&b.1.to_lowercase()))
        });

        for (is_dir, name, path) in children {
            if out.len() >= MAX_CLOUD_UPLOAD_ENTRIES {
                return Err(format!(
                    "单次上传最多包含 {MAX_CLOUD_UPLOAD_ENTRIES} 个目录与文件"
                ));
            }
            let key = out.len().to_string();
            out.push(ScannedFolderEntry {
                local_key: key.clone(),
                parent_key: Some(parent_key.to_owned()),
                name,
                is_folder: is_dir,
                path: path.clone(),
            });
            if is_dir {
                walk_dir(&path, &key, depth + 1, out)?;
            }
        }
        Ok(())
    }

    let mut entries = Vec::new();
    for path in paths {
        let meta = fs::symlink_metadata(path).map_err(|_| "无法访问所选文件或文件夹")?;
        if meta.file_type().is_symlink() {
            continue;
        }
        let raw_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or("文件或文件夹名称无效")?;
        let safe_name = sanitize_entry_name(raw_name, false)?;
        if entries.len() >= MAX_CLOUD_UPLOAD_ENTRIES {
            return Err(format!(
                "单次上传最多包含 {MAX_CLOUD_UPLOAD_ENTRIES} 个目录与文件"
            ));
        }
        let key = entries.len().to_string();
        if meta.is_dir() {
            entries.push(ScannedFolderEntry {
                local_key: key.clone(),
                parent_key: None,
                name: safe_name,
                is_folder: true,
                path: path.clone(),
            });
            walk_dir(path, &key, 0, &mut entries)?;
        } else if meta.is_file() {
            entries.push(ScannedFolderEntry {
                local_key: key,
                parent_key: None,
                name: safe_name,
                is_folder: false,
                path: path.clone(),
            });
        }
    }
    Ok(entries)
}

pub fn sort_nodes(nodes: &mut [CloudNoteNode]) {
    nodes.sort_by(|a, b| {
        b.is_folder
            .cmp(&a.is_folder)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_rejects_traversal_and_adds_md_extension() {
        assert!(sanitize_note_id("../secret").is_err());
        assert!(sanitize_note_id("a/b").is_err());
        assert_eq!(sanitize_note_id("note_1-abc.md").unwrap(), "note_1-abc.md");

        assert!(sanitize_entry_name("a/b.md", true).is_err());
        assert!(sanitize_entry_name("..", false).is_err());
        assert_eq!(
            sanitize_entry_name("设计笔记", true).unwrap(),
            "设计笔记.md"
        );
        assert_eq!(sanitize_entry_name("demo.MD", true).unwrap(), "demo.MD");
        assert_eq!(sanitize_entry_name("文件夹", false).unwrap(), "文件夹");
    }

    #[test]
    fn offline_draft_persists_and_remote_conflict_is_detected() {
        let dir =
            std::env::temp_dir().join(format!("jarvis-notes-cache-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let cache = NotesCache::new(dir.clone());

        let draft = cache
            .upsert_local_draft("local-1", "灵感", None, "# Hello", 10)
            .expect("save draft");
        assert_eq!(draft.sync_state, NoteSyncState::OfflineDraft);
        assert_eq!(
            cache.read_content("local-1").unwrap().as_deref(),
            Some("# Hello")
        );

        // Mark synced against remote id "r1".
        cache
            .mark_synced("local-1", "r1", "灵感.md", None, Some("t1".into()), 7, 20)
            .expect("mark synced");
        // Edit locally so it becomes dirty.
        let dirty = cache
            .upsert_local_draft("local-1", "灵感.md", None, "# Local Edit", 30)
            .expect("dirty edit");
        assert_eq!(dirty.sync_state, NoteSyncState::Dirty);

        // Remote has newer timestamp t2 + a new offline draft exists.
        cache
            .upsert_local_draft("local-2", "离线草稿", None, "draft", 35)
            .expect("second draft");
        let merged = cache
            .merge_remote_list(
                &[RemoteNoteMeta {
                    remote_id: "r1".into(),
                    name: "灵感.md".into(),
                    parent_id: None,
                    is_folder: false,
                    modified_time: Some("t2".into()),
                    size: 15,
                }],
                40,
            )
            .expect("merge");
        let n1 = merged.iter().find(|n| n.id == "local-1").unwrap();
        let n2 = merged.iter().find(|n| n.id == "local-2").unwrap();
        assert_eq!(n1.sync_state, NoteSyncState::Conflict);
        assert_eq!(n2.sync_state, NoteSyncState::OfflineDraft);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn move_node_updates_parent_and_rejects_folder_cycles() {
        let dir = std::env::temp_dir().join(format!(
            "jarvis-notes-cache-move-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let cache = NotesCache::new(dir.clone());

        let d1 = cache
            .upsert_local_folder("dir-1", "目录A", None, 10)
            .unwrap();
        let d2 = cache
            .upsert_local_folder("dir-2", "子目录B", Some(d1.id.clone()), 11)
            .unwrap();
        let note = cache
            .upsert_local_draft("note-1", "文章", Some(d1.id.clone()), "# Hi", 12)
            .unwrap();

        let moved = cache
            .move_node(&note.id, Some(d2.id.clone()), 20)
            .expect("move note into child folder");
        assert_eq!(moved.parent_id.as_deref(), Some("dir-2"));

        assert!(cache.move_node(&d1.id, Some(d1.id.clone()), 21).is_err());
        assert!(cache.move_node(&d1.id, Some(d2.id.clone()), 22).is_err());

        let removed = cache.remove_subtree(&d1.id).expect("remove subtree");
        assert_eq!(removed.len(), 3);
        assert!(cache.load_nodes().unwrap().is_empty());
        assert!(cache.read_content(&note.id).unwrap().is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn collect_markdown_folder_tree_includes_root_subfolders_and_md_only() {
        let base =
            std::env::temp_dir().join(format!("jarvis-notes-folder-import-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let root = base.join("知识库");
        let sub = root.join("架构");
        let nested = sub.join("深层");
        let hidden = root.join(".obsidian");
        fs::create_dir_all(&nested).unwrap();
        fs::create_dir_all(&hidden).unwrap();

        fs::write(root.join("首页.md"), "# 首页").unwrap();
        fs::write(root.join("ignore.txt"), "skip").unwrap();
        fs::write(sub.join("设计.markdown"), "# 设计").unwrap();
        fs::write(nested.join("细节.md"), "# 细节").unwrap();
        fs::write(hidden.join("config.md"), "# hidden").unwrap();

        let entries = collect_markdown_folder_tree(&root).expect("scan folder");
        let summary: Vec<(bool, &str, bool)> = entries
            .iter()
            .map(|e| (e.is_folder, e.name.as_str(), e.parent_key.is_some()))
            .collect();

        assert_eq!(
            summary,
            vec![
                (true, "知识库", false),
                (true, "架构", true),
                (true, "深层", true),
                (false, "细节.md", true),
                (false, "设计.md", true),
                (false, "首页.md", true),
            ]
        );
        // Verify parent-before-child ordering and hidden/non-md exclusion
        assert!(
            !entries
                .iter()
                .any(|e| e.name.contains("obsidian") || e.name.contains("ignore"))
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn collect_upload_paths_tree_supports_mixed_files_nested_and_empty_folders() {
        let base = std::env::temp_dir().join(format!(
            "jarvis-cloud-files-upload-tree-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);
        let root_dir = base.join("资料包");
        let sub_dir = root_dir.join("设计稿");
        let empty_dir = root_dir.join("空目录");
        let hidden_dir = root_dir.join(".git");
        let deps_dir = root_dir.join("node_modules");
        fs::create_dir_all(&sub_dir).unwrap();
        fs::create_dir_all(&empty_dir).unwrap();
        fs::create_dir_all(&hidden_dir).unwrap();
        fs::create_dir_all(&deps_dir).unwrap();

        let standalone = base.join("独立说明.pdf");
        fs::write(&standalone, b"%PDF-1.4").unwrap();
        fs::write(root_dir.join("概览.txt"), "hello").unwrap();
        fs::write(root_dir.join(".DS_Store"), "junk").unwrap();
        fs::write(sub_dir.join("封面.png"), b"png").unwrap();
        fs::write(hidden_dir.join("HEAD"), "ref").unwrap();
        fs::write(deps_dir.join("pkg.json"), "{}").unwrap();

        let entries =
            collect_upload_paths_tree(&[root_dir.clone(), standalone.clone()]).expect("scan paths");
        let summary: Vec<(bool, &str, bool)> = entries
            .iter()
            .map(|e| (e.is_folder, e.name.as_str(), e.parent_key.is_some()))
            .collect();

        assert_eq!(
            summary,
            vec![
                (true, "资料包", false),
                (true, "空目录", true),
                (true, "设计稿", true),
                (false, "封面.png", true),
                (false, "概览.txt", true),
                (false, "独立说明.pdf", false),
            ]
        );
        assert!(
            !entries
                .iter()
                .any(|e| { e.name == ".git" || e.name == "node_modules" || e.name == ".DS_Store" })
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn concurrent_mutations_never_lose_index_updates_or_commit_errors() {
        use std::sync::{Arc, Barrier};
        use std::thread;

        let dir = std::env::temp_dir().join(format!(
            "jarvis-notes-cache-concurrent-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let cache = NotesCache::new(dir.clone());

        // Pre-seed remote nodes that will be concurrently marked synced and patched via mutate_nodes.
        for i in 0..4 {
            cache
                .upsert_local_draft(
                    &format!("seed-{i}"),
                    &format!("seed-{i}.md"),
                    None,
                    &format!("# Seed {i}"),
                    1,
                )
                .expect("seed draft");
        }

        let worker_count = 8usize;
        let barrier = Arc::new(Barrier::new(worker_count));
        let mut handles = Vec::with_capacity(worker_count);

        for tid in 0..worker_count {
            let root = dir.clone();
            let bar = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                let local_cache = NotesCache::new(root);
                bar.wait();
                match tid {
                    0..=3 => {
                        for k in 0..10 {
                            let id = format!("draft-{tid}-{k}");
                            let body = format!("# Note {tid}-{k}");
                            local_cache
                                .upsert_local_draft(&id, &format!("{id}.md"), None, &body, 100 + k)
                                .expect("concurrent upsert_local_draft");
                        }
                    }
                    4..=5 => {
                        for k in 0..6 {
                            let id = format!("dir-{tid}-{k}");
                            local_cache
                                .upsert_local_folder(&id, &format!("Folder-{tid}-{k}"), None, 200)
                                .expect("concurrent upsert_local_folder");
                        }
                    }
                    6 => {
                        for i in 0..4 {
                            let id = format!("seed-{i}");
                            local_cache
                                .mark_synced(
                                    &id,
                                    &format!("remote-{i}"),
                                    &format!("seed-{i}.md"),
                                    None,
                                    Some(format!("t-{i}")),
                                    8,
                                    300,
                                )
                                .expect("concurrent mark_synced");
                        }
                    }
                    _ => {
                        for k in 0..8 {
                            let id = format!("mut-{k}");
                            local_cache
                                .mutate_nodes(|nodes| {
                                    nodes.push(CloudNoteNode {
                                        id: id.clone(),
                                        remote_id: None,
                                        name: format!("{id}.md"),
                                        parent_id: None,
                                        is_folder: false,
                                        sync_state: NoteSyncState::OfflineDraft,
                                        remote_modified_time: None,
                                        local_updated_at: 400 + k,
                                        size: 0,
                                    });
                                    sort_nodes(nodes);
                                    Ok(())
                                })
                                .expect("concurrent mutate_nodes");
                        }
                    }
                }
            }));
        }

        for handle in handles {
            handle.join().expect("worker thread must not panic");
        }

        let nodes = cache.load_nodes().expect("load final nodes");
        // Expected: 4 seeds + 4*10 drafts + 2*6 folders + 8 mutated = 64 unique nodes.
        assert_eq!(nodes.len(), 64, "no concurrent update may be lost");
        for tid in 0..4 {
            for k in 0..10 {
                let id = format!("draft-{tid}-{k}");
                assert!(nodes.iter().any(|n| n.id == id), "missing {id}");
                assert_eq!(
                    cache.read_content(&id).unwrap().as_deref(),
                    Some(format!("# Note {tid}-{k}").as_str())
                );
            }
        }
        for tid in 4..=5 {
            for k in 0..6 {
                let id = format!("dir-{tid}-{k}");
                assert!(
                    nodes.iter().any(|n| n.id == id && n.is_folder),
                    "missing folder {id}"
                );
            }
        }
        for i in 0..4 {
            let seed = nodes
                .iter()
                .find(|n| n.id == format!("seed-{i}"))
                .expect("missing seed");
            assert_eq!(seed.sync_state, NoteSyncState::Synced);
            assert_eq!(
                seed.remote_id.as_deref(),
                Some(format!("remote-{i}").as_str())
            );
        }
        for k in 0..8 {
            let id = format!("mut-{k}");
            assert!(nodes.iter().any(|n| n.id == id), "missing mutated {id}");
        }

        // Failed mutate_nodes transaction must not persist partial mutations.
        let err = cache.mutate_nodes::<()>(|nodes| {
            nodes.clear();
            Err("simulated failure".into())
        });
        assert!(err.is_err());
        assert_eq!(cache.load_nodes().unwrap().len(), 64);

        let _ = fs::remove_dir_all(&dir);
    }
}
