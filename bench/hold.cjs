let pending=[];
require('http').createServer((req,res)=>{
 res.setHeader('Content-Type','text/html');
 if(req.url==='/hold') {pending.push(res);return;}
 if(req.url==='/release') {
   const batch=pending; pending=[];
   setTimeout(()=>batch.forEach(r=>r.end('ready')),2000);
   return res.end(String(batch.length));
 }
 res.end('<button disabled>click</button>');
}).listen(3018,'127.0.0.1');
