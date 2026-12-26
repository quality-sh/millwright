import {test as base} from '@playwright/test';
import {body,emit} from '../events.mjs';
const test=base.extend({
 resource:async({},use)=>{emit('fixture',{name:'setup'});await use(1);await new Promise(r=>setTimeout(r,30));emit('fixture',{name:'teardown'})}
});
test('timeout',async({resource},info)=>{
 test.setTimeout(200);body('timeout',info);await new Promise(()=>{});
});
