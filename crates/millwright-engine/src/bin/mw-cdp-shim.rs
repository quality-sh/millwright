fn main() -> anyhow::Result<()> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let result = runtime.block_on(millwright_engine::cdp_shim::run());
    runtime.shutdown_background();
    result
}
