use serde::Serialize;
use serde_json::Value;
use tauri::Url;

const LANGUAGES: [&str; 4] = ["zh-hans", "zh", "zh-hant", "en"];
const RELATIONS: [(&str, &str); 8] = [
    ("P2579", "研究学科"),
    ("P279", "上位概念"),
    ("P361", "所属整体"),
    ("P1269", "相关主题"),
    ("P31", "类型"),
    ("P527", "组成部分"),
    ("P1889", "易混淆概念"),
    ("P138", "得名于"),
];

#[derive(Serialize)]
pub(crate) struct Relation {
    id: String,
    kind: &'static str,
    label: String,
}

#[derive(Serialize)]
pub(crate) struct Entity {
    id: String,
    title: String,
    aliases: Vec<String>,
    links: Vec<Relation>,
}

fn endpoint() -> Url {
    let mut url = Url::parse("https://www.wikidata.org/w/api.php").unwrap();
    url.query_pairs_mut().extend_pairs([
        ("action", "wbgetentities"),
        ("format", "json"),
        ("languages", &LANGUAGES.join("|")),
    ]);
    url
}

fn by_title(site: &str, titles: &[String]) -> Result<Url, String> {
    if !matches!(site, "enwiki" | "zhwiki")
        || !(1..=5).contains(&titles.len())
        || titles.iter().any(|s| {
            s.trim().is_empty()
                || s.len() > 180
                || s.contains('|')
                || s.chars().any(char::is_control)
        })
    {
        return Err("无效的百科标题".into());
    }
    let mut url = endpoint();
    url.query_pairs_mut().extend_pairs([
        ("sites", site),
        ("titles", &titles.join("|")),
        ("sitefilter", site),
        ("props", "sitelinks|labels|aliases|claims"),
    ]);
    Ok(url)
}

fn entities(body: &str) -> Result<Vec<Value>, String> {
    let mut value: Value = serde_json::from_str(body).map_err(|_| "Wikidata 响应格式异常")?;
    let Value::Object(entries) = value["entities"].take() else {
        return Err("未获取到 Wikidata 实体".into());
    };
    Ok(entries
        .into_values()
        .filter(|entry| {
            entry.get("missing").is_none()
                && entry["id"]
                    .as_str()
                    .is_some_and(|id| super::entity_id(id, 'Q'))
        })
        .collect())
}

fn parse(body: &str, site: &str) -> Result<Vec<Entity>, String> {
    let mut result = Vec::new();
    for item in entities(body)?.into_iter().take(5) {
        let Some(title) = item["sitelinks"][site]["title"].as_str() else {
            continue;
        };
        let mut aliases = Vec::new();
        for lang in LANGUAGES {
            let label = item["labels"][lang]["value"].as_str();
            let others = item["aliases"][lang]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|a| a["value"].as_str());
            for name in label.into_iter().chain(others).take(3) {
                if name != title
                    && !name.is_empty()
                    && name.len() <= 180
                    && !aliases.iter().any(|s| s == name)
                {
                    aliases.push(name.to_owned());
                }
            }
        }
        let mut links: Vec<Relation> = Vec::new();
        for (property, kind) in RELATIONS {
            for claim in item["claims"][property].as_array().into_iter().flatten() {
                let Some(id) = claim["mainsnak"]["datavalue"]["value"]["id"].as_str() else {
                    continue;
                };
                if claim["rank"] != "deprecated"
                    && super::entity_id(id, 'Q')
                    && !links.iter().any(|l| l.id == id)
                {
                    links.push(Relation {
                        id: id.to_owned(),
                        kind,
                        label: id.to_owned(),
                    });
                    break;
                }
            }
            if links.len() == 5 {
                break;
            }
        }
        result.push(Entity {
            id: item["id"].as_str().unwrap().to_owned(),
            title: title.to_owned(),
            aliases,
            links,
        });
    }
    Ok(result)
}

fn labels_url(items: &[Entity]) -> Option<Url> {
    let ids: std::collections::BTreeSet<_> = items
        .iter()
        .flat_map(|item| &item.links)
        .map(|l| l.id.as_str())
        .collect();
    if ids.is_empty() {
        return None;
    }
    let mut url = endpoint();
    url.query_pairs_mut()
        .append_pair("ids", &ids.into_iter().collect::<Vec<_>>().join("|"))
        .append_pair("props", "labels");
    Some(url)
}

fn add_labels(items: &mut [Entity], body: &str) -> Result<(), String> {
    let data = entities(body)?;
    for link in items.iter_mut().flat_map(|item| &mut item.links) {
        if let Some(item) = data.iter().find(|entry| entry["id"] == link.id)
            && let Some(label) = LANGUAGES
                .iter()
                .find_map(|lang| item["labels"][*lang]["value"].as_str())
        {
            link.label = label.to_owned();
        }
    }
    Ok(())
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn fetch_wikidata(
    site: String,
    titles: Vec<String>,
) -> Result<Vec<Entity>, String> {
    let url = by_title(&site, &titles)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut items = parse(&crate::news::download_text(&url)?, &site)?;
        if let Some(labels) = labels_url(&items) {
            add_labels(&mut items, &crate::news::download_text(&labels)?)?;
        }
        Ok(items)
    })
    .await
    .map_err(|_| "Wikidata 关联同步失败")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn retrieves_only_public_wiki_titles_and_resolves_related_labels() {
        let titles = ["Binary search".to_owned()];
        assert!(by_title("other", &titles).is_err());
        assert!(by_title("enwiki", &["bad|name".into()]).is_err());
        assert_eq!(
            by_title("enwiki", &titles).unwrap().host_str(),
            Some("www.wikidata.org")
        );
        let data = json!({"entities":{"-1":{"missing":""},"Q1":{
            "id":"Q1","sitelinks":{"enwiki":{"title":"Binary search"}},
            "labels":{"zh":{"value":"二分查找"}},"aliases":{"zh":[{"value":"折半查找"}]},
            "claims":{"P2579":[{"mainsnak":{"datavalue":{"value":{"id":"Q2"}}}}],
            "P31":[{"rank":"deprecated","mainsnak":{"datavalue":{"value":{"id":"Q3"}}}}],
            "P361":[{"mainsnak":{"datavalue":{"value":{"id":"https://bad"}}}}]}
        }}});
        let mut items = parse(&data.to_string(), "enwiki").unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].aliases, ["二分查找", "折半查找"]);
        assert_eq!(items[0].links.len(), 1);
        assert!(labels_url(&items).unwrap().as_str().contains("ids=Q2"));
        let labels = json!({"entities":{"Q2":{"id":"Q2","labels":{"zh":{"value":"计算机科学"},"en":{"value":"Computer science"}}}}});
        add_labels(&mut items, &labels.to_string()).unwrap();
        assert_eq!(items[0].links[0].label, "计算机科学");
        assert!(parse(r#"{"error":{}}"#, "zhwiki").is_err());
    }
}
