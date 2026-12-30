use crate::{
    invalid,
    proxy::{CacheMode, Proxy},
    Fault, Result,
};
use url::Url;
pub async fn configure(args: impl IntoIterator<Item = String>) -> Result<(usize, Option<Proxy>)> {
    let mut roots = 1;
    let mut packed = false;
    let mut cache = CacheMode::Bypass;
    let mut limit = None;
    let mut origin = None;
    for arg in args {
        let (key, value) = arg.split_once('=').unwrap_or((&arg, ""));
        let toggle = || match arg.split_once('=').map(|(_, v)| v) {
            None | Some("true") => Ok(true),
            Some("false") => Ok(false),
            _ => Err(invalid()),
        };
        let number = || {
            value
                .parse::<usize>()
                .ok()
                .filter(|n| (1..=64).contains(n))
                .ok_or_else(invalid)
        };
        match key {
            "--roots" => roots = number()?,
            "--pack-renderers" => packed = toggle()?,
            "--renderer-limit" => limit = Some(number()?),
            "--asset-cache" => {
                cache = if toggle()? {
                    CacheMode::Shared
                } else {
                    CacheMode::Bypass
                }
            }
            "--sut-origin" => origin = Some(Url::parse(value).map_err(Fault::internal)?),
            _ => return Err(Fault::internal(format!("unknown option {arg}"))),
        }
    }
    if !packed && limit.is_some() {
        return Err(Fault::internal(
            "--renderer-limit requires --pack-renderers",
        ));
    }
    if !packed && cache == CacheMode::Bypass {
        return Ok((roots, None));
    }
    let origin =
        origin.ok_or_else(|| Fault::internal("specify --sut-origin=http[s]://host[:port]"))?;
    let k = packed.then(|| limit.unwrap_or(8));
    Ok((roots, Some(Proxy::start(origin, k, cache).await?)))
}

#[tokio::test]
async fn false_is_not_a_presence_flag() {
    let (_, p) = configure([
        "--pack-renderers=false".into(),
        "--asset-cache=false".into(),
    ])
    .await
    .unwrap();
    assert!(p.is_none());
    assert!(configure(["--pack-renderers=maybe".into()]).await.is_err());
}
