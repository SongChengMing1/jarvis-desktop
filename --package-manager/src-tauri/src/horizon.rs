use serde::Serialize;
use serde_json::Value;
use tauri::Url;

pub(crate) mod openalex;
pub(crate) mod verify;
pub(crate) mod wikidata;

fn entity_id(id: &str, prefix: char) -> bool {
    id.strip_prefix(prefix)
        .is_some_and(|n| (1..=15).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_digit()))
}

const LIMIT: usize = 10;

fn endpoint(keyword: &str, offset: u32) -> Result<Url, String> {
    if !(2..=6).contains(&keyword.chars().count())
        || !keyword.chars().all(|ch| ('一'..='龥').contains(&ch))
        || offset > 9990
    {
        return Err("无效的知识检索参数".into());
    }
    let mut url = Url::parse("https://zh.wikipedia.org/w/api.php").unwrap();
    url.query_pairs_mut().extend_pairs([
        ("action", "query"),
        ("format", "json"),
        ("formatversion", "2"),
        ("uselang", "zh-hans"),
        ("variant", "zh-hans"),
        ("generator", "search"),
        ("gsrsearch", &format!("intitle:{keyword}")),
        ("gsrnamespace", "0"),
        ("gsrlimit", &LIMIT.to_string()),
        ("gsroffset", &offset.to_string()),
        ("prop", "extracts|langlinks|pageprops|categories"),
        ("clshow", "!hidden"),
        ("cllimit", "500"),
        ("ppprop", "disambiguation"),
        ("lllang", "en"),
        ("lllimit", "50"),
        ("exintro", "1"),
        ("explaintext", "1"),
        ("exchars", "400"),
        ("exlimit", &LIMIT.to_string()),
    ]);
    Ok(url)
}

#[derive(Serialize)]
pub(crate) struct Article {
    page: u64,
    title: String,
    term: String,
    extract: String,
    categories: Vec<String>,
}

#[derive(Serialize)]
pub(crate) struct Batch {
    articles: Vec<Article>,
    next: u64,
}

fn article(page: &Value) -> Option<Article> {
    if page["ns"] != 0
        || page.get("missing").is_some()
        || page["pageprops"].get("disambiguation").is_some()
    {
        return None;
    }
    let id = page["pageid"].as_u64()?;
    let title = page["title"].as_str()?.trim();
    let extract = page["extract"]
        .as_str()?
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if id == 0 || title.is_empty() || extract.chars().count() < 20 {
        return None;
    }
    let term = page["langlinks"]
        .as_array()
        .and_then(|links| links.iter().find(|link| link["lang"] == "en"))
        .and_then(|link| link["title"].as_str())
        .unwrap_or_default();
    // Category namespaces are localized. Retain only names for offline classification.
    let categories = page["categories"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|category| category.get("hidden").is_none())
        .filter_map(|category| category["title"].as_str())
        .map(|title| title.split_once(':').map_or(title, |(_, name)| name).trim())
        .filter(|name| !name.is_empty() && name.chars().count() <= 64)
        .take(24)
        .map(str::to_owned)
        .collect();
    Some(Article {
        page: id,
        title: title.to_owned(),
        term: term.to_owned(),
        extract,
        categories,
    })
}

fn parse(body: &str) -> Result<Batch, String> {
    let json: Value = serde_json::from_str(body).map_err(|_| "维基百科响应格式异常")?;
    if json.get("error").is_some() {
        return Err("维基百科暂时无法提供条目".into());
    }
    let pages = json["query"]["pages"]
        .as_array()
        .ok_or("未获取到维基百科条目")?;
    let articles: Vec<_> = pages.iter().take(LIMIT).filter_map(article).collect();
    let next = json["continue"]["gsroffset"]
        .as_u64()
        .filter(|n| *n <= 9990)
        .unwrap_or(0);
    Ok(Batch { articles, next })
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn fetch_horizon(keyword: String, offset: u32) -> Result<Batch, String> {
    let url = endpoint(&keyword, offset)?;
    tauri::async_runtime::spawn_blocking(move || {
        let body = crate::news::download_text(&url)
            .map_err(|error| format!("中文维基百科连接失败：{error}"))?;
        parse(&body)
    })
    .await
    .map_err(|_| "知识同步任务失败")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn fixed_wiki_endpoint() {
        let url = endpoint("效应", 10).unwrap();
        assert_eq!(url.host_str(), Some("zh.wikipedia.org"));
        assert!(
            url.query_pairs()
                .any(|(k, v)| k == "gsrsearch" && v == "intitle:效应")
        );
        assert!(
            url.query_pairs()
                .any(|(k, v)| k == "prop" && v.contains("categories"))
        );
        assert!(
            url.query_pairs()
                .any(|(k, v)| k == "clshow" && v == "!hidden")
        );
        assert!(endpoint("效应&foo", 0).is_err());
        assert!(endpoint("效应", u32::MAX).is_err());
    }

    #[test]
    fn reads_visible_categories_without_requiring_them() {
        let mut page = json!({"pageid": 43, "ns": 0, "title":"测试",
            "extract":"这个测试样本的正文足够长，能够单独验证可选的分类数据。"});
        assert!(article(&page).unwrap().categories.is_empty());
        page["categories"] = json!([
            {"title":"Category:混沌理论"}, {"title":"分類:動力系統"},
            {"hidden":true, "title":"Category:维护"}, {}, {"title":"Category:"}
        ]);
        assert_eq!(article(&page).unwrap().categories, ["混沌理论", "動力系統"]);
    }

    #[test]
    fn parses_wiki_batch_and_skips_incomplete_entries() {
        let mut page = json!({"pageid": 42, "ns":0, "title":"蝴蝶效应",
            "extract":"初始状态的细微差异，\n可能在系统演化过程中逐渐放大。",
            "langlinks":[{"lang":"en","title":"Butterfly effect"}]});
        let valid = page.clone();
        page["pageprops"] = json!({"disambiguation":""});
        let body = json!({"continue":{"gsroffset":10},"query":{"pages":[
            page, valid, {"pageid":1,"ns":0,"title":"没有摘要"}, {"missing":true}
        ]}});
        let batch = parse(&body.to_string()).unwrap();
        assert_eq!(batch.next, 10);
        assert_eq!(batch.articles.len(), 1);
        assert_eq!(batch.articles[0].term, "Butterfly effect");
        assert!(!batch.articles[0].extract.contains('\n'));
        let empty = parse(r#"{"query":{"pages":[{}]},"continue":{"gsroffset":20}}"#).unwrap();
        assert!(empty.articles.is_empty());
        assert_eq!(empty.next, 20);
        for bad in [
            "<html>",
            "{}",
            r#"{"error":{"code":"ratelimited"}}"#,
            r#"{"query":{"pages":{}}}"#,
        ] {
            assert!(parse(bad).is_err());
        }
    }
}
