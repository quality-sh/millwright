const fs = require('fs');
const m = process.__meter = {parkedFrames:0,sleep:0,api:0,tx:0,rx:0,frames:0,tail:0,ready:0,network:0,responses:0};
process.on('exit',()=>fs.writeFileSync(process.env.OUT+'.meter.'+process.pid,JSON.stringify(m)));
