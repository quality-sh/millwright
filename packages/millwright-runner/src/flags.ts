const separator = process.argv.indexOf('--', 2);
export const flags = process.argv.slice(2, separator < 0 ? undefined : separator);
