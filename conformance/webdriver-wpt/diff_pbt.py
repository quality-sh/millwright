import argparse
import json
import os
import random
from contextlib import ExitStack
from http.client import HTTPConnection
from urllib.parse import urlsplit
from enterprise import fixture

ELEMENT = 'element-6066-11e4-a52e-4f735466cecf'
VERSION = '151.0.7922.34'


class Driver:
    def __init__(self, endpoint, oracle, stack):
        self.conn = HTTPConnection(urlsplit(endpoint).netloc, timeout=15)
        stack.callback(self.conn.close)
        self.path = '/session'
        options = {'browserName': 'chrome'}
        if oracle:
            options['goog:chromeOptions'] = dict(binary=os.environ['ORACLE_BIN'], args=['--no-sandbox', '--headless'])
        result, session = self.call('POST', '', {'capabilities': {'alwaysMatch': options}})
        assert result == (200, None), session
        self.path += '/' + session['sessionId']
        stack.callback(self.call, 'DELETE', '')
        caps = session['capabilities']
        assert caps['browserVersion'] == VERSION, caps
        if oracle:
            assert caps['chrome']['chromedriverVersion'].split()[0] == VERSION
        self.tabs = [self.call('GET', 'window')[1]]
        self.element = 'unknown'

    def call(self, method, path, data=None):
        body = json.dumps(data or {}) if method == 'POST' else None
        self.conn.request(method, self.path + ('/' + path if path else ''), body, {'Content-Type': 'application/json'})
        response = self.conn.getresponse()
        value = json.loads(response.read())['value']
        return (response.status, value['error'] if response.status >= 400 else None), value

    def script(self, script):
        return self.call('POST', 'execute/sync', dict(script=script, args=[]))

    def snapshot(self):
        dom = self.script('const body=document.body.cloneNode(true);body.querySelectorAll("iframe").forEach(f=>f.removeAttribute("cd_frame_id_"));return [location.href,document.title,body.innerHTML,document.querySelector("input")?.value]')
        status, cookies = self.call('GET', 'cookie')
        return dom, status, sorted(cookies, key=lambda c: c['name']) if status[0] == 200 else cookies

    def step(self, op, url):
        def post(path, **params):
            return self.call('POST', path, params)
        if op == 'open':
            status, tab = post('window/new', type='tab')
            if status[0] == 200:
                self.tabs.append(tab['handle'])
            return [status]
        if op in ('first', 'last'):
            return [post('window', handle=self.tabs[0 if op == 'first' else -1])[0]]
        if op == 'close' and len(self.tabs) > 1:
            status, tabs = self.call('DELETE', 'window')
            if status[0] == 200:
                self.tabs = [t for t in self.tabs if t in tabs]
            return [status, post('window', handle=self.tabs[0])[0]]
        if op in ('navigate', 'close'):
            return [post('url', url=url)[0]]
        if op in ('same', 'cross', 'top'):
            return [post('frame', id={'same': 0, 'cross': 1, 'top': None}[op])[0]]
        if op == 'parent':
            return [post('frame/parent')[0]]
        if op in ('input', 'button'):
            status, value = post('element', using='css selector', value=op)
            if status[0] == 200:
                self.element = value[ELEMENT]
            return [status]
        if op in ('detach', 'mutate'):
            return [self.script('document.querySelector("input")?.remove()' if op == 'detach' else 'document.body.dataset.mutated="yes"')[0]]
        if op in ('click', 'keys', 'unknown'):
            key = self.element if op != 'unknown' else 'unknown'
            path = f'element/{key}/'
            return [(post(path+'value', text='a') if op == 'keys' else post(path+'click'))[0]]
        if op == 'cookie':
            return [post('cookie', cookie=dict(name='probe', value='one', path='/'))[0]]
        if op == 'get':
            status, value = self.call('GET', 'cookie/probe')
            return [status, value if status[0] == 200 else None]
        if op == 'delete':
            return [self.call('DELETE', 'cookie/probe')[0]]
        if op == 'actions':
            return [post('actions', actions=[dict(type='key', id='k', actions=[dict(type=t, value='x') for t in ('keyDown','keyUp')])])[0]]
        if op == 'alert':
            return [self.script('alert("hi")')[0], self.call('GET', 'alert/text')[0], post('alert/accept')[0]]
        raise ValueError(op)


def compare(args, url, sequence):
    with ExitStack() as stack:
        drivers = [Driver(args.oracle, True, stack), Driver(args.rust, False, stack)]
        for index, op in enumerate(['navigate', *sequence]):
            observations = [(d.step(op, url), d.snapshot()) for d in drivers]
            if observations[0] != observations[1]:
                return index, observations
    return None


def shrink(args, url, sequence):
    size = len(sequence)//2
    while size:
        for i in range(len(sequence)-size+1):
            candidate = sequence[:i] + sequence[i+size:]
            if compare(args, url, candidate):
                sequence = candidate
                break
        else:
            size //= 2
    return sequence


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--oracle', default='http://127.0.0.1:9515')
    parser.add_argument('--rust', default='http://127.0.0.1:4444')
    parser.add_argument('--seed', type=int, default=151)
    parser.add_argument('--count', type=int, default=50)
    args = parser.parse_args()
    rng = random.Random(args.seed)
    url = fixture()
    blocks = ['open last navigate', 'close', 'first', 'same input keys parent', 'cross button click top', 'navigate', 'input detach click', 'mutate', 'input keys actions', 'button click', 'unknown', 'cookie get delete', 'alert', 'input', 'click', 'parent', 'top', 'keys']
    steps = 0
    for n in range(args.count):
        sequence = ' '.join(rng.choices(blocks, k=rng.randint(6, 13))).split()
        failure = compare(args, url, sequence)
        if failure:
            minimal = shrink(args, url, sequence[:failure[0]])
            raise AssertionError((args.seed, n, minimal, compare(args, url, minimal) or failure))
        steps += len(sequence) + 1
    print(f'{args.count} sequences, {steps} steps, seed {args.seed}, ChromeDriver {VERSION}: matched')


if __name__ == '__main__':
    main()
