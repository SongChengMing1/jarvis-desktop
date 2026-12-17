use serde::Serialize;
use serde_json::Value;
use tauri::Url;

const PAGE_SIZE: u32 = 10;

#[derive(Serialize)]
pub(crate) struct Topic {
    id: String,
    title: String,
    description: String,
    field: String,
    subfield: String,
    keywords: Vec<String>,
}

#[derive(Serialize)]
pub(crate) struct Topics {
    topics: Vec<Topic>,
    next: u32,
}

fn endpoint(page: u32) -> Result<Url, String> {
    if !(1..=1000).contains(&page) {
        return Err("研究主题页码无效".into());
    }
    let mut url = Url::parse("https://api.openalex.org/topics").unwrap();
    url.query_pairs_mut().extend_pairs([
        ("page", page.to_string().as_str()),
        ("per_page", &PAGE_SIZE.to_string()),
        (
            "select",
            "id,display_name,description,field,subfield,keywords",
        ),
    ]);
    Ok(url)
}

fn text(value: &Value, limit: usize) -> Option<String> {
    let value = value
        .as_str()?
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    (!value.is_empty() && value.len() <= limit).then_some(value)
}

fn topic(row: &Value) -> Option<Topic> {
    let id = row["id"].as_str()?.strip_prefix("https://openalex.org/")?;
    if !super::entity_id(id, 'T') {
        return None;
    }
    let keywords = row["keywords"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|word| text(word.get("display_name").unwrap_or(word), 160))
        .take(6)
        .collect();
    Some(Topic {
        id: id.to_owned(),
        title: text(&row["display_name"], 256)?,
        description: text(&row["description"], 4096)?,
        field: text(&row["field"]["display_name"], 120)?,
        subfield: text(&row["subfield"]["display_name"], 160).unwrap_or_default(),
        keywords,
    })
}

fn parse(body: &str, page: u32) -> Result<Topics, String> {
    let data: Value = serde_json::from_str(body).map_err(|_| "OpenAlex 响应格式异常")?;
    let rows = data["results"]
        .as_array()
        .ok_or("未获取到 OpenAlex 研究主题")?;
    let topics: Vec<_> = rows
        .iter()
        .take(PAGE_SIZE as usize)
        .filter_map(topic)
        .collect();
    if topics.is_empty() && !rows.is_empty() {
        return Err("本页研究主题缺少名称或简介".into());
    }
    let last = page >= 1000
        || rows.len() < PAGE_SIZE as usize
        || data["meta"]["count"]
            .as_u64()
            .is_some_and(|n| n <= u64::from(page * PAGE_SIZE));
    Ok(Topics {
        topics,
        next: if last { 1 } else { page + 1 },
    })
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn fetch_openalex(page: u32) -> Result<Topics, String> {
    let url = endpoint(page)?;
    tauri::async_runtime::spawn_blocking(move || {
        let body =
            crate::news::download_text(&url).map_err(|err| format!("OpenAlex 请求失败：{err}"))?;
        parse(&body, page)
    })
    .await
    .map_err(|_| "研究主题同步失败")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn topics_are_bounded_and_accept_both_keyword_shapes() {
        assert_eq!(endpoint(1).unwrap().host_str(), Some("api.openalex.org"));
        assert!(endpoint(0).is_err());
        assert!(endpoint(1001).is_err());
        let row = json!({
            "id":"https://openalex.org/T11636", "display_name":"Artificial Intelligence in Healthcare and Education",
            "description":"Research on AI applications in healthcare.",
            "field":{"display_name":"Medicine"}, "subfield":{"display_name":"Health Informatics"},
            "keywords":["AI", {"display_name":"education"}]
        });
        let data = json!({"results":[row, null, {"id":"javascript:alert()"}]});
        let batch = parse(&data.to_string(), 5).unwrap();
        assert_eq!(batch.next, 1);
        assert_eq!(batch.topics.len(), 1);
        assert_eq!(batch.topics[0].id, "T11636");
        assert_eq!(batch.topics[0].keywords, ["AI", "education"]);
        let full = json!({"meta":{"count": 20},"results":vec![row;10]}).to_string();
        assert_eq!(parse(&full, 1).unwrap().next, 2);
        assert_eq!(parse(&full, 2).unwrap().next, 1);
        assert!(parse(r#"{"results":[{}]}"#, 1).is_err());
        assert!(parse("{}", 1).is_err());
    }
}
