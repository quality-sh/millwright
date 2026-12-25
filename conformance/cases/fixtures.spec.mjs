import {test as base} from '@playwright/test';
import {body,emit} from '../events.mjs';
const test=base.extend({
 stable:[async({},use,info)=>{emit('fixture',{name:'worker_setup',worker:info.workerIndex});await use('worker');emit('fixture',{name:'worker_teardown',worker:info.workerIndex})},{scope:'worker'}],
 dependency:async({stable},use)=>{emit('fixture',{name:'dependency_setup'});await use(stable);emit('fixture',{name:'dependency_teardown'})},
 dependent:async({dependency},use)=>{emit('fixture',{name:'dependent_setup'});await use(dependency);emit('fixture',{name:'dependent_teardown'})}
});
for(const name of ['one','two'])test(name,async({dependent},info)=>body(name,info,{dependent}));
