import {test} from '@playwright/test';
import {body} from '../events.mjs';
test.describe.configure({mode:'serial'});
test('a',async({},info)=>body('a',info));
test('b',async({},info)=>{body('b',info);if(info.retry===0)throw Error('intentional serial failure')});
test('c',async({},info)=>body('c',info));
