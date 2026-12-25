import {test} from '@playwright/test';
import {body} from '../events.mjs';
test('always-fail',async({},info)=>{body('always-fail',info);throw Error('intentional persistent failure')});
