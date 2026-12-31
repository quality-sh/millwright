import { channel } from 'node:diagnostics_channel'

function snapshot(traces) {
  const pending = {}
  for (const [id, trace] of Object.entries(traces)) {
    if (trace.origin) continue
    const last = trace.client.at(-1)
    pending[id] = !last ? 'no-request' : last.res ? 'response-recorded' : 'no-response'
  }
  return { started: Object.keys(traces).length, pending }
}

export async function watchCache(run, getTraces, report) {
  const requests = channel('undici:request:create')
  const stalled = Promise.withResolvers()
  const limit = setTimeout(() => stalled.reject(Error('Cache oracle exceeded 10 minutes')), 600000)
  let timer
  const progress = () => {
    clearTimeout(timer)
    timer = setTimeout(() => stalled.reject(Error('Cache oracle stalled: no request for 150 s')), 150000)
  }
  progress()
  requests.subscribe(progress)
  try {
    return await Promise.race([run(), stalled.promise])
  } catch (error) {
    report(snapshot(getTraces()))
    throw error
  } finally {
    clearTimeout(timer)
    clearTimeout(limit)
    requests.unsubscribe(progress)
  }
}
