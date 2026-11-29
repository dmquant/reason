#!/usr/bin/env node
process.removeAllListeners('warning');
process.on('warning', (w) => { if (w.name !== 'ExperimentalWarning') console.warn(w); });
const { main } = await import('../core/cli.ts');
await main(process.argv.slice(2));
