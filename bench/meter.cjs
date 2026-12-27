const fs = require('fs');
const m = process.__meter = {tx:0,rx:0,frames:0,tail:0,ready:0,network:0,responses:0};
process.on('exit',()=>fs.writeFileSync(process.env.OUT+'.meter.'+process.pid,JSON.stringify(m)));
