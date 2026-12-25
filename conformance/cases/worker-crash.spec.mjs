import {test} from '@playwright/test';
import {body} from '../events.mjs';
// @provenance verification: conformance
// @provenance rule: rule_mw_virtual_exit_containment
function verifyWorkerCrashContainment(info){body('worker-crash',info);if(info.retry===0)process.exit(17)}
test('worker-crash',async({},info)=>verifyWorkerCrashContainment(info));
test('healthy-after',async({},info)=>body('healthy-after',info));
