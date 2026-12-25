import {test as base} from '@playwright/test';
import {body,emit} from '../events.mjs';
const test=base.extend({
 outer:async({},use)=>{emit('fixture',{name:'outer_setup'});await use(1);emit('fixture',{name:'outer_teardown'})},
 broken:async({outer})=>{emit('fixture',{name:'broken_setup'});throw Error('intentional fixture failure')}
});
test('setup-fail',async({broken},info)=>body('setup-fail',info));
