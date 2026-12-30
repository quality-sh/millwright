use crate::{actions, invalid, json, text, Fault, Result, Session, Value};

impl Session {
    pub(super) async fn cookie(&self, verb: &str, name: Option<&str>, b: &Value) -> Result {
        let url = self.dom("documentUrl", &Value::Null, "", "").await?;
        if let Some(site) = &self.page.site {
            site.unwrap_url(text(&url)?)?;
        }
        if verb == "POST" && name.is_none() {
            let raw = b["cookie"].as_object().ok_or_else(invalid)?;
            let origin =
                url::Url::parse(text(&url)?).map_err(|_| Fault::new("invalid cookie domain"))?;
            if !matches!(origin.scheme(), "http" | "https") {
                return Err(Fault::new("invalid cookie domain"));
            }
            let mut c =
                json!({"name":text(&b["cookie"]["name"])?,"value":text(&b["cookie"]["value"])?});
            for key in ["secure", "httpOnly"] {
                if let Some(v) = raw.get(key) {
                    c[key] = json!(v.as_bool().ok_or_else(invalid)?)
                }
            }
            if let Some(path) = raw.get("path") {
                if !text(path)?.starts_with('/') {
                    return Err(invalid());
                }
                c["path"] = path.clone();
            }
            if let Some(expiry) = raw.get("expiry") {
                c["expires"] = json!(actions::integer(expiry, 0, actions::MAX)?);
            }
            if let Some(site) = raw.get("sameSite") {
                if !matches!(text(site)?, "None" | "Strict" | "Lax") {
                    return Err(invalid());
                }
                c["sameSite"] = site.clone();
            }
            if let Some(domain) = raw.get("domain") {
                let host = self
                    .page
                    .site
                    .as_ref()
                    .map(|site| site.host())
                    .or_else(|| origin.host_str())
                    .ok_or_else(invalid)?
                    .to_ascii_lowercase();
                let d = text(domain)?.trim_start_matches('.').to_ascii_lowercase();
                if d.is_empty() {
                    return Err(Fault::new("invalid cookie domain"));
                }
                let address = host
                    .trim_matches(['[', ']'])
                    .parse::<std::net::IpAddr>()
                    .is_ok();
                if host != d && (address || !host.ends_with(&format!(".{d}"))) {
                    return Err(Fault::new("invalid cookie domain"));
                }
                c["domain"] = if address || !d.contains('.') {
                    json!(d)
                } else {
                    json!(format!(".{d}"))
                };
            }
            if let Some(site) = &self.page.site {
                if c["domain"]
                    .as_str()
                    .is_some_and(|v| v.trim_start_matches('.') != site.host())
                {
                    return Err(Fault::new("invalid cookie domain"));
                }
                c.as_object_mut().ok_or_else(invalid)?.remove("domain");
            }
            c["url"] = url;
            if c["path"].is_null() {
                c["path"] = json!("/")
            }
            let result = self.page.call("Network.setCookie", c).await?;
            if result["success"] != true {
                return Err(Fault::new("unable to set cookie"));
            }
            return Ok(Value::Null);
        }
        let response = self
            .page
            .call("Network.getCookies", json!({"urls":[url]}))
            .await?;
        let mut list = vec![];
        for c in response["cookies"].as_array().ok_or_else(invalid)? {
            if name.is_some_and(|n| c["name"] != n) {
                continue;
            }
            if verb == "DELETE" {
                self.page
                    .call(
                        "Network.deleteCookies",
                        json!({"name":c["name"],"domain":c["domain"],"path":c["path"]}),
                    )
                    .await?;
            } else {
                let mut cookie = json!({"sameSite":"Lax"});
                for field in [
                    "name", "value", "domain", "path", "secure", "httpOnly", "sameSite",
                ] {
                    if !c[field].is_null() {
                        cookie[field] = c[field].clone()
                    }
                }
                if c["session"] == false {
                    cookie["expiry"] = json!(c["expires"].as_f64().unwrap_or_default() as u64);
                }
                if let Some(site) = &self.page.site {
                    cookie["domain"] = json!(site.host());
                }
                if name.is_some() {
                    return Ok(cookie);
                }
                list.push(cookie);
            }
        }
        if verb == "DELETE" {
            Ok(Value::Null)
        } else if name.is_some() {
            Err(Fault::new("no such cookie"))
        } else {
            Ok(json!(list))
        }
    }
}
