import {test} from '@playwright/test';
import {body} from '../events.mjs';
test('worker-crash',async({},info)=>{body('worker-crash',info);if(info.retry===0)process.exit(17)});
test('healthy-after',async({},info)=>body('healthy-after',info));
