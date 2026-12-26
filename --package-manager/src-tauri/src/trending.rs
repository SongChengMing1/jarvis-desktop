use dom_query::Document;
use serde::Serialize;

#[derive(Serialize, Debug)]
pub(crate) struct Repo {
    path: String,
    description: String,
    language: String,
    stars: u64,
    gain: Option<u64>,
}

fn number(text: &str) -> Option<u64> {
    text.split_whitespace()
        .next()?
        .replace(',', "")
        .parse()
        .ok()
}

fn valid_name(name: &str) -> bool {
    !matches!(name, "" | "." | "..")
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-._".contains(&c))
}

fn parse(html: &str) -> Result<Vec<Repo>, String> {
    let doc = Document::from(html);
    let mut repos = Vec::new();
    for row in &doc.select("article.Box-row") {
        let href = row.select("h2 a[href]").attr("href").unwrap_or_default();
        let Some((owner, name)) = href.strip_prefix('/').and_then(|p| p.split_once('/')) else {
            continue;
        };
        if !valid_name(owner) || !valid_name(name) {
            continue;
        }
        let Some(stars) = number(&row.select("a[href$='/stargazers']").text()) else {
            continue;
        };
        repos.push(Repo {
            path: format!("{owner}/{name}"),
            description: row
                .select("p")
                .text()
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" "),
            language: row
                .select("[itemprop='programmingLanguage']")
                .text()
                .trim()
                .to_owned(),
            stars,
            gain: number(&row.select("span.float-sm-right").text()),
        });
    }
    if repos.is_empty() {
        return Err("未能解析 GitHub 趋势榜，请稍后重试".into());
    }
    Ok(repos)
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn fetch_trending(
    window: tauri::WebviewWindow,
    period: String,
) -> Result<Vec<Repo>, String> {
    crate::desktop::ensure_main_window(&window)?;
    if !matches!(period.as_str(), "daily" | "weekly" | "monthly") {
        return Err("无效的趋势周期".into());
    }
    let endpoint = tauri::Url::parse(&format!("https://github.com/trending?since={period}"))
        .map_err(|_| "趋势地址无效")?;
    tauri::async_runtime::spawn_blocking(move || {
        let html = crate::news::download_text(&endpoint)
            .map_err(|_| "GitHub 请求失败，请检查网络或稍后重试")?;
        parse(&html)
    })
    .await
    .map_err(|_| "趋势请求失败")?
}

#[cfg(test)]
mod tests {
    use super::*;
    const ROW: &str = r#"<article class="Box-row"><h2><a href="/team/tool.js">tool</a></h2>
    <p> A &amp; B
    tools </p><span itemprop="programmingLanguage">Rust</span>
    <a href="/team/tool.js/stargazers"><svg></svg> 21,789 </a>
    <span class="float-sm-right"><svg></svg>1,233 stars this week</span></article>"#;
    #[test]
    fn extracts_trending() {
        let repos = parse(ROW).unwrap();
        let repo = &repos[0];
        assert_eq!(repo.path, "team/tool.js");
        assert_eq!(repo.stars, 21789);
        assert_eq!(repo.gain, Some(1233));
        assert_eq!(repo.language, "Rust");
        assert_eq!(repo.description, "A & B tools");
        assert_eq!(
            parse(&ROW.replace("float-sm-right", "unknown")).unwrap()[0].gain,
            None
        );
    }
    #[test]
    fn rejects_invalid_results() {
        for path in [
            "//other.org/tool",
            "/../tool",
            "/a/b/issues",
            "https://example.org",
        ] {
            assert!(parse(&ROW.replace("/team/tool.js", path)).is_err());
        }
        assert!(parse("<html>offline</html>").is_err());
    }
}
