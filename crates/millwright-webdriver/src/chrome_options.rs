use crate::{browser::Page, invalid, json, text, Result, Value};
use std::path::PathBuf;

#[derive(Default)]
pub struct ChromeOptions {
    metrics: Option<Metrics>,
    user_agent: Option<String>,
    downloads: Option<PathBuf>,
    language: Option<String>,
}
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
        .filter(|n| (1..=10000000).contains(n))
        .map(|n| n as u32)
        .ok_or_else(invalid)
}
impl ChromeOptions {
    pub fn parse(caps: &Value) -> Result<Self> {
        let mut options = Self::default();
        let Some(raw) = caps.get("goog:chromeOptions") else {
            return Ok(options);
        };
        let fields = raw.as_object().ok_or_else(invalid)?;
        if let Some(args) = fields.get("args") {
            for arg in args.as_array().ok_or_else(invalid)? {
                let arg = text(arg)?.trim_start_matches("--");
                match arg.split_once('=') {
                    Some(("window-size", size)) => {
                        let (w, h) = size.split_once(',').ok_or_else(invalid)?;
                        options.metrics = Some(Metrics {
                            width: dimension(&json!(w.parse::<u32>().map_err(|_| invalid())?))?,
                            height: dimension(&json!(h.parse::<u32>().map_err(|_| invalid())?))?,
                            scale: 1.,
                            touch: false,
                            mobile: false,
                        });
                    }
                    Some(("user-agent", ua)) if !ua.is_empty() => {
                        options.user_agent = Some(ua.into())
                    }
                    Some(("lang", lang)) if !lang.is_empty() => {
                        options.language = Some(lang.into())
                    }
                    _ if matches!(
                        arg,
                        "headless"
                            | "headless=new"
                            | "disable-gpu"
                            | "disable-dev-shm-usage"
                            | "no-sandbox"
                            | "mute-audio"
                    ) => {}
                    _ => return Err(invalid()),
                }
            }
        }
        if let Some(em) = fields.get("mobileEmulation") {
            let em = em.as_object().ok_or_else(invalid)?;
            if let Some(m) = em.get("deviceMetrics") {
                options.metrics = Some(Metrics {
                    width: dimension(&m["width"])?,
                    height: dimension(&m["height"])?,
                    scale: m
                        .get("pixelRatio")
                        .map(|v| v.as_f64().filter(|n| *n > 0.).ok_or_else(invalid))
                        .transpose()?
                        .unwrap_or(1.),
                    touch: m
                        .get("touch")
                        .map(|v| v.as_bool().ok_or_else(invalid))
                        .transpose()?
                        .unwrap_or(true),
                    mobile: true,
                });
            }
            if let Some(ua) = em.get("userAgent") {
                options.user_agent = Some(text(ua)?.into())
            }
        }
        if let Some(prefs) = fields.get("prefs") {
            if let Some(dir) = prefs
                .as_object()
                .ok_or_else(invalid)?
                .get("download.default_directory")
            {
                let path = PathBuf::from(text(dir)?);
                if !path.is_absolute() {
                    return Err(invalid());
                }
                options.downloads = Some(path);
            }
        }
        Ok(options)
    }
    pub async fn apply(&self, page: &Page) -> Result<()> {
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
        if let Some(dir) = &self.downloads {
            page.context_command(
                "Browser.setDownloadBehavior",
                json!({"behavior":"allow","downloadPath":dir}),
            )
            .await?;
        }
        Ok(())
    }
}
