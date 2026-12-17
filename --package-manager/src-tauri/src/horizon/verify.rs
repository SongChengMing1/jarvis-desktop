use dom_query::Document;
use serde::{Deserialize, Serialize};
use tauri::Url;

#[derive(Deserialize)]
pub(crate) struct Query {
    site: String,
    slug: String,
    term: String,
    clues: Vec<String>,
}

#[derive(Serialize, Debug)]
pub(crate) struct Evidence {
    source: String,
    title: String,
    excerpt: String,
}

fn endpoint(q: &Query) -> Option<Url> {
    if !(2..=100).contains(&q.term.len())
        || !q.term.is_ascii()
        || q.term.chars().any(char::is_control)
        || !(1..=4).contains(&q.clues.len())
        || q.clues
            .iter()
            .any(|s| !(4..=32).contains(&s.len()) || !s.bytes().all(|b| b.is_ascii_alphabetic()))
        || !(1..=110).contains(&q.slug.len())
        || !q
            .slug
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-()".contains(&c))
    {
        return None;
    }
    let slug = &q.slug;
    let url = match q.site.as_str() {
        "mdn" => format!("https://developer.mozilla.org/en-US/docs/Glossary/{slug}"),
        "nist" => format!("https://csrc.nist.gov/glossary/term/{slug}"),
        "sep" => format!("https://plato.stanford.edu/entries/{slug}/"),
        "mathworld" => format!("https://mathworld.wolfram.com/{slug}.html"),
        "scholarpedia" => format!("https://www.scholarpedia.org/article/{slug}"),
        "wiki" => format!("https://en.wikipedia.org/wiki/{slug}"),
        _ => return None,
    };
    Url::parse(&url).ok()
}

fn normalized(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

// A page title alone cannot distinguish a homonym, an index or a disambiguation page.
fn extract(q: &Query, url: &Url, html: &str) -> Option<Evidence> {
    let doc = Document::from(html);
    let heading = doc
        .select("h1")
        .first()
        .text()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if heading.is_empty()
        || normalized(&heading) != normalized(&q.term)
        || !doc
            .select("#disambigbox, .mw-disambig, #noarticletext, .noarticletext")
            .is_empty()
    {
        return None;
    }
    let selectors = match q.site.as_str() {
        "sep" => "#preamble p, #main-text p",
        "nist" => "#glossary-term-definitions div, [id^='term-def-'], .term-definition, main p",
        "mdn" => "main p",
        "mathworld" => ".entry-content p, main p",
        _ => "#mw-content-text p, .mw-parser-output p, main p",
    };
    for p in doc.select(selectors).iter().take(6) {
        let text = p.text().split_whitespace().collect::<Vec<_>>().join(" ");
        if text.len() < 45 {
            continue;
        }
        let lower = text.to_lowercase();
        if lower.contains("may refer to")
            || lower.contains("can refer to:")
            || lower.contains("disambiguation")
        {
            return None;
        }
        let excerpt = text.chars().take(360).collect::<String>();
        let words = excerpt.to_ascii_lowercase();
        if !q.clues.iter().any(|clue| {
            words
                .split(|c: char| !c.is_ascii_alphabetic())
                .any(|w| w.eq_ignore_ascii_case(clue))
        }) {
            continue;
        }
        return Some(Evidence {
            title: heading,
            source: url.to_string(),
            excerpt,
        });
    }
    None
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn verify_concept(query: Query) -> Result<Option<Evidence>, String> {
    let url = endpoint(&query).ok_or("无效的专业来源或检索词")?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut data = Vec::new();
        crate::http::verified_get(&url, |chunk| {
            if data.len() + chunk.len() > 4 * 1024 * 1024 {
                return Err("来源页面过大".into());
            }
            data.extend_from_slice(chunk);
            Ok(false)
        })?;
        let html = crate::news::decode_feed(data)?;
        Ok(extract(&query, &url, &html))
    })
    .await
    .map_err(|_| "来源核验失败")?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn query(site: &str) -> Query {
        Query {
            site: site.into(),
            term: "Cache".into(),
            slug: "Cache".into(),
            clues: vec!["storage".into()],
        }
    }

    #[test]
    fn only_fixed_authorities_and_single_path_segments() {
        for site in ["mdn", "nist", "mathworld", "sep", "wiki", "scholarpedia"] {
            let url = endpoint(&query(site)).unwrap();
            assert_eq!(url.scheme(), "https");
            assert!(url.query().is_none());
        }
        assert!(endpoint(&query("other")).is_none());
        for slug in ["../x", "%2f", "x?a", "a#b", "https://example.org", "a\\b"] {
            let mut q = query("mdn");
            q.slug = slug.into();
            assert!(endpoint(&q).is_none());
        }
    }

    #[test]
    fn article_requires_heading_and_independent_context() {
        let q = query("mdn");
        let url = endpoint(&q).unwrap();
        let html = "<main><h1>Cache</h1><p>Temporary <b>storage</b> saves the cost of requesting data again.</p></main>";
        let item = extract(&q, &url, html).unwrap();
        assert!(!item.excerpt.contains('<'));
        for bad in [
            html.replace("Cache", "Other"),
            html.replace("storage", "buffer"),
            html.replace("Temporary", "May refer to"),
            "<h1>Cache</h1>".to_owned(),
        ] {
            assert!(extract(&q, &url, &bad).is_none());
        }
    }
}
