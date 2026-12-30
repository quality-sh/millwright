use crate::{browser::Page, invalid, json, text, Result, Value};
use std::path::{Component, Path, PathBuf};
fn header(value: &str) -> Result<String> {
    if value.is_empty() || value.bytes().any(|c| c.is_ascii_control()) {
        return Err(invalid());
    }
    Ok(value.into())
}
fn keys(v: &Value, allowed: &[&str]) -> Result<()> {
    if v.as_object()
        .ok_or_else(invalid)?
        .keys()
        .any(|k| !allowed.contains(&k.as_str()))
    {
        return Err(invalid());
    }
    Ok(())
}

#[derive(Clone, Default)]
pub struct ChromeOptions {
    metrics: Option<Metrics>,
    window: Option<(u32, u32)>,
    maximize: bool,
    insecure: bool,
    notifications: bool,
    user_agent: Option<String>,
    downloads: Option<PathBuf>,
    language: Option<String>,
}
#[derive(Clone)]
struct Metrics {
    width: u32,
    height: u32,
    scale: f64,
    touch: bool,
    mobile: bool,
}
fn dimension(value: &Value) -> Result<u32> {
    value
        .as_u64()
        .filter(|n| (1..=16384).contains(n))
        .and_then(|n| u32::try_from(n).ok())
        .ok_or_else(invalid)
}
impl ChromeOptions {
    pub fn parse(caps: &Value, root: Option<&Path>, packed: bool) -> Result<Self> {
        let mut options = Self {
            insecure: caps["acceptInsecureCerts"] == true,
            ..Self::default()
        };
        if packed
            && (caps["webSocketUrl"] == true || options.insecure || caps.get("proxy").is_some())
        {
            return Err(invalid());
        }
        let Some(raw) = caps.get("goog:chromeOptions") else {
            return Ok(options);
        };
        keys(raw, &["args", "prefs", "mobileEmulation", "extensions"])?;
        if raw.get("extensions").is_some_and(|v| v != &json!([])) {
            return Err(invalid());
        }
        let fields = raw.as_object().ok_or_else(invalid)?;
        if let Some(args) = fields.get("args") {
            for arg in args.as_array().ok_or_else(invalid)? {
                let raw = text(arg)?;
                let arg = raw.strip_prefix("--").unwrap_or(raw);
                match arg.split_once('=') {
                    Some(("window-size", size)) => {
                        let (w, h) = size.split_once(',').ok_or_else(invalid)?;
                        options.window = Some((
                            dimension(&json!(w.parse::<u32>().map_err(|_| invalid())?))?,
                            dimension(&json!(h.parse::<u32>().map_err(|_| invalid())?))?,
                        ));
                    }
                    Some(("user-agent", ua)) => options.user_agent = Some(header(ua)?),
                    Some(("lang", lang)) => options.language = Some(header(lang)?),
                    _ if arg == "start-maximized" => options.maximize = true,
                    _ if arg == "disable-notifications" && !packed => options.notifications = true,
                    _ if matches!(
                        arg,
                        "headless"
                            | "headless=new"
                            | "disable-gpu"
                            | "disable-dev-shm-usage"
                            | "no-sandbox"
                            | "mute-audio"
                            | "disable-extensions"
                            | "disable-popup-blocking"
                            | "incognito"
                            | "remote-allow-origins=*"
                            | "disable-blink-features=AutomationControlled"
                    ) => {}
                    _ => return Err(invalid()),
                }
            }
        }
        if let Some(em) = fields.get("mobileEmulation") {
            keys(em, &["deviceMetrics", "deviceName", "userAgent"])?;
            let em = em.as_object().ok_or_else(invalid)?;
            if let Some(name) = em.get("deviceName") {
                if em.len() != 1 {
                    return Err(invalid());
                }
                let (width, height, scale) = match text(name)? {
                    "iPhone 12 Pro" | "iPhone 13" => (390, 844, 3.),
                    "iPhone SE" => (375, 667, 2.),
                    "iPhone X" => (375, 812, 3.),
                    "iPhone 14 Pro Max" => (430, 932, 3.),
                    "Pixel 5" => (393, 851, 2.75),
                    "Pixel 7" => (412, 915, 2.625),
                    "Nexus 5" => (360, 640, 3.),
                    "iPad Mini" => (768, 1024, 2.),
                    _ => return Err(invalid()),
                };
                options.metrics = Some(Metrics {
                    width,
                    height,
                    scale,
                    touch: true,
                    mobile: true,
                });
                options.user_agent=Some(if text(name)?.starts_with('i'){"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1"}else{"Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/151.0.0.0 Mobile Safari/537.36"}.into());
            }
            if let Some(m) = em.get("deviceMetrics") {
                keys(m, &["width", "height", "pixelRatio", "touch", "mobile"])?;
                options.metrics = Some(Metrics {
                    width: dimension(&m["width"])?,
                    height: dimension(&m["height"])?,
                    scale: m
                        .get("pixelRatio")
                        .map(|v| {
                            v.as_f64()
                                .filter(|n| n.is_finite() && *n > 0. && *n <= 16.)
                                .ok_or_else(invalid)
                        })
                        .transpose()?
                        .unwrap_or(1.),
                    touch: m
                        .get("touch")
                        .map(|v| v.as_bool().ok_or_else(invalid))
                        .transpose()?
                        .unwrap_or(true),
                    mobile: m
                        .get("mobile")
                        .map(|v| v.as_bool().ok_or_else(invalid))
                        .transpose()?
                        .unwrap_or(true),
                });
            }
            if let Some(ua) = em.get("userAgent") {
                options.user_agent = Some(header(text(ua)?)?)
            }
        }
        if let Some(prefs) = fields.get("prefs") {
            keys(prefs, &["download.default_directory"])?;
            if let Some(dir) = prefs
                .as_object()
                .ok_or_else(invalid)?
                .get("download.default_directory")
            {
                let path = PathBuf::from(text(dir)?);
                if packed
                    || !path.is_absolute()
                    || path.components().any(|c| c == Component::ParentDir)
                {
                    return Err(invalid());
                }
                let path = path.canonicalize().map_err(|_| invalid())?;
                if !path.starts_with(root.ok_or_else(invalid)?) || !path.is_dir() {
                    return Err(invalid());
                }
                options.downloads = Some(path);
            }
        }
        Ok(options)
    }
    pub async fn apply(&self, page: &Page) -> Result<()> {
        page.configure(async |target| self.configure(target).await)
            .await
    }
    async fn configure(&self, page: &Page) -> Result<()> {
        if self.insecure {
            page.call(
                "Security.setIgnoreCertificateErrors",
                json!({"ignore":true}),
            )
            .await?;
        }
        if let Some((width, height)) = self.window {
            page.geometry("rect", &json!({"width":width,"height":height}))
                .await?;
        }
        if self.maximize {
            page.geometry("maximize", &Value::Null).await?;
        }
        if let Some(m) = &self.metrics {
            page.call("Emulation.setDeviceMetricsOverride",json!({"width":m.width,"height":m.height,"deviceScaleFactor":m.scale,"mobile":m.mobile})).await?;
            page.call(
                "Emulation.setTouchEmulationEnabled",
                json!({"enabled":m.touch}),
            )
            .await?;
        }
        if self.user_agent.is_some() || self.language.is_some() {
            let mut params = json!({"userAgent":self.user_agent.as_deref().unwrap_or_default()});
            if let Some(lang) = &self.language {
                params["acceptLanguage"] = json!(lang)
            }
            page.call("Emulation.setUserAgentOverride", params).await?;
        }
        Ok(())
    }
    pub async fn context(&self, page: &Page) -> Result<()> {
        if self.notifications {
            page.context_command(
                "Browser.setPermission",
                json!({"permission":{"name":"notifications"},"setting":"denied"}),
            )
            .await?;
        }
        if let Some(dir) = &self.downloads {
            page.context_command(
                "Browser.setDownloadBehavior",
                json!({"behavior":"allow","downloadPath":dir}),
            )
            .await?;
        } else if !page.packed() {
            page.context_command("Browser.setDownloadBehavior", json!({"behavior":"deny"}))
                .await?;
        }
        Ok(())
    }
}
