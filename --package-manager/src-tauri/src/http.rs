use flate2::read::MultiGzDecoder;
use std::{
    ffi::c_void,
    io::Read,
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

#[allow(dead_code)]
pub(crate) fn verified_get(
    endpoint: &Url,
    receive: impl FnMut(&[u8]) -> Result<bool, String>,
) -> Result<(), String> {
    exchange_inner(endpoint, None, true, receive)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum HttpGetErrorKind {
    Offline,
    Timeout,
    Tls,
    Parse,
}

#[derive(Clone, Debug)]
pub(crate) struct HttpGetError {
    pub(crate) kind: HttpGetErrorKind,
    pub(crate) message: String,
}

pub(crate) struct HttpGetOptions<'a> {
    pub(crate) user_agent: &'a str,
    pub(crate) extra_headers: &'a [(&'a str, &'a str)],
    pub(crate) max_bytes: usize,
    pub(crate) total_timeout: Duration,
}

pub(crate) struct HttpGetResponse {
    pub(crate) status: u32,
    pub(crate) body: Vec<u8>,
    pub(crate) etag: Option<String>,
    pub(crate) rate_limit_remaining: Option<u64>,
    pub(crate) rate_limit_reset: Option<u64>,
    pub(crate) retry_after: Option<u64>,
}

fn classify_winhttp_error(error: windows::core::Error) -> HttpGetError {
    let code = error.code().0 as u32 & 0xffff;
    match code {
        12002 => HttpGetError {
            kind: HttpGetErrorKind::Timeout,
            message: "检查更新超时，请稍后重试".into(),
        },
        12175 | 12037 | 12038 | 12044 | 12045 => HttpGetError {
            kind: HttpGetErrorKind::Tls,
            message: "安全连接校验失败，请检查系统时间或网络代理".into(),
        },
        _ => HttpGetError {
            kind: HttpGetErrorKind::Offline,
            message: "无法连接更新服务，请检查网络连接".into(),
        },
    }
}

unsafe fn query_custom_header(req: *mut c_void, name: &str) -> Option<String> {
    let name_wide: Vec<u16> = name.encode_utf16().chain([0]).collect();
    let mut size: u32 = 0;
    let _ = unsafe {
        WinHttpQueryHeaders(
            req,
            WINHTTP_QUERY_CUSTOM,
            PCWSTR(name_wide.as_ptr()),
            None,
            &mut size,
            null_mut(),
        )
    };
    if size == 0 || size > 8192 {
        return None;
    }
    let mut buf = vec![0u16; (size as usize).div_ceil(2)];
    unsafe {
        WinHttpQueryHeaders(
            req,
            WINHTTP_QUERY_CUSTOM,
            PCWSTR(name_wide.as_ptr()),
            Some(buf.as_mut_ptr().cast()),
            &mut size,
            null_mut(),
        )
        .ok()?;
    }
    let units = (size as usize / 2).min(buf.len());
    let slice = &buf[..units];
    let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
    let text = String::from_utf16_lossy(&slice[..end]).trim().to_owned();
    (!text.is_empty()).then_some(text)
}

pub(crate) fn get_with_metadata(
    endpoint: &Url,
    options: &HttpGetOptions<'_>,
) -> Result<HttpGetResponse, HttpGetError> {
    if endpoint.scheme() != "https" {
        return Err(HttpGetError {
            kind: HttpGetErrorKind::Tls,
            message: "仅允许通过 HTTPS 检查更新".into(),
        });
    }
    let host_str = endpoint.host_str().ok_or_else(|| HttpGetError {
        kind: HttpGetErrorKind::Offline,
        message: "缺少更新服务地址".into(),
    })?;
    let host: Vec<u16> = host_str.encode_utf16().chain([0]).collect();
    let mut path = endpoint.path().to_owned();
    if let Some(query) = endpoint.query() {
        path.push('?');
        path.push_str(query);
    }
    let path: Vec<u16> = path.encode_utf16().chain([0]).collect();
    let ua_wide: Vec<u16> = options.user_agent.encode_utf16().chain([0]).collect();

    let mut header_text = String::new();
    for (k, v) in options.extra_headers {
        if !k.contains(['\r', '\n']) && !v.contains(['\r', '\n']) {
            header_text.push_str(k);
            header_text.push_str(": ");
            header_text.push_str(v);
            header_text.push_str("\r\n");
        }
    }
    let headers_wide: Vec<u16> = header_text.encode_utf16().collect();
    let start = Instant::now();
    let mut buffer = [0u8; 8192];
    let mut raw_body = Vec::new();

    unsafe {
        let session = Handle::new(WinHttpOpen(
            PCWSTR(ua_wide.as_ptr()),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            PCWSTR::null(),
            PCWSTR::null(),
            0,
        ))
        .map_err(|msg| HttpGetError {
            kind: HttpGetErrorKind::Offline,
            message: msg,
        })?;
        WinHttpSetTimeouts(session.0, 5_000, 8_000, 8_000, 10_000)
            .map_err(classify_winhttp_error)?;
        let connection = Handle::new(WinHttpConnect(
            session.0,
            PCWSTR(host.as_ptr()),
            endpoint.port().unwrap_or(443),
            0,
        ))
        .map_err(|msg| HttpGetError {
            kind: HttpGetErrorKind::Offline,
            message: msg,
        })?;
        let req = Handle::new(WinHttpOpenRequest(
            connection.0,
            w!("GET"),
            PCWSTR(path.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            null(),
            WINHTTP_FLAG_SECURE,
        ))
        .map_err(|msg| HttpGetError {
            kind: HttpGetErrorKind::Offline,
            message: msg,
        })?;
        WinHttpSetOption(
            Some(req.0),
            WINHTTP_OPTION_REDIRECT_POLICY,
            Some(&WINHTTP_OPTION_REDIRECT_POLICY_NEVER.to_ne_bytes()),
        )
        .map_err(classify_winhttp_error)?;

        let header_slice = (!headers_wide.is_empty()).then_some(headers_wide.as_slice());
        WinHttpSendRequest(req.0, header_slice, None, 0, 0, 0).map_err(classify_winhttp_error)?;
        WinHttpReceiveResponse(req.0, null_mut()).map_err(classify_winhttp_error)?;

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
        .map_err(classify_winhttp_error)?;

        let etag = query_custom_header(req.0, "ETag");
        let content_encoding = query_custom_header(req.0, "Content-Encoding");
        let rate_limit_remaining =
            query_custom_header(req.0, "X-RateLimit-Remaining").and_then(|v| v.parse::<u64>().ok());
        let rate_limit_reset =
            query_custom_header(req.0, "X-RateLimit-Reset").and_then(|v| v.parse::<u64>().ok());
        let retry_after =
            query_custom_header(req.0, "Retry-After").and_then(|v| v.parse::<u64>().ok());

        if status != 304 {
            loop {
                if start.elapsed() > options.total_timeout {
                    return Err(HttpGetError {
                        kind: HttpGetErrorKind::Timeout,
                        message: "检查更新超时，请稍后重试".into(),
                    });
                }
                let mut count = 0u32;
                WinHttpReadData(
                    req.0,
                    buffer.as_mut_ptr().cast(),
                    buffer.len() as u32,
                    &mut count,
                )
                .map_err(classify_winhttp_error)?;
                if count == 0 {
                    break;
                }
                if raw_body.len().saturating_add(count as usize) > options.max_bytes {
                    return Err(HttpGetError {
                        kind: HttpGetErrorKind::Parse,
                        message: "更新服务响应体积超出安全限制".into(),
                    });
                }
                raw_body.extend_from_slice(&buffer[..count as usize]);
            }
        }

        let is_gzip = content_encoding
            .as_deref()
            .is_some_and(|enc| enc.to_ascii_lowercase().contains("gzip"));
        let body = if is_gzip && !raw_body.is_empty() {
            let mut decoder = MultiGzDecoder::new(raw_body.as_slice());
            let mut out = Vec::new();
            let mut limited = (&mut decoder).take(options.max_bytes as u64 + 1);
            limited.read_to_end(&mut out).map_err(|_| HttpGetError {
                kind: HttpGetErrorKind::Parse,
                message: "更新服务响应解压失败".into(),
            })?;
            if out.len() > options.max_bytes {
                return Err(HttpGetError {
                    kind: HttpGetErrorKind::Parse,
                    message: "更新服务响应解压体积超出安全限制".into(),
                });
            }
            out
        } else {
            raw_body
        };

        Ok(HttpGetResponse {
            status,
            body,
            etag,
            rate_limit_remaining,
            rate_limit_reset,
            retry_after,
        })
    }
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
