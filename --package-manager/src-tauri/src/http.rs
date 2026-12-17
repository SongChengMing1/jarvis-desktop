use std::{
    ffi::c_void,
    ptr::{null, null_mut},
    time::{Duration, Instant},
};
use tauri::Url;
use windows::{
    Win32::Networking::WinHttp::*,
    core::{PCWSTR, w},
};

struct Handle(*mut c_void);
impl Handle {
    fn new(raw: *mut c_void) -> Result<Self, String> {
        if raw.is_null() {
            Err("无法建立 HTTPS 连接".into())
        } else {
            Ok(Self(raw))
        }
    }
}
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe {
            let _ = WinHttpCloseHandle(self.0);
        }
    }
}

fn network_error(error: windows::core::Error) -> String {
    match error.code().0 as u32 & 0xffff {
        12002 => "请求超时，请重试",
        12007 => "无法解析服务地址",
        12175 => "HTTPS 证书校验失败",
        _ => "连接失败或已中断，请检查网络和 API 地址",
    }
    .into()
}

fn http_error(status: u32) -> String {
    let message = match status {
        300..=399 => "服务重定向已阻止，请填写最终的 HTTPS 地址",
        401 | 403 => "密钥无效或无访问权限",
        402 => "账户余额不足",
        400 | 404 | 422 => "请检查基础地址、模型 ID 和协议",
        429 => "请求过于频繁或额度不足",
        _ => "请求失败，请稍后重试",
    };
    format!("{message}（HTTP {status}）")
}

// Only AI POST requests carry a credential. Feed GET requests have a
// separate session and may follow HTTPS redirects without forwarding keys.
pub(crate) fn exchange(
    endpoint: &Url,
    post: Option<(&str, &str)>,
    receive: impl FnMut(&[u8]) -> Result<bool, String>,
) -> Result<(), String> {
    exchange_inner(endpoint, post, false, receive)
}

pub(crate) fn verified_get(
    endpoint: &Url,
    receive: impl FnMut(&[u8]) -> Result<bool, String>,
) -> Result<(), String> {
    exchange_inner(endpoint, None, true, receive)
}

fn exchange_inner(
    endpoint: &Url,
    post: Option<(&str, &str)>,
    strict: bool,
    mut receive: impl FnMut(&[u8]) -> Result<bool, String>,
) -> Result<(), String> {
    let (method, headers, body, timeout) = match post {
        Some((key, body)) => (
            w!("POST"),
            format!(
                "Content-Type: application/json\r\nAccept: text/event-stream\r\nAuthorization: Bearer {key}\r\n"
            ),
            body,
            60000,
        ),
        None if strict => (w!("GET"), "Accept: text/html, application/json\r\nAccept-Encoding: gzip\r\n".to_string(), "", 8000),
        None if matches!((endpoint.host_str(), endpoint.path()),
            (Some("zh.wikipedia.org" | "www.wikidata.org"), "/w/api.php") | (Some("api.openalex.org"), "/topics")) => (
            w!("GET"), "Accept: application/json\r\nAccept-Encoding: gzip\r\n".to_string(), "", 12000,
        ),
        None if endpoint.host_str() == Some("github.com") && endpoint.path().starts_with("/trending") => (w!("GET"), "Accept: text/html\r\nAccept-Language: en-US\r\nAccept-Encoding: gzip\r\n".to_string(), "", 12000),
        None => (
            w!("GET"),
            "Accept: application/rss+xml, application/atom+xml, application/xml, text/xml, */*\r\nAccept-Encoding: gzip\r\n"
                .to_string(),
            "",
            12000,
        ),
    };
    let headers: Vec<u16> = headers.encode_utf16().collect();
    let length = u32::try_from(body.len()).map_err(|_| "请求内容过长")?;
    let host: Vec<u16> = endpoint
        .host_str()
        .ok_or("缺少服务器地址")?
        .encode_utf16()
        .chain([0])
        .collect();
    let mut path = endpoint.path().to_owned();
    if let Some(query) = endpoint.query() {
        path.push('?');
        path.push_str(query);
    }
    let path: Vec<u16> = path.encode_utf16().chain([0]).collect();
    let start = Instant::now();

    let mut buffer = [0u8; 8192];
    // Synchronous WinHTTP runs on a blocking worker. The request, connection
    // and session handles drop in reverse order, including on cancellation.
    unsafe {
        let session = Handle::new(WinHttpOpen(
            w!("JARVIS/1"),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            PCWSTR::null(),
            PCWSTR::null(),
            0,
        ))?;
        WinHttpSetTimeouts(
            session.0,
            10000,
            timeout.min(15000),
            timeout.min(15000),
            timeout,
        )
        .map_err(network_error)?;
        let connection = Handle::new(WinHttpConnect(
            session.0,
            PCWSTR(host.as_ptr()),
            endpoint.port().unwrap_or(443),
            0,
        ))?;
        let req = Handle::new(WinHttpOpenRequest(
            connection.0,
            method,
            PCWSTR(path.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            null(),
            WINHTTP_FLAG_SECURE,
        ))?;
        WinHttpSetOption(
            Some(req.0),
            WINHTTP_OPTION_REDIRECT_POLICY,
            Some(
                &if strict || post.is_some() {
                    WINHTTP_OPTION_REDIRECT_POLICY_NEVER
                } else {
                    WINHTTP_OPTION_REDIRECT_POLICY_DISALLOW_HTTPS_TO_HTTP
                }
                .to_ne_bytes(),
            ),
        )
        .map_err(network_error)?;

        WinHttpSendRequest(
            req.0,
            Some(&headers),
            post.map(|_| body.as_ptr().cast()),
            length,
            length,
            0,
        )
        .map_err(network_error)?;
        WinHttpReceiveResponse(req.0, null_mut()).map_err(network_error)?;
        let mut status = 0u32;
        let mut size = size_of::<u32>() as u32;
        WinHttpQueryHeaders(
            req.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            PCWSTR::null(),
            Some((&raw mut status).cast()),
            &mut size,
            null_mut(),
        )
        .map_err(network_error)?;
        if !(200..300).contains(&status) {
            return Err(if post.is_some() {
                http_error(status)
            } else {
                format!("订阅请求失败（HTTP {status}）")
            });
        }
        loop {
            if start.elapsed() > Duration::from_secs(if post.is_some() { 300 } else { 25 }) {
                return Err("请求超时，请重试".into());
            }
            let mut count = 0;
            WinHttpReadData(
                req.0,
                buffer.as_mut_ptr().cast(),
                buffer.len() as u32,
                &mut count,
            )
            .map_err(network_error)?;
            if count == 0 {
                break;
            }

            if receive(&buffer[..count as usize])? {
                break;
            }
        }
    }
    Ok(())
}
