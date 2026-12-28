"""The only allowed command on the SUT's ephemeral SSH server."""
from pathlib import Path
import json
import sys

out = Path(sys.argv[1])
group = Path("/sys/fs/cgroup/app")
for line in sys.stdin:
    command = line.strip()
    if command == "stop":
        (out / "done").touch()
        print("done")
        break
    if command != "stat":
        break
    values = {}
    for name in ("cpu.stat", "memory.events"):
        for row in (group / name).read_text().splitlines():
            key, value = row.split()
            values[key] = int(value)
    values["boot"] = (out / "boot").read_text().strip()
    with (out / "meter.jsonl").open("a") as log:
        print(json.dumps(values), file=log)
    print(json.dumps(values))
