// CleanScalp — entrypoint for the Pump.fun Sharpe Sprint bounty.
//
// The strategy lives in strategy.ts (written fresh for this entry); this file only wires it to
// the kit's protocol shim. The bot speaks agent-fun/replay/v2 on stdin/stdout: the shim reads
// one JSON line per batch from the harness, keeps the account, positions and curve reserves
// current, and writes exactly one reply per batch with the orders decided on that slot.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
