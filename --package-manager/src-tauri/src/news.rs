use flate2::read::MultiGzDecoder;
use quick_xml::{Reader, XmlVersion, escape::resolve_predefined_entity, events::Event};
use serde::Serialize;
use std::io::Read;
use tauri::Url;

const MAX_FEED_BYTES: usize = 4 * 1024 * 1024;

pub(crate) fn decode_feed(data: Vec<u8>) -> Result<String, String> {
    // Some servers send gzip even without a usable Content-Encoding header.
    // Inspect the actual bytes and bound both the download and inflated XML.
    let bytes = if data.starts_with(&[0x1f, 0x8b]) {
        let mut xml = Vec::new();
        MultiGzDecoder::new(data.as_slice())
            .take(MAX_FEED_BYTES as u64 + 1)
            .read_to_end(&mut xml)
            .map_err(|_| "响应 gzip 数据损坏或不完整")?;
        xml
    } else {
        data
    };
    if bytes.len() > MAX_FEED_BYTES {
        return Err("响应内容超过 4 MB".into());
    }
    String::from_utf8(bytes).map_err(|_| "响应不是有效 UTF-8 文本".into())
}

#[derive(Default, Serialize)]
pub(crate) struct Story {
    title: String,
    link: String,
    date: String,
}

fn web_link(base: &Url, link: &str) -> Option<String> {
    if link.trim().is_empty() {
        return None;
    }
    let url = base.join(link.trim()).ok()?;
    (matches!(url.scheme(), "https" | "http")
        && url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.as_str().len() <= 4096)
        .then(|| url.to_string())
}

