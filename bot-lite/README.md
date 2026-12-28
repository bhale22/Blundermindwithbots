# bot-lite: plain Maia bots without a browser

Hosts several plain Maia Lichess bots in one Node process. Each bot gets a
stand-in page (jsdom) running the site's own scripts, so strength, timing,
chat commands, takebacks and "next game" behave as on the site. All bots share
one copy of Maia.

|                 | `bot-runner/` (browser) | `bot-lite/`            |
| --------------- | ----------------------- | ---------------------- |
| Which bots      | any                     | plain Maia only        |
| Memory          | 0.7–0.9 GB **each**     | about 250–400 MB for 5, or for one bot playing 5 games |

Plain Maia means engine Maia 3, no Conviction and no personality settings. Any
other bot is refused with a line in the log. Each bot plays one game at a
time unless told otherwise.

## Several games at once

Set `BM_GAMES_<NAME>` (for M3, `BM_GAMES_BLUNDERMIND_M3=5`; up to 10). The bot
then gets a page per game, and `desk.mjs` holds its one Lichess event stream
and hands each challenge to a free page. What a player asked for in the chat
follows them to whichever page takes their next game. With more than one game,
"next", its rematch limits and the 45-minute cap are off, and a challenge that
finds every page busy is declined with "later".

## Bot files

The same ones `bot-runner/` uses, made the same way:

    node bot-runner/runner.mjs setup <name>   # build the bot, connect, close
    node bot-runner/runner.mjs env <name>     # copies the BM_BOT_<NAME> value

Each bot needs its own Lichess bot account. **A bot must be hosted in one place
only**: take its variable out of the browser runner's service when you add it
here.

## Run it here

    npm install --prefix bot-lite
    node bot-lite/runner.mjs blundermind-m3   # no names = every plain Maia bot

## Railway

1. New empty service. Set `RAILWAY_DOCKERFILE_PATH=/bot-lite/Dockerfile`, then
   connect the repo. Watch path `/bot-lite/**`.
2. Delete `BM_BOT_BLUNDERMIND_M3` from the browser runner's service and deploy
   that first.
3. Add `BM_BOT_BLUNDERMIND_M3` (sealed) here, and one variable per further bot.
   Restart policy: Always. Add `BM_GAMES_BLUNDERMIND_M3` = `5`.

A new deploy of the site is picked up within 10 minutes, between games. No
volume is needed: Maia (23 MB) is downloaded again after a redeploy.

## Test

With the dev server on :3100: `node scripts/verify-bot-lite.mjs`
