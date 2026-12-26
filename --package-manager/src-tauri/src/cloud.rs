use serde::{Deserialize, Serialize};
use zeroize::Zeroize;

#[cfg(any(target_os = "windows", test))]
pub(crate) mod clipboard;
#[cfg(target_os = "windows")]
pub(crate) mod drive_ops;
#[cfg(target_os = "windows")]
pub(crate) mod native;
pub mod notes_cache;
pub mod vault_crypto;

pub const WORKSPACE_ROOT_NAME: &str = "JARVIS_CloudVault";
pub const FOLDER_FILES_NAME: &str = "Files";
pub const FOLDER_NOTES_NAME: &str = "Notes";
pub const FOLDER_VAULT_NAME: &str = "Vault";
pub const OAUTH_CALLBACK_PATH: &str = "/oauth/callback";
pub const GOOGLE_OAUTH_SCOPES: &str = "https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/userinfo.email";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OAuthCredentialSource {
    Builtin,
    Custom,
    Unconfigured,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudWorkspaceFolders {
    pub root_name: String,
    pub root_id: String,
    pub files_id: String,
    pub notes_id: String,
    pub vault_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveFileItem {
    pub id: String,
    pub name: String,
    pub mime_type: String,
    pub is_folder: bool,
    pub size: u64,
    pub modified_time: Option<String>,
    pub parents: Vec<String>,
    pub web_view_link: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudFilesListing {
    pub current_folder_id: String,
    pub files_root_id: String,
    pub items: Vec<DriveFileItem>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudStatus {
    pub connected: bool,
    pub credential_source: OAuthCredentialSource,
    pub has_builtin_oauth: bool,
    pub custom_client_id_masked: Option<String>,
    pub account_email: Option<String>,
    pub account_name: Option<String>,
    pub workspace_ready: bool,
    pub workspace_name: String,
    pub folder_names: Vec<String>,
    pub last_verified_at: Option<u64>,
}

impl CloudStatus {
    #[allow(dead_code)]
    pub fn unconfigured(has_builtin_oauth: bool) -> Self {
        Self {
            connected: false,
            credential_source: if has_builtin_oauth {
                OAuthCredentialSource::Builtin
            } else {
                OAuthCredentialSource::Unconfigured
            },
            has_builtin_oauth,
            custom_client_id_masked: None,
            account_email: None,
            account_name: None,
            workspace_ready: false,
            workspace_name: WORKSPACE_ROOT_NAME.to_owned(),
            folder_names: vec![
                FOLDER_FILES_NAME.to_owned(),
                FOLDER_NOTES_NAME.to_owned(),
                FOLDER_VAULT_NAME.to_owned(),
            ],
            last_verified_at: None,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomOAuthInput {
    pub raw_json: Option<String>,
    pub client_id: Option<String>,
    pub client_secret: Option<String>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct OAuthClientCredentials {
    pub client_id: String,
    pub client_secret: String,
}

impl std::fmt::Debug for OAuthClientCredentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OAuthClientCredentials")
            .field("client_id", &mask_client_id(&self.client_id))
            .field("client_secret", &"[REDACTED]")
            .finish()
    }
}

impl Drop for OAuthClientCredentials {
    fn drop(&mut self) {
        self.client_id.zeroize();
        self.client_secret.zeroize();
    }
}

#[derive(Deserialize)]
struct GoogleCredentialsWrapper {
    installed: Option<GoogleInstalledClient>,
    web: Option<serde_json::Value>,
}

#[derive(Deserialize)]
struct GoogleInstalledClient {
    client_id: Option<String>,
    client_secret: Option<String>,
}

pub fn parse_google_credentials_json(raw: &str) -> Result<OAuthClientCredentials, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("请粘贴或选择 Google OAuth credentials.json 内容".into());
    }
    let wrapper: GoogleCredentialsWrapper = serde_json::from_str(trimmed)
        .map_err(|_| "JSON 格式无效，请确认上传的是 Google Cloud 下载的 credentials.json")?;
    let Some(installed) = wrapper.installed else {
        if wrapper.web.is_some() {
            return Err(
                "检测到 Web 应用凭据，请改用「桌面应用（Desktop app）」类型的 OAuth 客户端 JSON"
                    .into(),
            );
        }
        return Err("缺少 installed 字段，请确认是「桌面应用」类型的 credentials.json".into());
    };
    let client_id = installed.client_id.unwrap_or_default().trim().to_owned();
    let client_secret = installed
        .client_secret
        .unwrap_or_default()
        .trim()
        .to_owned();
    validate_oauth_client_pair(&client_id, &client_secret)
}

pub fn validate_oauth_client_pair(
    client_id: &str,
    client_secret: &str,
) -> Result<OAuthClientCredentials, String> {
    let id = client_id.trim();
    let secret = client_secret.trim();
    if id.is_empty() {
        return Err("请填写 Google OAuth Client ID".into());
    }
    if id.len() > 256 || !id.ends_with(".apps.googleusercontent.com") {
        return Err("Client ID 格式无效，通常以 .apps.googleusercontent.com 结尾".into());
    }
    if secret.is_empty() {
        return Err("请填写 Google OAuth Client Secret".into());
    }
    if secret.len() > 256 || secret.chars().any(char::is_whitespace) {
        return Err("Client Secret 格式无效，不应包含空白字符".into());
    }
    Ok(OAuthClientCredentials {
        client_id: id.to_owned(),
        client_secret: secret.to_owned(),
    })
}

pub fn resolve_custom_oauth_input(
    input: &CustomOAuthInput,
) -> Result<OAuthClientCredentials, String> {
    if let Some(raw) = input.raw_json.as_deref()
        && !raw.trim().is_empty()
    {
        return parse_google_credentials_json(raw);
    }
    validate_oauth_client_pair(
        input.client_id.as_deref().unwrap_or_default(),
        input.client_secret.as_deref().unwrap_or_default(),
    )
}

pub fn mask_client_id(id: &str) -> String {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let suffix = ".apps.googleusercontent.com";
    if let Some(prefix) = trimmed.strip_suffix(suffix) {
        let chars: Vec<char> = prefix.chars().collect();
        if chars.len() <= 8 {
            return format!("{}…{suffix}", chars.iter().take(4).collect::<String>());
        }
        let head: String = chars.iter().take(6).collect();
        let tail: String = chars.iter().skip(chars.len() - 4).collect();
        return format!("{head}…{tail}{suffix}");
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 10 {
        return format!("{}…", chars.iter().take(4).collect::<String>());
    }
    let head: String = chars.iter().take(6).collect();
    let tail: String = chars.iter().skip(chars.len() - 4).collect();
    format!("{head}…{tail}")
}

/// Percent-encode a string following RFC 3986 unreserved characters.
pub fn percent_encode_query_component(value: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(value.len());
    for &b in value.as_bytes() {
        let unreserved = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
        if unreserved {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
    }
    out
}

pub fn percent_decode_query_component(value: &str) -> Result<String, String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' => {
                if i + 2 >= bytes.len() {
                    return Err("回调参数编码无效".into());
                }
                let hi = hex_digit(bytes[i + 1]).ok_or("回调参数编码无效")?;
                let lo = hex_digit(bytes[i + 2]).ok_or("回调参数编码无效")?;
                out.push((hi << 4) | lo);
                i += 3;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).map_err(|_| "回调参数不是有效 UTF-8".into())
}

fn hex_digit(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Standard FIPS 180-4 SHA-256 (zero external dependencies, used for PKCE S256).
pub fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity((data.len() + 9).div_ceil(64) * 64);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (i, word) in chunk.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut digest = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        digest[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    digest
}

pub fn base64url_no_pad(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    let mut i = 0;
    while i < bytes.len() {
        let b0 = bytes[i];
        let b1 = if i + 1 < bytes.len() { bytes[i + 1] } else { 0 };
        let b2 = if i + 2 < bytes.len() { bytes[i + 2] } else { 0 };

        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if i + 1 < bytes.len() {
            out.push(TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        }
        if i + 2 < bytes.len() {
            out.push(TABLE[(b2 & 0x3f) as usize] as char);
        }
        i += 3;
    }
    out
}

pub fn pkce_code_challenge(verifier: &str) -> String {
    base64url_no_pad(&sha256(verifier.as_bytes()))
}

pub fn build_google_auth_url(
    client_id: &str,
    redirect_uri: &str,
    state: &str,
    code_challenge: &str,
) -> String {
    format!(
        "https://accounts.google.com/o/oauth2/v2/auth?client_id={}&redirect_uri={}&response_type=code&scope={}&access_type=offline&prompt=consent&code_challenge={}&code_challenge_method=S256&state={}",
        percent_encode_query_component(client_id),
        percent_encode_query_component(redirect_uri),
        percent_encode_query_component(GOOGLE_OAUTH_SCOPES),
        percent_encode_query_component(code_challenge),
        percent_encode_query_component(state),
    )
}

pub fn parse_oauth_callback_request(
    http_request: &str,
    expected_state: &str,
) -> Result<String, String> {
    let request_line = http_request
        .lines()
        .next()
        .ok_or("未收到有效的浏览器回调请求")?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or_default();
    let target = parts.next().unwrap_or_default();
    if method != "GET" {
        return Err("回调请求方法无效".into());
    }
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    if path != OAUTH_CALLBACK_PATH {
        return Err("回调路径不匹配".into());
    }

    let mut code: Option<String> = None;
    let mut state: Option<String> = None;
    let mut error: Option<String> = None;
    for pair in query.split('&').filter(|p| !p.is_empty()) {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        let key = percent_decode_query_component(k)?;
        let val = percent_decode_query_component(v)?;
        match key.as_str() {
            "code" => code = Some(val),
            "state" => state = Some(val),
            "error" => error = Some(val),
            _ => {}
        }
    }

    if let Some(err) = error {
        if err == "access_denied" {
            return Err("你已取消 Google Drive 授权".into());
        }
        let safe_err: String = err
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
            .take(64)
            .collect();
        let label = if safe_err.is_empty() {
            "unknown_error"
        } else {
            safe_err.as_str()
        };
        return Err(format!("Google 授权未完成：{label}"));
    }

    let Some(actual_state) = state else {
        return Err("回调缺少 state 校验参数".into());
    };
    if actual_state != expected_state {
        return Err("回调 state 校验失败，已拒绝本次授权".into());
    }
    let auth_code = code.unwrap_or_default();
    if auth_code.is_empty() {
        return Err("回调缺少授权码".into());
    }
    Ok(auth_code)
}

pub fn escape_drive_query_literal(value: &str) -> String {
    let cleaned: String = value
        .chars()
        .filter(|c| !c.is_control())
        .take(128)
        .collect();
    cleaned.replace('\\', "\\\\").replace('\'', "\\'")
}

pub fn sanitize_drive_id(id: &str) -> Result<String, String> {
    let trimmed = id.trim();
    if trimmed.is_empty()
        || trimmed.len() > 160
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return Err("无效的云端文件 ID".into());
    }
    Ok(trimmed.to_owned())
}

pub fn ensure_item_parent_id(item: &mut DriveFileItem, fallback_parent_id: &str) {
    let has_valid_parent = item.parents.iter().any(|p| sanitize_drive_id(p).is_ok());
    if !has_valid_parent && let Ok(safe_parent) = sanitize_drive_id(fallback_parent_id) {
        item.parents = vec![safe_parent];
    }
}

#[allow(dead_code)]
pub fn drive_folder_url(folder_id: &str) -> Result<String, String> {
    let safe_id = sanitize_drive_id(folder_id)?;
    Ok(format!("https://drive.google.com/drive/folders/{safe_id}"))
}

fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

pub fn oauth_callback_html(success: bool, message: &str) -> String {
    let (badge, accent, title) = if success {
        ("已授权", "#2D8A5E", "Google Drive 已连接")
    } else {
        ("未完成", "#C47239", "授权未完成")
    };
    let safe_msg = escape_html(message);
    format!(
        r#"<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Trove 云匣 · 授权结果</title>
<style>
body{{margin:0;min-height:100vh;display:grid;place-items:center;background:#FAF6EF;color:#241F1A;font-family:"Microsoft YaHei UI","Segoe UI",sans-serif}}
.card{{width:min(440px,90vw);padding:32px;border-radius:16px;border:1px solid rgba(108,90,70,.22);background:#FFFDF9;box-shadow:0 18px 46px rgba(32,24,16,.12);text-align:center}}
.tag{{display:inline-block;padding:3px 12px;border-radius:999px;border:1px solid {accent};color:{accent};font-size:12px;font-weight:600;margin-bottom:14px}}
h1{{margin:0 0 10px;font-size:20px;font-weight:600;color:#241F1A}}
p{{margin:0;color:#70655A;font-size:14px;line-height:1.6}}
</style>
</head>
<body>
<div class="card">
<div class="tag">{badge}</div>
<h1>{title}</h1>
<p>{safe_msg}</p>
</div>
</body>
</html>"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn to_hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn sha256_matches_standard_vectors() {
        assert_eq!(
            to_hex(&sha256(b"")),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            to_hex(&sha256(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn pkce_challenge_matches_rfc7636_appendix_b() {
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        assert_eq!(
            pkce_code_challenge(verifier),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn parse_google_credentials_json_accepts_installed_desktop_client() {
        let raw = r#"{
            "installed": {
                "client_id": "  1234567890-abc.apps.googleusercontent.com  ",
                "client_secret": "  GOCSPX-secret_value  ",
                "auth_uri": "https://accounts.google.com/o/oauth2/auth"
            }
        }"#;
        let creds = parse_google_credentials_json(raw).expect("should parse installed json");
        assert_eq!(creds.client_id, "1234567890-abc.apps.googleusercontent.com");
        assert_eq!(creds.client_secret, "GOCSPX-secret_value");
    }

    #[test]
    fn parse_google_credentials_json_rejects_web_or_missing_fields() {
        assert!(
            parse_google_credentials_json(
                r#"{"web":{"client_id":"a.apps.googleusercontent.com","client_secret":"s"}}"#
            )
            .unwrap_err()
            .contains("桌面应用")
        );
        assert!(
            parse_google_credentials_json(
                r#"{"installed":{"client_id":"bad-id","client_secret":"s"}}"#
            )
            .unwrap_err()
            .contains("apps.googleusercontent.com")
        );
        assert!(
            parse_google_credentials_json(
                r#"{"installed":{"client_id":"123.apps.googleusercontent.com","client_secret":""}}"#
            )
            .unwrap_err()
            .contains("Client Secret")
        );
        assert!(parse_google_credentials_json("not json").is_err());
    }

    #[test]
    fn parse_oauth_callback_request_handles_success_and_errors() {
        let ok_req = "GET /oauth/callback?state=st_123&code=4%2F0AQ_test%2Bcode&scope=email HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n";
        assert_eq!(
            parse_oauth_callback_request(ok_req, "st_123").expect("valid callback"),
            "4/0AQ_test+code"
        );

        let mismatch = "GET /oauth/callback?state=wrong&code=abc HTTP/1.1\r\n";
        assert!(
            parse_oauth_callback_request(mismatch, "st_123")
                .unwrap_err()
                .contains("state")
        );

        let denied = "GET /oauth/callback?error=access_denied&state=st_123 HTTP/1.1\r\n";
        assert!(
            parse_oauth_callback_request(denied, "st_123")
                .unwrap_err()
                .contains("取消")
        );

        let bad_path = "GET /favicon.ico HTTP/1.1\r\n";
        assert!(parse_oauth_callback_request(bad_path, "st_123").is_err());
    }

    #[test]
    fn build_google_auth_url_contains_pkce_and_drive_scopes() {
        let url = build_google_auth_url(
            "123.apps.googleusercontent.com",
            "http://127.0.0.1:54321/oauth/callback",
            "state-abc",
            "challenge-xyz",
        );
        assert!(url.starts_with("https://accounts.google.com/o/oauth2/v2/auth?"));
        assert!(url.contains("code_challenge_method=S256"));
        assert!(url.contains("code_challenge=challenge-xyz"));
        assert!(url.contains("access_type=offline"));
        assert!(url.contains("drive.file"));
        assert!(url.contains("drive.readonly"));
        assert!(url.contains("userinfo.email"));
    }

    #[test]
    fn escape_and_mask_helpers_work() {
        assert_eq!(escape_drive_query_literal("a'b\\c"), "a\\'b\\\\c");
        assert_eq!(
            escape_drive_query_literal("a' or '1'='1\r\n\0"),
            "a\\' or \\'1\\'=\\'1"
        );
        let long_input = "x".repeat(200);
        assert_eq!(escape_drive_query_literal(&long_input).len(), 128);
        assert_eq!(
            mask_client_id("1234567890-abcdef.apps.googleusercontent.com"),
            "123456…cdef.apps.googleusercontent.com"
        );
        let creds = OAuthClientCredentials {
            client_id: "1234567890-abcdef.apps.googleusercontent.com".into(),
            client_secret: "GOCSPX-super-secret-value".into(),
        };
        let dbg = format!("{creds:?}");
        assert!(!dbg.contains("GOCSPX-super-secret-value"));
        assert!(dbg.contains("[REDACTED]"));

        let html = oauth_callback_html(false, "it's <bad> \"quote\"");
        assert!(html.contains("&#39;"));
        assert!(!html.contains("<bad>"));

        let long_err = "e".repeat(100);
        let req = format!("GET /oauth/callback?error={long_err}<script>&state=st_123 HTTP/1.1\r\n");
        let err = parse_oauth_callback_request(&req, "st_123").unwrap_err();
        assert!(!err.contains("<script>"));
        assert!(err.len() < 120);
    }

    #[test]
    fn sanitize_drive_id_and_folder_url_guard_against_invalid_ids() {
        assert_eq!(
            sanitize_drive_id("  1AbC_def-987  ").expect("valid id"),
            "1AbC_def-987"
        );
        assert!(sanitize_drive_id("").is_err());
        assert!(sanitize_drive_id("   ").is_err());
        assert!(sanitize_drive_id("../escape").is_err());
        assert!(sanitize_drive_id("id?foo=bar").is_err());
        assert!(sanitize_drive_id("id/sub").is_err());

        assert_eq!(
            drive_folder_url("1AbC_def-987").expect("folder url"),
            "https://drive.google.com/drive/folders/1AbC_def-987"
        );
        assert!(drive_folder_url("bad/id").is_err());
    }

    #[test]
    fn ensure_item_parent_id_backfills_missing_parent_and_serializes_listing() {
        let mut item = DriveFileItem {
            id: "file-1".into(),
            name: "01.pptx".into(),
            mime_type: "application/vnd.openxmlformats-officedocument.presentationml.presentation"
                .into(),
            is_folder: false,
            size: 1024,
            modified_time: Some("2026-12-24T08:36:00Z".into()),
            parents: vec![],
            web_view_link: Some("https://drive.google.com/file/d/file-1/view".into()),
        };
        ensure_item_parent_id(&mut item, "folder-root-files");
        assert_eq!(item.parents, vec!["folder-root-files"]);

        let mut nested = DriveFileItem {
            parents: vec!["folder-ppt-33".into()],
            ..item.clone()
        };
        ensure_item_parent_id(&mut nested, "folder-root-files");
        assert_eq!(nested.parents, vec!["folder-ppt-33"]);

        let listing = CloudFilesListing {
            current_folder_id: "folder-ppt-33".into(),
            files_root_id: "folder-root-files".into(),
            items: vec![nested],
        };
        let json = serde_json::to_value(&listing).expect("serialize listing");
        assert_eq!(json["currentFolderId"], "folder-ppt-33");
        assert_eq!(json["filesRootId"], "folder-root-files");
        assert_eq!(json["items"][0]["parents"][0], "folder-ppt-33");
    }
}
