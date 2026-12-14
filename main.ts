// Pump Paper Sprint bot: tape-momentum entries, pyramiding, hard exits.
// Strategy lives in strategy.ts; the wire shim is vendored from the kit SDK.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
