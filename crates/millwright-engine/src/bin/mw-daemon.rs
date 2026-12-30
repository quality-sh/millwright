use millwright_engine::router::Router;
use url::Url;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    anyhow::ensure!(
        std::env::args_os().len() == 1,
        "supply one WS URL per line on stdin"
    );
    let roots = std::io::stdin()
        .lines()
        .map(|line| Ok(Url::parse(line?.trim())?))
        .collect::<anyhow::Result<Vec<_>>>()?;
    let router = Router::bind(roots).await?;
    println!("{}", router.endpoint());
    router.serve().await
}