// Read only direct children of RSS items and Atom entries. Never render
// descriptions or interpret embedded HTML as part of the HUD.
fn parse_feed(base: &Url, xml: &str) -> Result<Vec<Story>, String> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().expand_empty_elements = true;
    let mut stories = Vec::new();
    let mut entry = Story::default();
    let mut depth = 0usize;
    let mut field = String::new();
    let mut text = String::new();
    loop {
        match reader.read_event().map_err(|_| "订阅内容不是有效 XML")? {
            Event::DocType(_) => return Err("不支持带 DTD 的订阅".into()),
            Event::Start(tag) => {
                let name = tag.local_name().into_inner();
                if depth == 0 {
                    if matches!(name, "entry" | "item") {
                        depth = 1;
                    }
                    continue;
                }
                depth += 1;
                if depth != 2 {
                    continue;
                }
                field.clear();
                text.clear();
                if matches!(
                    name,
                    "title" | "link" | "pubDate" | "published" | "updated" | "date"
                ) {
                    field.push_str(name);
                }
                if name == "link" {
                    let mut alternate = true;
                    let mut href = String::new();
                    for attr in tag.attributes().flatten() {
                        match attr.key.into_inner() {
                            "href" => {
                                if let Ok(value) = attr.normalized_value(XmlVersion::Implicit1_0) {
                                    href = value.into_owned();
                                }
                            }
                            "rel" => alternate = attr.value.as_ref() == "alternate",
                            _ => {}
                        }
                    }
                    if alternate && !href.is_empty() {
                        entry.link = href;
                    }
                }
            }
            Event::Text(value) if depth == 2 && !field.is_empty() => text.push_str(&value),
            Event::CData(value) if depth == 2 && !field.is_empty() => text.push_str(&value),
            Event::GeneralRef(value) if depth == 2 && !field.is_empty() => {
                if let Ok(Some(ch)) = value.resolve_char_ref() {
                    text.push(ch);
                } else if let Some(s) = resolve_predefined_entity(&value) {
                    text.push_str(s);
                }
            }
            Event::End(_) if depth > 0 => {
                if depth == 2 {
                    match field.as_str() {
                        "title" => {
                            entry.title = text
                                .split_whitespace()
                                .collect::<Vec<_>>()
                                .join(" ")
                                .chars()
                                .take(300)
                                .collect()
                        }
                        "link" if !text.trim().is_empty() => entry.link = text.trim().into(),
                        "published" | "pubDate" | "date" => {
                            entry.date = text.trim().chars().take(100).collect()
                        }
                        "updated" if entry.date.is_empty() => {
                            entry.date = text.trim().chars().take(100).collect()
                        }
                        _ => {}
                    }
                }
                depth -= 1;
                if depth == 0 {
                    let mut item = std::mem::take(&mut entry);
                    if !item.title.is_empty()
                        && let Some(link) = web_link(base, &item.link)
                    {
                        item.link = link;
                        stories.push(item);
                        if stories.len() >= 100 {
                            break;
                        }
                    }
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    if stories.is_empty() || depth != 0 {
        return Err("未找到有效的 RSS 或 Atom 文章".into());
    }
    Ok(stories)
}

#[cfg(target_os = "windows")]
pub(crate) fn download_text(endpoint: &Url) -> Result<String, String> {
    let mut data = Vec::new();
    crate::http::exchange(endpoint, None, |chunk| {
        if data.len() + chunk.len() > MAX_FEED_BYTES {
            return Err("响应内容超过 4 MB".into());
        }
        data.extend_from_slice(chunk);
        Ok(false)
    })?;
    decode_feed(data)
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn fetch_news(
    window: tauri::WebviewWindow,
    url: String,
) -> Result<Vec<Story>, String> {
    crate::desktop::ensure_main_window(&window)?;
    let endpoint = Url::parse(&url).map_err(|_| "订阅地址无效")?;
    if endpoint.scheme() != "https"
        || !endpoint.username().is_empty()
        || endpoint.password().is_some()
        || endpoint.fragment().is_some()
        || url.len() > 2048
    {
        return Err("请使用不含账号密码的 HTTPS 订阅地址".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let xml = download_text(&endpoint)?;
        parse_feed(&endpoint, &xml)
    })
    .await
    .map_err(|_| "订阅请求失败")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compression, write::GzEncoder};
    use std::io::Write;

    fn gzip(bytes: &[u8]) -> Vec<u8> {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(bytes).unwrap();
        encoder.finish().unwrap()
    }

    #[test]
    fn gzip_and_plain_feeds_have_the_same_chinese_title() {
        let url = Url::parse("https://deepmind.google/blog/rss.xml").unwrap();
        let xml = r#"<?xml version="1.0" encoding="utf-8"?><rss><channel><item><title>DeepMind 研究</title><link>/post</link></item></channel></rss>"#;
        for data in [gzip(xml.as_bytes()), xml.as_bytes().to_vec()] {
            let decoded = decode_feed(data).unwrap();
            assert_eq!(
                parse_feed(&url, &decoded).unwrap()[0].title,
                "DeepMind 研究"
            );
        }
    }

    #[test]
    fn reject_corrupt_or_oversized_gzip() {
        assert!(
            decode_feed(vec![0x1f, 0x8b, 0])
                .unwrap_err()
                .contains("gzip")
        );
        let oversized = gzip(&vec![b'x'; MAX_FEED_BYTES + 1]);
        assert!(decode_feed(oversized).unwrap_err().contains("4 MB"));
    }

    #[test]
    fn rss_text_links_and_dates() {
        let base = Url::parse("https://example.org/rss").unwrap();
        let feed = r#"<rss><channel><item><title>AI &amp; &#x4E2D; <![CDATA[<code>]]></title><link>/one?a=1&amp;b=2</link><pubDate>today</pubDate></item>
        <item><title>unsafe</title><link>javascript:alert(1)</link></item></channel></rss>"#;
        let items = parse_feed(&base, feed).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].title, "AI & 中 <code>");
        assert_eq!(items[0].link, "https://example.org/one?a=1&b=2");
        assert_eq!(items[0].date, "today");
    }
    #[test]
    fn atom_uses_alternate_and_rejects_invalid_feeds() {
        let base = Url::parse("https://example.org/feed").unwrap();
        let feed = r#"<feed><entry><title>模型</title><published>first</published><updated>last</updated><link href="/post"/><link rel="self" href="/feed"/><content><title>ignore</title></content></entry></feed>"#;
        let items = parse_feed(&base, feed).unwrap();
        assert_eq!(items[0].title, "模型");
        assert_eq!(items[0].date, "first");
        assert_eq!(items[0].link, "https://example.org/post");
        for xml in [
            "<html/>",
            "<!DOCTYPE foo><rss/>",
            "<item><title>broken</item>",
        ] {
            assert!(parse_feed(&base, xml).is_err());
        }
    }
}
