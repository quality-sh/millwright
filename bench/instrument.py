from pathlib import Path
p=Path('node_modules/playwright-core/lib/coreBundle.js')
s=p.read_text(); anchor='_rawSend(sessionId, method, params2) {'
assert s.count(anchor)==1
s=s.replace(anchor,anchor+'''
        process.__meter.tx++;
        if (method === 'HeadlessExperimental.beginFrame') process.__meter.frames++;''')
a='this._protocolLogger("receive", message);'
s=s.replace(a,a+'''
        process.__meter.rx++;
        if (message.method === 'Network.responseReceived' && ['Document','Fetch','XHR'].includes(message.params.type)) {
          const t = message.params.response.timing;
          if (t && t.sendEnd >= 0 && t.receiveHeadersEnd >= t.sendEnd) {
            process.__meter.network += t.receiveHeadersEnd - t.sendEnd;
            process.__meter.responses++;
          }
        }''',1)
p.write_text(s)
