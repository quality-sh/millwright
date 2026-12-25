import {test as base} from '@playwright/test';
import {body,emit} from '../events.mjs';
const test=base.extend({
 outer:async({},use)=>{emit('fixture',{name:'outer_setup'});await use(1);emit('fixture',{name:'outer_teardown'})},
 inner:async({outer},use)=>{emit('fixture',{name:'inner_setup'});await use(outer);emit('fixture',{name:'inner_teardown'});throw Error('intentional teardown failure')}
});
test('teardown-fail',async({inner},info)=>body('teardown-fail',info));
