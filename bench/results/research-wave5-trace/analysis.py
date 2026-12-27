import json, re, sys
from collections import Counter, defaultdict
from pathlib import Path

def percent(c, n=None):
    d = sum(c.values())
    return {k: round(v*100/d, 3) for k,v in c.most_common(n) if v}

def node(folder):
    funcs, groups = Counter(), Counter()
    for file in folder.glob('*.cpuprofile'):
        data = json.loads(file.read_bytes())
        nodes = {n['id']:n for n in data['nodes']}
        parent = {c:i for i,n in nodes.items() for c in n.get('children',[])}
        for i,count in Counter(data['samples']).items():
            stack = []
            while i:
                f = nodes[i]['callFrame']
                stack.append(f"{f['functionName'] or '<anonymous>'} {f['url'].split('/')[-1]}:{f['lineNumber']+1}")
                i = parent.get(i)
            if stack[0].startswith(('(idle)','(root)')): continue
            funcs[stack[0]] += count
            group = 'other'
            for frame in stack[:1]:
                for name, pattern in [
                    ('GC','garbage collector'),('ALS/async hooks','AsyncLocalStorage|async_hooks|async_context'),
                    ('TLS','tls|ssl'),('assetCache','assetCache|proxyServer'),
                    ('CDP/JSON',r'pipeTransport|crConnection|crBrowser|JSON\.|dispatchProtocol|coreBundle.js:392[234]\d|_rawSend'),
                    ('runner/reporter','runner|reporter|testInfo|workerMain|dispatcher|suiteRunner')]:
                    if re.search(pattern,frame,re.I):
                        group = name
                        break
                if group != 'other': break
            if group=='other':
                for frame in stack:
                    if re.search(r'coreBundle.js:392[234]\d|_rawSend',frame):
                        group='CDP/JSON'; break
                    if re.search('assetCache|proxyServer',frame,re.I):
                        group='assetCache'; break
                    if re.search('tls|ssl',frame,re.I):
                        group='TLS'; break
                    if re.search('node:_http|writev |writeLatin1String ',frame):
                        group='HTTP/socket'; break
            groups[group] += count
    return dict(samples=sum(funcs.values()),top=percent(funcs,15),groups=percent(groups))

rules = [(k,re.compile(v,re.I)) for k,v in [
    ('Deopt','deopt'),('GC',r'V8[.:_]?GC|MajorGC|MinorGC|Scavenge|MarkCompact|GarbageCollect|Heap::Collect'),
    ('Maglev','maglev'),('TurboFan','turbofan|turboshaft|V8.OptimizeCode'),
    ('Sparkplug','baseline|sparkplug'),('Parse','parse.*(?:script|function|program)|v8.*parse'),
    ('Compile/cache','compile|deserialize|codecache'),('DevTools','DevTools|DispatchProtocol'),
    ('TLS',r'\bTLS|\bSSL'),('Viz','viz::|Display::Draw|Graphics.Pipeline|SoftwareRenderer|FrameSink|viz/'),('Style/layout','Style|Layout|PrePaint'),
    ('Paint/compositor','Paint|Composit|Raster|LayerTree|DrawFrame|BeginFrame|cc::'),
    ('JS',r'FunctionCall|EvaluateScript|RunMicrotasks|V8\.Execute|v8\.call|RunScript|EventDispatch|v8\.evaluateModule|v8\.newInstance|^v8\.run$'),
    ('Mojo','Mojo|Handle.*Message|IPC::')]]

def chrome(file):
    events = json.loads(file.read_bytes())['traceEvents']
    names, threads = {}, defaultdict(list)
    for e in events:
        if e.get('name') == 'process_name': names[e['pid']] = e['args']['name']
        if 'tts' in e and e['ph'] in ('B','E','X'):
            threads[e['pid'],e['tid']].append(e)
    totals = defaultdict(Counter)
    for (pid,tid),items in threads.items():
        role = names.get(pid,str(pid))
        spans, stack = [], []
        for e in sorted(items,key=lambda e:e['ts']):
            if e['ph']=='B': stack.append(e); continue
            if e['ph']=='E':
                if not stack: continue
                start = stack.pop()
                dur = e['tts']-start['tts']
            else:
                start, dur = e,e.get('tdur',0)
            if dur<=0: continue
            label = start['name']
            args = start.get('args',{})
            if label in ('RunTask','ThreadControllerImpl::RunTask','ThreadPool_RunTask'):
                label += ' '+str(args.get('src_func',args.get('src_file','')))
                if 'devtools' in args.get('src_file',''): label += ' DevTools'
                elif 'viz/' in args.get('src_file',''): label += ' viz/'
            spans.append((start['tts'], -dur,label))
        # Attribute each thread-time interval to its deepest active slice only.
        active, cursor = [], 0
        for t,neg,label in sorted(spans):
            while active and active[-1][0]<=t:
                end,name = active.pop()
                totals[role][name] += max(0,end-cursor)
                cursor = max(end,cursor)
            if active: totals[role][active[-1][1]] += max(0,t-cursor)
            cursor = t
            active.append((t-neg,label))
        while active:
            end,name = active.pop()
            totals[role][name] += max(0,end-cursor)
            cursor = max(end,cursor)
    return totals

def summarize(totals):
    result = {}
    for role,c in totals.items():
        groups = Counter()
        for name,v in c.items():
            groups[next((k for k,p in rules if p.search(name)), 'other')] += v
        result[role] = dict(seconds=round(sum(c.values())/1e6,4),groups=percent(groups),
                            top=percent(c,35),v8={k:v for k,v in c.items() if re.search('v8|maglev|turbo|deopt|sparkplug',k,re.I)})
    return result

for arg in sys.argv[1:]:
    for folder in Path('raw',arg).rglob('cpu-*-w*'):
        if not folder.is_dir(): continue
        combined = defaultdict(Counter)
        for f in sorted(folder.glob('chromium*.json')):
            for role,values in chrome(f).items():
                combined[role].update(values)
        out = dict(node=node(folder),chrome=[summarize(combined)] if combined else [])
        Path(f'{arg}-{folder.name}.json').write_text(json.dumps(out,indent=2))
