use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::Url;

#[cfg(target_os = "windows")]
pub(crate) mod native;

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Protocol {
    ChatCompletions,
    Responses,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Settings {
    #[serde(default = "legacy_id")]
    id: String,
    #[serde(default)]
    name: String,
    base_url: String,
    model: String,
    protocol: Protocol,
}

fn legacy_id() -> String {
    "original".into()
}

#[derive(Serialize, Deserialize)]
struct Profile {
    settings: Settings,
    key: String,
}

// The first entry is active. Accept the original single-profile file until
// the next explicit save without rewriting it on startup.
#[derive(Deserialize)]
#[serde(untagged)]
enum SavedProfiles {
    List(Vec<Profile>),
    Original(Profile),
}

impl SavedProfiles {
    fn entries(self) -> Vec<Profile> {
        match self {
            Self::List(items) => items,
            Self::Original(item) => vec![item],
        }
    }
}

fn resolve(profiles: &[Profile], mut settings: Settings, key: String) -> Result<Profile, String> {
    settings.normalize()?;
    let mut key = key.trim().to_owned();
    if key.is_empty() {
        let saved = profiles
            .iter()
            .find(|p| p.settings.id == settings.id)
            .ok_or("请填写 API Key")?;
        if saved.settings.base_url != settings.base_url {
            return Err("API 地址已改变，请重新填写对应的密钥".into());
        }
        key = saved.key.clone();
    }
    if key.is_empty() || key.len() > 4096 || !key.bytes().all(|b| b.is_ascii_graphic()) {
        return Err("API Key 格式不正确".into());
    }
    Ok(Profile { settings, key })
}

impl Settings {
    fn normalize(&mut self) -> Result<(), String> {
        self.name = self.name.trim().to_string();
        if self.id.is_empty() || self.id.len() > 64 || self.name.chars().count() > 48 {
            return Err("模型配置名称或标识无效".into());
        }
        let url = Url::parse(self.base_url.trim()).map_err(|_| "API 基础地址格式不正确")?;
        if url.scheme() != "https"
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err("请填写 HTTPS 基础地址，不能包含账号、查询参数或片段".into());
        }
        self.base_url = url.as_str().trim_end_matches('/').to_owned();
        if self.base_url.ends_with("/chat/completions") || self.base_url.ends_with("/responses") {
            return Err("请填写基础地址，去掉末尾的 /chat/completions 或 /responses".into());
        }
        self.model = self.model.trim().to_owned();
        if self.model.is_empty() || self.model.len() > 256 || self.model.contains(char::is_control)
        {
            return Err("请填写有效的模型 ID".into());
        }
        Ok(())
    }

    fn endpoint(&self) -> Result<Url, String> {
        let suffix = match self.protocol {
            Protocol::ChatCompletions => "chat/completions",
            Protocol::Responses => "responses",
        };
        Url::parse(&format!("{}/{suffix}", self.base_url)).map_err(|_| "API 地址无效".into())
    }

    fn body(&self, messages: &[Message]) -> Result<String, String> {
        if messages.is_empty()
            || messages.len().is_multiple_of(2)
            || messages.iter().enumerate().any(|(i, m)| {
                (m.role == Role::User) != i.is_multiple_of(2) || m.content.trim().is_empty()
            })
        {
            return Err("对话内容无效，请新建对话重试".into());
        }
        let mut body = json!({"model": self.model, "stream": true});
        match self.protocol {
            Protocol::ChatCompletions => body["messages"] = json!(messages),
            Protocol::Responses => {
                body["input"] = json!(messages);
                body["store"] = json!(false);
            }
        }
        Ok(body.to_string())
    }
}

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Role {
    User,
    Assistant,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Message {
    role: Role,
    content: String,
}

// Buffer bytes until a complete SSE line is available, including when a
// network read ends in the middle of a UTF-8 character.
#[derive(Default)]
struct Stream {
    pending: Vec<u8>,
    answer: String,
    done: bool,
}

impl Stream {
    fn feed(&mut self, protocol: Protocol, chunk: &[u8]) -> Result<&str, String> {
        let start = self.answer.len();
        self.pending.extend_from_slice(chunk);
        if self.pending.len() > 4 * 1024 * 1024 {
            return Err("响应数据过大".into());
        }
        let mut read = 0;
        while let Some(end) = self.pending[read..].iter().position(|&b| b == b'\n') {
            let line = &self.pending[read..read + end];
            read += end + 1;
            let Some(data) = line.strip_prefix(b"data:") else {
                continue;
            };
            let data = data.trim_ascii();
            if data.is_empty() {
                continue;
            }
            if protocol == Protocol::ChatCompletions && data == b"[DONE]" {
                self.done = true;
                break;
            }
            let event: Value =
                serde_json::from_slice(data).map_err(|_| "无法解析流式回复，请检查协议")?;
            if event.get("error").is_some_and(|e| !e.is_null()) {
                return Err("服务返回错误，请检查模型与账号状态".into());
            }
            let text = match protocol {
                Protocol::ChatCompletions => {
                    let choice = &event["choices"][0];
                    match choice["finish_reason"].as_str() {
                        Some("length") => return Err("已达到模型长度上限，回复不完整".into()),
                        Some("content_filter" | "insufficient_system_resource" | "tool_calls") => {
                            return Err("模型未能完成文本回复".into());
                        }
                        _ => {}
                    }
                    choice["delta"]["content"].as_str()
                }
                Protocol::Responses => match event["type"].as_str() {
                    Some("response.output_text.delta" | "response.refusal.delta") => {
                        event["delta"].as_str()
                    }
                    Some("response.completed") => {
                        self.done = true;
                        break;
                    }
                    Some("error" | "response.failed" | "response.incomplete") => {
                        return Err("模型未能完成回复".into());
                    }
                    _ => None,
                },
            };
            if let Some(text) = text {
                self.answer.push_str(text);
                if self.answer.len() > 2 * 1024 * 1024 {
                    return Err("回复超出长度限制".into());
                }
            }
        }
        self.pending.drain(..read);
        Ok(&self.answer[start..])
    }

    fn finish(self) -> Result<String, String> {
        if !self.done {
            return Err("回复中断或协议不匹配，请检查连接".into());
        }
        if self.answer.trim().is_empty() {
            return Err("模型未返回文本".into());
        }
        Ok(self.answer)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings() -> Settings {
        Settings {
            id: legacy_id(),
            name: String::new(),
            base_url: "https://api.deepseek.com/".into(),
            model: "deepseek-flash".into(),
            protocol: Protocol::ChatCompletions,
        }
    }

    #[test]
    fn migrate_profile_without_sharing_credentials() {
        let old = r#"{"settings":{"baseUrl":"https://api.deepseek.com","model":"deepseek-flash","protocol":"chatCompletions"},"key":"test-only"}"#;
        let items = serde_json::from_str::<SavedProfiles>(old)
            .unwrap()
            .entries();
        let mut changed = items[0].settings.clone();
        assert_eq!(
            resolve(&items, changed.clone(), String::new()).unwrap().key,
            "test-only"
        );
        assert!(
            !serde_json::to_string(&changed)
                .unwrap()
                .contains("test-only")
        );
        changed.id = "other".into();
        assert!(resolve(&items, changed.clone(), String::new()).is_err());
        let second = resolve(&items, changed, "other-secret".into()).unwrap();
        let data = serde_json::to_string(&[&second, &items[0]]).unwrap();
        let loaded = serde_json::from_str::<SavedProfiles>(&data)
            .unwrap()
            .entries();
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[0].key, "other-secret");
        assert_eq!(loaded[1].key, "test-only");
        let mut moved = loaded[1].settings.clone();
        moved.base_url = "https://example.org".into();
        assert!(resolve(&loaded, moved, String::new()).is_err());
    }

    #[test]
    fn endpoint_and_protocol_mapping() {
        let mut s = settings();
        s.normalize().unwrap();
        let messages = [Message {
            role: Role::User,
            content: "你好".into(),
        }];
        assert_eq!(
            s.endpoint().unwrap().as_str(),
            "https://api.deepseek.com/chat/completions"
        );
        let body: Value = serde_json::from_str(&s.body(&messages).unwrap()).unwrap();
        assert_eq!(body["messages"][0]["role"], "user");
        assert!(body.get("tools").is_none());
        s.protocol = Protocol::Responses;
        s.base_url = "https://example.org/v1".into();
        assert_eq!(
            s.endpoint().unwrap().as_str(),
            "https://example.org/v1/responses"
        );
        let body: Value = serde_json::from_str(&s.body(&messages).unwrap()).unwrap();
        assert_eq!(body["input"][0]["content"], "你好");
        assert_eq!(body["store"], false);
        for bad in [
            "http://example.org",
            "https://key@example.org",
            "https://example.org?secret=x",
            "https://example.org/chat/completions",
        ] {
            s.base_url = bad.into();
            assert!(s.normalize().is_err());
        }
    }

    #[test]
    fn deepseek_stream_handles_fragmentation_and_ignores_reasoning() {
        let mut s = Stream::default();
        let input = ": keep-alive\r\n\ndata: {\"choices\":[{\"delta\":{\"reasoning_content\":\"private\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}\r\n\r\ndata: [DONE]\n\n";
        let mut shown = String::new();
        for byte in input.as_bytes() {
            shown.push_str(s.feed(Protocol::ChatCompletions, &[*byte]).unwrap());
        }
        assert_eq!(shown, "你好");
        assert_eq!(s.finish().unwrap(), shown);
    }

    #[test]
    fn responses_requires_completion() {
        let mut s = Stream::default();
        let input = b"data: {\"type\":\"response.output_text.delta\",\"delta\":\"ok\"}\n\n";
        assert_eq!(s.feed(Protocol::Responses, input).unwrap(), "ok");
        assert!(s.finish().is_err());
        let mut s = Stream::default();
        s.feed(Protocol::Responses, input).unwrap();
        s.feed(
            Protocol::Responses,
            b"data: {\"type\":\"response.completed\"}\n",
        )
        .unwrap();
        assert_eq!(s.finish().unwrap(), "ok");
    }
}
