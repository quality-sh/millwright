use millwright_engine::cli;
use serde_json::json;
use std::error::Error;

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let (_, proxy) = cli::configure(std::env::args().skip(1)).await?;
    let proxy = proxy.ok_or("missing asset proxy")?;
    let address = proxy.listen().await?;
    let sites: Vec<_> = (0..128).map(|_| proxy.site()).collect();
    let origins: Vec<_> = sites.iter().map(|s| s.local_origin()).collect();
    println!("{}", json!({"server":format!("http://{address}"),"pin":proxy.pin,"reverse":origins[0],"origins":origins}));
    tokio::signal::ctrl_c().await?;
    Ok(())
}
