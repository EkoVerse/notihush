import { main } from './action.ts';

process.exitCode = await main({ env: process.env, out: (line) => console.log(line) });
