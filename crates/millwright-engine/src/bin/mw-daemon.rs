use millwright_engine::router::Router;
use url::Url;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let roots = std::env::args()
        .skip(1)
        .map(|arg| Url::parse(&arg))
        .collect::<Result<Vec<_>, _>>()?;
    let router = Router::bind(roots).await?;
    println!("{}", router.endpoint());
    router.serve().await
}
