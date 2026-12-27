// Inherited through fork. The coordinator's local pool never sees sharded contexts.
const id = process.env.MILLWRIGHT_WORKER_HOST_ID;
if (id !== undefined && process.argv[1]?.endsWith('/workerHostEntry.js')) {
  const { monitorEventLoopDelay, performance } = require('node:perf_hooks');
  const loop = monitorEventLoopDelay({ resolution: 10 });
  const start = performance.eventLoopUtilization();
  loop.enable();
  process.once('exit', () => {
    loop.disable();
    const pool = require.cache[`${process.env.BENCH_CLI_SRC}/packedRendererPool.js`]?.exports.packedRendererPool;
    require('node:fs').writeFileSync(`${process.env.BENCH_STEPS}.host-${id}.json`, JSON.stringify({
      pack: pool?.getStats(),
      limit: Number(process.env.MILLWRIGHT_RENDERER_LIMIT),
      proxy: process.env.MILLWRIGHT_SHARED_PROXY_URL,
      pin: process.env.MILLWRIGHT_SHARED_PROXY_PIN,
      loopBusy: performance.eventLoopUtilization(start).utilization,
      loopP95Ms: loop.percentile(95) / 1e6,
    }));
  });
}
