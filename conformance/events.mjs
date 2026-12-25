import {appendFileSync} from 'node:fs';
export function emit(type, data={}) {
 appendFileSync(process.env.TRACE_PATH, JSON.stringify({type,...data})+'\n');
}
export function body(name, info, data={}) {
 emit('body',{name,retry:info.retry,worker:info.workerIndex,slot:info.parallelIndex,...data});
}
