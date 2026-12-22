import { main, realDeps } from './cli.ts';

process.exitCode = await main(process.argv.slice(2), realDeps());
