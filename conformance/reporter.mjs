import {emit} from './events.mjs';
export default class Reporter{
 onBegin(config,suite){emit('run_begin',{count:suite.allTests().length,workers:config.workers});}
 onTestBegin(test,result){emit('begin',{name:test.title,retry:result.retry,worker:result.workerIndex,slot:result.parallelIndex});}
 onTestEnd(test,result){emit('end',{name:test.title,retry:result.retry,worker:result.workerIndex,slot:result.parallelIndex,status:result.status,expected:test.expectedStatus,errors:result.errors.map(e=>e.message??'')});}
 onError(error){emit('run_error',{message:error.message});}
 onEnd(result){emit('run_end',{status:result.status});}
}
