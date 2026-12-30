#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let (_, proxy) = millwright_engine::cli::configure(std::env::args().skip(1))
        .await
        .map_err(|e| anyhow::anyhow!("{}", e.1))?;
    let proxy = proxy.ok_or_else(|| anyhow::anyhow!("specify --asset-cache --sut-origin=URL"))?;
    let address = proxy.listen().await?;
    let count = if std::env::args().any(|a| a == "--pack-renderers") {
        128
    } else {
        1
    };
    let sites: Vec<_> = (0..count).map(|_| proxy.site()).collect();
    let origins: Vec<_> = sites.iter().map(|s| s.local_origin()).collect();
    println!(
        "{}",
        serde_json::json!({"server":format!("http://{address}"),"pin":proxy.pin,"reverse":origins[0],"origins":origins})
    );
    tokio::signal::ctrl_c().await?;
    Ok(())
}
