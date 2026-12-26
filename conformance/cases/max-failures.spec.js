import {test} from '@playwright/test';
import {body} from '../events.mjs';
test('fail-fast',async({},info)=>{body('fail-fast',info);throw Error('intentional failure')});
test('must-not-run',async({},info)=>body('must-not-run',info));
