use millwright_engine::proxy;
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let (_, proxy) = proxy::configure()
        .await
        .map_err(|e| anyhow::anyhow!("{}", e.1))?;
    let proxy = proxy.ok_or_else(|| anyhow::anyhow!("specify --asset-cache --sut-origin=URL"))?;
    let address = proxy.listen().await?;
    let site = proxy.site();
    println!(
        "{}",
        serde_json::json!({"server":format!("http://{address}"),"pin":proxy.pin,"reverse":site.local_origin()})
    );
    tokio::signal::ctrl_c().await?;
    Ok(())
}
