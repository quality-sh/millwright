type Project = { id: string; dependencies?: string[]; teardown?: string };

function reachable(edges: Map<string, Set<string>>, roots: Iterable<string>) {
  const found = new Set(roots);
  for (const id of found) {
    for (const next of edges.get(id) ?? []) found.add(next);
  }
  return found;
}

export function prerequisites(projects: Project[], roots: Iterable<string>) {
  const edges = new Map(projects.map(p => [p.id, new Set(p.dependencies)]));
  for (const p of projects) {
    if (p.teardown) edges.get(p.id)!.add(p.teardown);
  }
  return reachable(edges, [...roots].flatMap(id => [...edges.get(id)!]));
}

export function environmentSources(projects: Project[], running: Set<string>) {
  const sources = new Map<string, string[]>();
  for (const p of projects) {
    const owners = projects.filter(owner => owner.teardown === p.id).map(owner => owner.id);
    const inputs = [...(p.dependencies ?? []), ...owners];
    sources.set(p.id, inputs.flatMap(id => running.has(id) ? [id] : sources.get(id) ?? []));
  }
  return sources;
}

export function workerEnvironment(base: NodeJS.ProcessEnv, changes: NodeJS.ProcessEnv = {}) {
  const env = { ...base, ...changes };
  for (const key of Object.keys(changes)) {
    if (changes[key] === undefined) delete env[key];
  }
  return env;
}

export function stages(projects: Project[]) {
  const followers = new Map(projects.map(p => [p.id, new Set<string>()]));
  const waiting = new Map(projects.map(p => [p.id, new Set(p.dependencies)]));
  for (const p of projects) {
    for (const dep of p.dependencies ?? []) followers.get(dep)!.add(p.id);
    if (p.teardown) followers.get(p.id)!.add(p.teardown);
  }
  for (const p of projects) {
    if (!p.teardown) continue;
    const before = waiting.get(p.teardown)!;
    for (const id of reachable(followers, [p.id])) {
      if (id !== p.teardown) before.add(id);
    }
  }
  const levels = new Map<string, number>();
  for (let phase = 0; waiting.size; phase++) {
    const ready = [...waiting].filter(([, deps]) => [...deps].every(dep => levels.has(dep)));
    if (!ready.length) break;
    for (const [id] of ready) {
      levels.set(id, phase);
      waiting.delete(id);
    }
  }
  return levels;
}
