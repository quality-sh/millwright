const fs = require('node:fs');

// The JSON reporter can merge repeated tests under the first spec ID.
// Capture Playwright's actual execution IDs before serialization.
module.exports = class RepeatIds {
  onBegin(_config, suite) {
    const groups = new Map();
    for (const test of suite.allTests()) {
      const key = JSON.stringify(test.titlePath());
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)[test.repeatEachIndex] = test.id;
    }
    const ids = Object.fromEntries([...groups.values()].map(group => [group[0], group]));
    fs.writeFileSync(`${process.env.PLAYWRIGHT_JSON_OUTPUT_FILE}.ids`, JSON.stringify(ids));
  }
};
