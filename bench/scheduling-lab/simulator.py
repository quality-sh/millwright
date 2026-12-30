"""Discrete-event model of eligible test groups. Seconds, cores and MiB."""
from collections import deque
from dataclasses import dataclass
from heapq import heappop, heappush
from math import ceil, inf, log2
from statistics import fmean
from typing import NamedTuple


@dataclass(frozen=True)
class Job:
    cpu: float
    delay: float
    service: float


@dataclass(frozen=True)
class World:
    cores: float
    servers: float
    ram: float
    base: float
    per_job: float
    timeout: float
    change_at: float = inf
    after_servers: float = 1.
    contention: float = 0.
    actual_memory: float = 1.

    @property
    def limit(self):
        return max(1, min(128, int((.85 * self.ram - self.base) / self.per_job)))

    @property
    def initial(self):
        return min(self.limit, ceil(2 * self.cores))

    def memory(self, active):
        return self.base + active * self.per_job * self.actual_memory


@dataclass(frozen=True)
class Result:
    reason: str
    elapsed: float
    rate: float
    target: int
    peak_mib: float
    features: tuple
    changes: int = 0


def p95(values):
    return sorted(values)[ceil(.95 * len(values)) - 1]


class Aimd:
    """Approximate the three gates in c82892d, using simulated samples."""
    def __init__(self, packed=False, drain=False):
        self.warm = set()
        self.window = deque(maxlen=24)
        self.base = None
        self.last_shed = -inf
        self.packed = packed
        self.drain = drain
        self.completed = self.last_growth = 0

    def complete(self, slot, latency):
        self.completed += 1
        if slot not in self.warm:
            self.warm.add(slot)
            return
        self.window.append(latency)
        if len(self.window) == 4:
            self.base = p95(self.window)

    def sample(self, now, width, active, cpu, memory):
        ratio = p95(self.window) / self.base if self.base else 1.
        emergency = memory >= .78 or ratio >= 2.5
        if emergency or (cpu > .94 and not (self.drain and active > width)):
            if now - self.last_shed < 1.5:
                return width
            self.last_shed = now
            return max(1, width // 2 if emergency else width - 1)
        if memory >= .65 or cpu >= .86 or ratio >= 1.8:
            return width
        if active < width or (self.packed and self.completed == self.last_growth):
            return width
        self.last_growth = self.completed
        return width + 1


FEATURES = ('constant', 'cpu_busy', 'memory_fill', 'p95_deadline', 'remote_share',
            'tail_spread', 'log_headroom', 'log_suite_waves', 'log_cores')


def observe(world, width, total, now, busy, latencies, remote):
    avg = fmean(latencies)
    tail = p95(latencies)
    return (1., busy / (now * world.cores), world.memory(width) / world.ram,
            tail / world.timeout, fmean(remote) / avg, tail / avg - 1,
            log2(world.limit / width), log2(total / width), log2(world.cores))


@dataclass(frozen=True)
class View:
    elapsed: float
    done: int
    queued: int
    initial: int
    target: int
    limit: int
    signals: tuple


class Sample(NamedTuple):
    now: float
    done: int
    queued: int
    active: int
    target: int
    initial: int
    limit: int
    cpu: float
    stall: float
    memory: float
    age: float
    waiting: int
    request_age: float
    occupied_seconds: float


def run(world, jobs, width, multiplier=None, trace=None, adaptive=False, policy=None, control=None,
        dispatch=None):
    """Replay a fixed job list. An explicit width bypasses the guard for stress tests."""
    if not jobs or width < 1 or min(world.cores, world.servers, world.after_servers,
                                     world.timeout, world.per_job) <= 0:
        raise ValueError('expected jobs and positive capacities')
    if any(j.cpu <= 0 or j.service <= 0 or j.delay < 0 for j in jobs):
        raise ValueError('nonpositive work or negative delay')
    if sum((bool(adaptive), multiplier is not None, policy is not None, control is not None)) > 1:
        raise ValueError('select one policy')
    aimd = adaptive if isinstance(adaptive, Aimd) else (Aimd() if adaptive else None)
    period = .25 if aimd else (1. if control else inf)
    tick = period
    stalled = occupied = 0.
    changes = 0
    now = busy = last_busy = 0.
    target = width
    peak = world.base
    change, servers = world.change_at, world.servers
    features = ()
    latencies, remote = [], []
    previous = 0
    next_decision = width
    previous_time = previous_busy = 0.
    started, slots = {}, set()
    pending = 0
    queue = dict.fromkeys(range(len(jobs))) if dispatch else None
    # Completion times are measured on three virtual clocks. Changing the
    # sharing rate advances the clock rather than rewriting every job's work.
    cpu, wait, app = [], [], []
    local_clock = server_clock = 0.
    request_start, response = {}, {}

    def finish(reason):
        return Result(reason, now, 60 * len(jobs) / now if reason == 'ok' else 0.,
                      target, peak, features, changes)

    while pending < len(jobs) or started:
        while pending < len(jobs) and len(started) < target:
            i = pending
            if dispatch:
                active = tuple(started)
                ready = dispatch.eligible(queue, active)
                if not ready:
                    if started:
                        break
                    raise ValueError('blocked queue')
                i = dispatch.pick(ready, active)
                if i not in queue or i not in ready:
                    raise ValueError('job not pending and eligible')
                del queue[i]
            slot = next(i for i in range(target) if i not in slots)
            slots.add(slot)
            started[i] = (now, slot)
            heappush(cpu, (local_clock + jobs[i].cpu / 2, i, False))
            pending += 1
        memory = world.memory(len(started))
        peak = max(peak, memory)
        if memory > world.ram:
            return finish('memory')

        slowdown = 1 + world.contention * max(0., log2(len(started) / 8))
        local_rate = min(1., world.cores / len(cpu)) / slowdown if cpu else 0.
        server_rate = min(1., servers / len(app)) if app else 0.
        cpu_end = now + (cpu[0][0] - local_clock) / local_rate if cpu else inf
        app_end = now + (app[0][0] - server_clock) / server_rate if app else inf
        deadline = next(iter(started.values()))[0] + world.timeout
        at = min(cpu_end, wait[0][0] if wait else inf, app_end, change, tick, deadline)
        dt = max(0., at - now)
        local_clock += dt * local_rate
        server_clock += dt * server_rate
        busy += dt * local_rate * len(cpu) * slowdown
        if control:
            occupied += dt * len(started)
            if len(cpu) > world.cores:
                stalled += dt
        now += dt
        if now >= change:
            servers, change = world.after_servers, inf
        while wait and wait[0][0] <= now + 1e-9:
            _, i = heappop(wait)
            heappush(app, (server_clock + jobs[i].service, i))
        while app and app[0][0] <= server_clock + 1e-9:
            _, i = heappop(app)
            response[i] = now - request_start.pop(i)
            heappush(cpu, (local_clock + jobs[i].cpu / 2, i, True))
        while cpu and cpu[0][0] <= local_clock + 1e-9:
            _, i, final = heappop(cpu)
            if not final:
                request_start[i] = now
                heappush(wait, (now + jobs[i].delay, i))
                continue
            start, slot = started.pop(i)
            slots.remove(slot)
            latencies.append(now - start)
            if dispatch:
                dispatch.complete(i,now-start)
            remote.append(response.pop(i))
            if aimd:
                aimd.complete(slot, now - start)
            if trace is not None:
                trace.append(dict(id=i, slot=slot, start=start, end=now, remote=remote[-1]))
        if started and now >= next(iter(started.values()))[0] + world.timeout:
            return finish('timeout')
        before = target
        if not features and len(latencies) >= width:
            features = observe(world, width, len(jobs), now, busy, latencies, remote)
            if multiplier is not None:
                target = min(world.limit, max(1, ceil(width * multiplier)))
        if policy is not None and pending < len(jobs) and len(latencies) >= next_decision:
            recent = latencies[previous:]
            avg, tail = fmean(recent), p95(recent)
            oldest = now - next(iter(started.values()))[0] if started else 0.
            done = len(latencies)
            signals = ((busy - previous_busy) / ((now - previous_time) * world.cores),
                       memory / world.ram, tail / world.timeout, fmean(remote[previous:]) / avg,
                       tail / avg - 1, log2(world.limit / width), log2((len(jobs)-done) / width),
                       log2(world.cores), log2(target / width), oldest / world.timeout,
                       done / len(jobs))
            view = View(now, done, len(jobs) - pending, width, target, world.limit, signals)
            target = min(world.limit, max(1, int(policy(view))))
            previous, previous_time, previous_busy = done, now, busy
            next_decision = done + max(8, width)
        if now >= tick:
            usage = (busy - last_busy) / (period * world.cores)
            if aimd and started:
                target = min(world.limit, aimd.sample(now, target, len(started), usage,
                                                      memory / world.ram))
            elif control and pending < len(jobs):
                age = now - next(iter(started.values()))[0] if started else 0.
                oldest = now - next(iter(request_start.values()), now)
                sample = Sample(now, len(latencies), len(jobs)-pending, len(started),
                                target, width, world.limit, usage, stalled / period,
                                world.memory(len(started)) / world.ram, age / world.timeout,
                                len(request_start), oldest / world.timeout, occupied)
                target = min(world.limit, max(1, int(control(sample))))
                stalled = 0.
            tick += period
            last_busy = busy
        changes += before != target
    return finish('ok')
