import {test} from '@playwright/test';
import {body,emit} from '../events.mjs';
let firstBrowser;
const origin='http://conformance.test';
async function setup(page){
 await page.route(origin+'/**',r=>r.fulfill({contentType:'text/html',body:'<html><title>fixture</title></html>'}));
 await page.goto(origin+'/');
}
async function read(page, context){
 return await page.evaluate(()=>({local:localStorage.getItem('sentinel'),session:sessionStorage.getItem('sentinel'),cookie:document.cookie}));
}
test('write',async({page,context,browser},info)=>{
 firstBrowser=browser;
 await setup(page);context.on('close',()=>emit('context_closed',{name:'write'}));
 await page.evaluate(()=>{localStorage.setItem('sentinel','set');sessionStorage.setItem('sentinel','set');document.cookie='sentinel=set; path=/'});
 body('write',info,await read(page,context));
});
test('read',async({page,context,browser},info)=>{
 await setup(page);body('read',info,{...await read(page,context),sameBrowser:firstBrowser===browser});
});
