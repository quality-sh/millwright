import {test} from '@playwright/test';
import {body} from '../events.mjs';
let counter=0;
test('first',async({},info)=>body('first',info,{counter:++counter}));
test('second',async({},info)=>body('second',info,{counter:++counter}));
