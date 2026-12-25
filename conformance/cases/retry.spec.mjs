import {test} from '@playwright/test';
import {body} from '../events.mjs';
let counter=0;
test('flaky',async({},info)=>{
 body('flaky',info,{counter:++counter});
 if(info.retry===0) throw Error('intentional first attempt failure');
});
test('after',async({},info)=>body('after',info,{counter:++counter}));
