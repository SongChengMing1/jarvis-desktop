use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead, KeyInit, Payload},
};
use argon2::{Algorithm, Argon2, Params, Version};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};
use zeroize::{Zeroize, ZeroizeOnDrop};

pub const VAULT_FORMAT: &str = "jarvis-cipher-vault";
pub const VAULT_VERSION: u32 = 1;
pub const VAULT_FILE_NAME: &str = "vault.jcv";
pub const DEFAULT_ARGON2_MEMORY_KIB: u32 = 65_536;
pub const DEFAULT_ARGON2_TIME_COST: u32 = 3;
pub const DEFAULT_ARGON2_PARALLELISM: u32 = 1;
pub const DEFAULT_IDLE_LOCK_MINUTES: u32 = 3;
pub const MAX_ENCRYPTED_SNAPSHOTS: usize = 5;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultKdfParams {
    pub alg: String,
    pub m_cost_kib: u32,
    pub t_cost: u32,
    pub p_cost: u32,
    pub salt_b64: String,
}

impl VaultKdfParams {
    pub fn default_with_salt(salt: &[u8; 32]) -> Self {
        Self {
            alg: "argon2id".to_owned(),
            m_cost_kib: DEFAULT_ARGON2_MEMORY_KIB,
            t_cost: DEFAULT_ARGON2_TIME_COST,
            p_cost: DEFAULT_ARGON2_PARALLELISM,
            salt_b64: base64_encode(salt),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultCipherParams {
    pub alg: String,
    pub nonce_b64: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultEnvelope {
    pub format: String,
    pub version: u32,
    pub kdf: VaultKdfParams,
    pub cipher: VaultCipherParams,
    pub ciphertext_b64: String,
}

impl VaultEnvelope {
    pub fn header_aad(&self) -> String {
        format!(
            "{}|{}|{}|{}|{}|{}|{}|{}|{}",
            self.format,
            self.version,
            self.kdf.alg,
            self.kdf.m_cost_kib,
            self.kdf.t_cost,
            self.kdf.p_cost,
            self.kdf.salt_b64,
            self.cipher.alg,
            self.cipher.nonce_b64
        )
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VaultEntryKind {
    Website,
    ApiKey,
    Server,
    Note,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase")]
pub struct VaultCustomField {
    pub label: String,
    pub value: String,
    pub secret: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultEntry {
    pub id: String,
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
    pub created_at: u64,
    pub updated_at: u64,
}

impl Drop for VaultEntry {
    fn drop(&mut self) {
        self.password.zeroize();
        self.notes.zeroize();
        self.custom_fields.clear();
    }
}

impl VaultEntry {
    pub fn to_summary(&self) -> VaultEntrySummary {
        let subtitle_source = match self.kind {
            VaultEntryKind::Website => {
                if !self.username.trim().is_empty() {
                    self.username.as_str()
                } else if !self.contact.trim().is_empty() {
                    self.contact.as_str()
                } else {
                    self.url.as_str()
                }
            }
            VaultEntryKind::ApiKey => {
                if !self.base_url.trim().is_empty() {
                    self.base_url.as_str()
                } else if !self.username.trim().is_empty() {
                    self.username.as_str()
                } else {
                    "API Key"
                }
            }
            VaultEntryKind::Server => {
                if !self.host.trim().is_empty() {
                    self.host.as_str()
                } else {
                    self.username.as_str()
                }
            }
            VaultEntryKind::Note => "私密备忘",
        };
        VaultEntrySummary {
            id: self.id.clone(),
            kind: self.kind,
            title: self.title.clone(),
            subtitle_masked: if self.kind == VaultEntryKind::Note {
                "私密备忘".to_owned()
            } else {
                mask_hint(subtitle_source)
            },
            tags: self.tags.clone(),
            favorite: self.favorite,
            updated_at: self.updated_at,
        }
    }
}

/// Summary projection returned to the list view. Never contains secret plaintext.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultEntrySummary {
    pub id: String,
    pub kind: VaultEntryKind,
    pub title: String,
    pub subtitle_masked: String,
    pub tags: Vec<String>,
    pub favorite: bool,
    pub updated_at: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultPayload {
    pub schema: u32,
    pub updated_at: u64,
    #[serde(default)]
    pub entries: Vec<VaultEntry>,
    #[serde(default)]
    pub pad: String,
}

impl VaultPayload {
    pub fn new(now: u64) -> Self {
        Self {
            schema: 1,
            updated_at: now,
            entries: Vec::new(),
            pad: String::new(),
        }
    }
}

#[derive(Zeroize, ZeroizeOnDrop)]
pub struct MasterKey(pub [u8; 32]);

pub struct VaultSession {
    pub key: MasterKey,
    pub kdf: VaultKdfParams,
    pub payload: VaultPayload,
    pub remote_file_id: Option<String>,
    pub remote_modified_time: Option<String>,
    pub offline_only: bool,
    pub conflict_remote_envelope: Option<VaultEnvelope>,
    pub conflict_remote_modified_time: Option<String>,
    pub idle_lock_minutes: u32,
}

impl VaultSession {
    pub fn lock(&mut self) {
        self.key.zeroize();
        self.payload.entries.clear();
        self.payload.pad.zeroize();
        self.conflict_remote_envelope = None;
        self.conflict_remote_modified_time = None;
    }
}

impl Drop for VaultSession {
    fn drop(&mut self) {
        self.lock();
    }
}

pub fn normalize_idle_timeout(minutes: u32) -> u32 {
    match minutes {
        1 | 3 | 5 | 10 => minutes,
        _ => DEFAULT_IDLE_LOCK_MINUTES,
    }
}

pub fn mask_hint(text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return "—".to_owned();
    }
    if let Some((local, domain)) = trimmed.split_once('@') {
        let chars: Vec<char> = local.chars().collect();
        let masked_local = if chars.len() <= 1 {
            "*".to_owned()
        } else {
            format!("{}***", chars[0])
        };
        return format!("{masked_local}@{domain}");
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        let stripped = trimmed
            .trim_start_matches("https://")
            .trim_start_matches("http://");
        return stripped
            .split('/')
            .next()
            .unwrap_or(stripped)
            .chars()
            .take(36)
            .collect();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 3 {
        return format!("{}**", chars[0]);
    }
    if chars.len() <= 8 {
        return format!("{}***{}", chars[0], chars[chars.len() - 1]);
    }
    let head: String = chars.iter().take(2).collect();
    let tail: String = chars.iter().skip(chars.len() - 3).collect();
    format!("{head}***{tail}")
}

pub fn derive_key(password: &str, kdf: &VaultKdfParams) -> Result<MasterKey, String> {
    if kdf.alg != "argon2id" {
        return Err("不支持的密钥派生算法".into());
    }
    if kdf.m_cost_kib < 4096 || kdf.m_cost_kib > 524_288 {
        return Err("密码库 KDF 内存参数异常，已拒绝解密".into());
    }
    if kdf.t_cost == 0 || kdf.t_cost > 16 || kdf.p_cost == 0 || kdf.p_cost > 16 {
        return Err("密码库 KDF 迭代参数异常，已拒绝解密".into());
    }
    let salt = base64_decode(&kdf.salt_b64).map_err(|_| "密码库 Salt 编码无效")?;
    if salt.len() < 16 || salt.len() > 64 {
        return Err("密码库 Salt 长度无效".into());
    }
    let params = Params::new(kdf.m_cost_kib, kdf.t_cost, kdf.p_cost, Some(32))
        .map_err(|_| "初始化 Argon2id 参数失败")?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut out = [0u8; 32];
    argon2
        .hash_password_into(password.as_bytes(), &salt, &mut out)
        .map_err(|_| "Argon2id 密钥派生失败")?;
    Ok(MasterKey(out))
}

pub fn encrypt_payload(
    key: &MasterKey,
    kdf: &VaultKdfParams,
    payload: &VaultPayload,
    nonce_bytes: [u8; 12],
    pad_hex: String,
) -> Result<VaultEnvelope, String> {
    let mut padded = payload.clone();
    padded.schema = 1;
    padded.pad = pad_hex;
    let mut plaintext = serde_json::to_vec(&padded).map_err(|_| "序列化密码库载荷失败")?;

    let envelope_header = VaultEnvelope {
        format: VAULT_FORMAT.to_owned(),
        version: VAULT_VERSION,
        kdf: kdf.clone(),
        cipher: VaultCipherParams {
            alg: "aes-256-gcm".to_owned(),
            nonce_b64: base64_encode(&nonce_bytes),
        },
        ciphertext_b64: String::new(),
    };
    let aad = envelope_header.header_aad();
    let cipher = Aes256Gcm::new_from_slice(&key.0).map_err(|_| "初始化 AES-256-GCM 失败")?;
    let nonce = Nonce::from_slice(&nonce_bytes);
    let encrypted = cipher
        .encrypt(
            nonce,
            Payload {
                msg: &plaintext,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "加密密码库失败")?;
    plaintext.zeroize();

    Ok(VaultEnvelope {
        ciphertext_b64: base64_encode(&encrypted),
        ..envelope_header
    })
}

pub fn decrypt_envelope(
    password: &str,
    envelope: &VaultEnvelope,
) -> Result<(MasterKey, VaultPayload), String> {
    if envelope.format != VAULT_FORMAT || envelope.version != VAULT_VERSION {
        return Err("不是受支持的 JARVIS 加密密码库格式".into());
    }
    if envelope.cipher.alg != "aes-256-gcm" {
        return Err("不支持的密码库加密算法".into());
    }
    let nonce_bytes = base64_decode(&envelope.cipher.nonce_b64).map_err(|_| "密码库 Nonce 无效")?;
    if nonce_bytes.len() != 12 {
        return Err("密码库 Nonce 长度无效".into());
    }
    let ciphertext = base64_decode(&envelope.ciphertext_b64).map_err(|_| "密码库密文损坏")?;
    let key = derive_key(password, &envelope.kdf)?;
    let cipher = Aes256Gcm::new_from_slice(&key.0).map_err(|_| "初始化 AES-256-GCM 失败")?;
    let aad = envelope.header_aad();
    let mut plaintext = cipher
        .decrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &ciphertext,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "主密码错误或密文已被篡改")?;
    let payload: VaultPayload = serde_json::from_slice(&plaintext).map_err(|_| {
        plaintext.zeroize();
        "密码库内部数据损坏".to_owned()
    })?;
    plaintext.zeroize();
    Ok((key, payload))
}

pub fn rekey_payload(
    new_password: &str,
    payload: &VaultPayload,
    kdf: VaultKdfParams,
    nonce_bytes: [u8; 12],
    pad_hex: String,
) -> Result<(MasterKey, VaultEnvelope), String> {
    if new_password.chars().count() < 6 {
        return Err("主密码长度至少需要 6 个字符".into());
    }
    let key = derive_key(new_password, &kdf)?;
    let envelope = encrypt_payload(&key, &kdf, payload, nonce_bytes, pad_hex)?;
    Ok((key, envelope))
}

pub fn merge_vault_entries(local: &[VaultEntry], remote: &[VaultEntry]) -> Vec<VaultEntry> {
    let mut map: BTreeMap<String, VaultEntry> = BTreeMap::new();
    for item in remote {
        map.insert(item.id.clone(), item.clone());
    }
    for item in local {
        match map.get(&item.id) {
            Some(existing) if existing.updated_at > item.updated_at => {}
            _ => {
                map.insert(item.id.clone(), item.clone());
            }
        }
    }
    let mut merged: Vec<VaultEntry> = map.into_values().collect();
    merged.sort_by(|a, b| {
        b.favorite
            .cmp(&a.favorite)
            .then_with(|| b.updated_at.cmp(&a.updated_at))
            .then_with(|| a.title.cmp(&b.title))
    });
    merged
}

pub fn save_encrypted_snapshot(
    dir: &Path,
    envelope_bytes: &[u8],
    timestamp_ms: u128,
    max_keep: usize,
) -> Result<usize, String> {
    fs::create_dir_all(dir).map_err(|_| "无法创建密码库快照目录")?;
    let name = format!("vault-{timestamp_ms:020}.jcv.bak");
    let target = dir.join(name);
    fs::write(&target, envelope_bytes).map_err(|_| "写入本地加密快照失败")?;

    let mut files: Vec<PathBuf> = fs::read_dir(dir)
        .map_err(|_| "读取密码库快照目录失败")?
        .filter_map(|e| e.ok().map(|entry| entry.path()))
        .filter(|path| {
            path.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("vault-") && n.ends_with(".jcv.bak"))
        })
        .collect();
    files.sort();
    while files.len() > max_keep {
        if let Some(oldest) = files.first().cloned() {
            let _ = fs::remove_file(oldest);
            files.remove(0);
        }
    }
    Ok(files.len())
}

#[allow(dead_code)]
pub fn load_latest_snapshot(dir: &Path) -> Result<Option<Vec<u8>>, String> {
    let entries = match fs::read_dir(dir) {
        Ok(list) => list,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("读取密码库快照目录失败".into()),
    };
    let mut files: Vec<PathBuf> = entries
        .filter_map(|e| e.ok().map(|entry| entry.path()))
        .filter(|path| {
            path.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("vault-") && n.ends_with(".jcv.bak"))
        })
        .collect();
    files.sort();
    let Some(latest) = files.pop() else {
        return Ok(None);
    };
    fs::read(latest)
        .map(Some)
        .map_err(|_| "读取最新加密快照失败".into())
}

pub fn make_pad_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let mut i = 0;
    while i < input.len() {
        let b0 = input[i];
        let b1 = if i + 1 < input.len() { input[i + 1] } else { 0 };
        let b2 = if i + 2 < input.len() { input[i + 2] } else { 0 };
        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        out.push(if i + 1 < input.len() {
            TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char
        } else {
            '='
        });
        out.push(if i + 2 < input.len() {
            TABLE[(b2 & 0x3f) as usize] as char
        } else {
            '='
        });
        i += 3;
    }
    out
}

pub fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    fn val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let clean: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if !clean.len().is_multiple_of(4) {
        return Err("base64 长度无效".into());
    }
    let mut out = Vec::with_capacity((clean.len() / 4) * 3);
    for chunk in clean.chunks_exact(4) {
        let c0 = val(chunk[0]).ok_or("base64 字符无效")?;
        let c1 = val(chunk[1]).ok_or("base64 字符无效")?;
        out.push((c0 << 2) | (c1 >> 4));
        if chunk[2] != b'=' {
            let c2 = val(chunk[2]).ok_or("base64 字符无效")?;
            out.push((c1 << 4) | (c2 >> 2));
            if chunk[3] != b'=' {
                let c3 = val(chunk[3]).ok_or("base64 字符无效")?;
                out.push((c2 << 6) | c3);
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_kdf(salt_byte: u8) -> VaultKdfParams {
        VaultKdfParams {
            alg: "argon2id".to_owned(),
            m_cost_kib: 4096,
            t_cost: 1,
            p_cost: 1,
            salt_b64: base64_encode(&[salt_byte; 32]),
        }
    }

    fn sample_entry(id: &str, title: &str, password: &str, updated_at: u64) -> VaultEntry {
        VaultEntry {
            id: id.to_owned(),
            kind: VaultEntryKind::Website,
            title: title.to_owned(),
            url: "https://example.com".to_owned(),
            username: "commander@gmail.com".to_owned(),
            password: password.to_owned(),
            contact: String::new(),
            base_url: String::new(),
            host: String::new(),
            port: String::new(),
            notes: "secret memo".to_owned(),
            tags: vec!["work".to_owned()],
            favorite: true,
            custom_fields: vec![VaultCustomField {
                label: "PIN".to_owned(),
                value: "9527".to_owned(),
                secret: true,
            }],
            created_at: 100,
            updated_at,
        }
    }

    #[test]
    fn encrypt_decrypt_roundtrip_and_wrong_password_rejected() {
        let kdf = test_kdf(7);
        let key = derive_key("master-pass-123", &kdf).expect("derive");
        let mut payload = VaultPayload::new(1000);
        payload
            .entries
            .push(sample_entry("e1", "Example", "S3cr3t!Pass", 1000));

        let env =
            encrypt_payload(&key, &kdf, &payload, [3u8; 12], "abcd".repeat(16)).expect("encrypt");
        assert_eq!(env.format, VAULT_FORMAT);
        assert_eq!(env.version, VAULT_VERSION);
        assert!(!env.ciphertext_b64.contains("S3cr3t!Pass"));

        let (_dk, dec) = decrypt_envelope("master-pass-123", &env).expect("decrypt");
        assert_eq!(dec.entries.len(), 1);
        assert_eq!(dec.entries[0].password, "S3cr3t!Pass");

        assert!(decrypt_envelope("wrong-password", &env).is_err());
    }

    #[test]
    fn header_aad_and_ciphertext_tampering_rejected() {
        let kdf = test_kdf(9);
        let key = derive_key("good-pass", &kdf).expect("derive");
        let mut payload = VaultPayload::new(1000);
        payload
            .entries
            .push(sample_entry("e1", "Site", "pw!", 1000));
        let env =
            encrypt_payload(&key, &kdf, &payload, [5u8; 12], "deadbeef".to_owned()).expect("enc");

        let mut tampered_header = env.clone();
        tampered_header.kdf.m_cost_kib = 8192;
        assert!(decrypt_envelope("good-pass", &tampered_header).is_err());

        let mut ct = base64_decode(&env.ciphertext_b64).expect("decode ct");
        ct[0] ^= 0x55;
        let mut tampered_ct = env;
        tampered_ct.ciphertext_b64 = base64_encode(&ct);
        assert!(decrypt_envelope("good-pass", &tampered_ct).is_err());
    }

    #[test]
    fn rekey_changes_salt_nonce_and_password() {
        let kdf1 = test_kdf(1);
        let mut payload = VaultPayload::new(10);
        payload
            .entries
            .push(sample_entry("e1", "API", "sk-123456", 10));
        let kdf2 = test_kdf(2);
        let (_k2, env2) = rekey_payload(
            "new-strong-pass",
            &payload,
            kdf2,
            [8u8; 12],
            "ff00".to_owned(),
        )
        .expect("rekey");
        assert_ne!(kdf1.salt_b64, env2.kdf.salt_b64);
        let (_k, dec) = decrypt_envelope("new-strong-pass", &env2).expect("decrypt new");
        assert_eq!(dec.entries[0].password, "sk-123456");
    }

    #[test]
    fn summary_masks_account_and_omits_secrets() {
        let entry = sample_entry("e1", "Mail", "UltraSecret99!", 200);
        let summary = entry.to_summary();
        let json = serde_json::to_string(&summary).expect("serialize");
        assert!(!json.contains("UltraSecret99!"));
        assert!(!json.contains("9527"));
        assert_eq!(summary.subtitle_masked, "c***@gmail.com");
    }

    #[test]
    fn merge_vault_entries_keeps_unique_and_newest() {
        let local = vec![
            sample_entry("a", "A-local", "pw-new", 200),
            sample_entry("b", "B-only-local", "pw-b", 150),
        ];
        let remote = vec![
            sample_entry("a", "A-remote", "pw-old", 100),
            sample_entry("c", "C-only-remote", "pw-c", 300),
        ];
        let merged = merge_vault_entries(&local, &remote);
        assert_eq!(merged.len(), 3);
        let a = merged.iter().find(|e| e.id == "a").unwrap();
        assert_eq!(a.password, "pw-new");
    }

    #[test]
    fn snapshot_rotation_keeps_latest_five() {
        let dir =
            std::env::temp_dir().join(format!("jarvis-vault-snap-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        for ts in 1..=7u128 {
            let count = save_encrypted_snapshot(&dir, format!("v{ts}").as_bytes(), ts, 5)
                .expect("save snapshot");
            assert!(count <= 5);
        }
        let latest = load_latest_snapshot(&dir)
            .expect("load latest")
            .expect("exists");
        assert_eq!(latest, b"v7");
        let _ = fs::remove_dir_all(&dir);
    }
}
