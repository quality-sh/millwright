import {test} from '@playwright/test';
import {body,emit} from '../events.mjs';
test.describe.configure({mode:'parallel'});
let counter=0;
for (let i=0;i<2;i++) test('p'+i,async({},info)=>{
 body('p'+i,info,{counter:++counter});await new Promise(r=>setTimeout(r,300));emit('body_end',{name:'p'+i});
});
