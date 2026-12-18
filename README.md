# RareCandyExporter

Exports a [rarecandy.com](https://rarecandy.com) profile's card portfolio to a
CSV formatted for import into PulseTCG.

## How it works

rarecandy.com's own pages load a profile's portfolio from the site's
GraphQL API (`https://graph.rarecandy.com/graphql`), which answers for any
public profile by username, with no login. The tool asks it for two lists:

- **`UserPortfolioProducts`**: what the portfolio grid shows, one result
  per card with its total quantity and price.
- **`SearchPortfolioItems`**: what a card page's "In Your Collection" panel
  shows, one result per card, print finish and condition. This is how
  MEGA Dream ex's reverse holos are told apart (see below).

Each card's items have to add up to its quantity, and each list has to
come to the total the API gives for it. If they don't, the lists are
loaded again in another order and with smaller pages. If the API still
fails, the tool falls back to scraping the portfolio page in headless
Chrome (via [Puppeteer](https://pptr.dev/)): it scrolls until every card
has loaded, reads the card tiles, and checks the count against the "N
cards" total in the profile header. `--scrape` uses that method from the
start.

The whole export takes well under a minute through the API. Scraping
takes several minutes, more with `--m2a-variants`.

## Installation

```bash
npm install
```

This also downloads a bundled Chromium build for Puppeteer (a one-time,
~200MB download).

## Usage

```bash
node export.js <profile-name-or-url> <output.csv> [--language <lang>] [--currency <code>] [--headful] [--m2a-variants] [--cookies <file>] [--scrape]
```

Examples:

```bash
node export.js Earlyflash earlyflash.csv
node export.js https://rarecandy.com/profile/Earlyflash?tab=portfolio earlyflash.csv
node export.js Earlyflash earlyflash.csv --language English
node export.js Earlyflash earlyflash.csv --currency GBP
node export.js Earlyflash earlyflash.csv --m2a-variants
```

### Arguments

- `<profile-name-or-url>` — either a bare rarecandy.com username (e.g.
  `Earlyflash`) or a full profile URL. The portfolio tab is selected
  automatically either way.
- `<output.csv>` — path to write the CSV to.

### Flags

- `--language <lang>` — each card's `Language` column is normally detected
  automatically, per card (see below), so a profile with a mix of English
  and Japanese cards is exported correctly without this flag. It's only
  used as a fallback for the (uncommon) cards where detection isn't
  possible — e.g. non-Pokémon games on the site, or a card with no image.
  Defaults to `Japanese` for that fallback case.
- `--currency <code>` — converts every row's **Purchase Price** into the
  given ISO 4217 currency code (e.g. `GBP`), fetching a live exchange rate
  from a free conversion service. Defaults to `USD`, rarecandy.com's native
  currency, in which case no conversion happens. Useful for import targets
  that assume the price column is in a specific currency (e.g. GBP) rather
  than always USD.
- `--headful` — run the browser with a visible window instead of headless,
  when the portfolio is scraped (`--scrape`, or when the API fails). Useful
  for debugging, and for signing in (see below).
- `--m2a-variants` (optional, off by default) — gives MEGA Dream ex
  (Japanese set code M2a) cards numbered #1–193 a row per owned print
  finish. See [MEGA Dream ex variants](#mega-dream-ex-m2a-variants) below.
- `--cookies <file>` — where the login session used when scraping with
  `--m2a-variants` is cached. Defaults to `.rarecandy-session.json` in the
  current directory (already git-ignored).
- `--scrape` — skip the API and scrape the portfolio page in a browser,
  the way the tool worked before it used the API.

## MEGA Dream ex (M2a) variants

Most sets on rarecandy.com sell each card in a single print finish, so one
row per card with its total quantity is enough. MEGA Dream ex (M2a) is the
exception: its base-set cards (#1–193) can exist as **Normal**, **Energy
Reverse Holofoil**, and a card-specific "*something* Ball Reverse
Holofoil" (e.g. Love Ball, Quick Ball, Friend Ball, or Rocket; it varies
per card). Cards #194 onwards (SAR/S/etc. chase cards) only ever come in
one finish, so they keep one row each.

With `--m2a-variants`, each owned M2a base-set card gets one row per finish
and condition, with that finish's price each and its quantity, instead of
one row for all its copies:

```bash
node export.js Earlyflash earlyflash.csv --m2a-variants
```

Through the API that needs no login: `SearchPortfolioItems` lists every
finish for anyone. Only when the tool falls back to scraping does it need
one. The grid never shows finishes, so scraping reads them from the "In
Your Collection" panel on each card's own page, which shows only the
signed-in account's own cards, and so needs signing in to rarecandy.com as
the profile owner. To sign in, run:

```bash
node export.js Earlyflash earlyflash.csv --m2a-variants --scrape --headful
```

A visible browser window opens straight away, before any scraping starts;
log in at your own pace (there's no timeout), then press Enter in the
terminal to continue — or type `skip` to export without variant data. The
login session is cached in `.rarecandy-session.json`. It lasts 7 days, and
every `--m2a-variants` run renews it for another 7, API or not, so it's
still good if a later run has to scrape. It only needs doing again after a
week without a run, or if rarecandy.com stops renewing it (its refresh
token is dated to last 30 days from logging in).

## Output format

The CSV matches PulseTCG's import schema:

```
Product Name,Set Name,Purchase Date,Card Number,Language,Material/Finish,Grading Company,Grade,Purchase Price,Quantity,Promo Info,Rarity,Notes
```

Notes on specific columns:

- **Language** is each card's print language as rarecandy.com lists it.
  When scraping, it's read from the card's tile image instead:
  rarecandy.com's card images are scrydex.com URLs that mark non-English
  prints with a language code right before the card number (e.g.
  `.../pokemon/sv6a_ja-76/large` for a Japanese print vs
  `.../pokemon/sv10-s3/large`, no `_ja`, for an English one). Cards where
  neither works (e.g. a card with no image) fall back to the `--language`
  flag.
- **Purchase Price** is rarecandy.com's current market value for the
  card's copies (its price times the quantity, as the grid shows it), not
  what you actually paid for them. MEGA Dream ex finish rows (see above)
  give their finish's price for one copy instead. It's quoted in USD unless
  `--currency` is given, in which case it's converted (see above); the
  column itself never states which currency it's in, so match whatever
  your import target expects.
- **Material/Finish** is blank for every card except MEGA Dream ex (M2a)
  base-set cards when run with `--m2a-variants` (see above), where it holds
  the print finish (e.g. `Normal`, `Energy Reverse Holofoil`, `Love Ball
  Reverse Holofoil`). Those same rows also get `Condition: NM` (or
  whatever condition rarecandy.com lists) appended to **Notes**; everyone
  else's rows leave **Notes** blank.
- **Purchase Date**, **Grading Company**, **Grade**, and **Promo Info**
  are always left blank — this data isn't shown anywhere the tool reads.
- **Rarity** is rarecandy.com's short code for the card's rarity (e.g. `C`,
  `U`, `R`, `AR`, `SAR`): the initials of the rarity's name, as the grid
  shows it ("Special Art Rare" is `SAR`).
- Each row represents one unique card/variant; duplicates are represented
  via the **Quantity** column rather than repeated rows.

## Requirements

- Node.js 18+

## How this was built

This tool was built with [Claude Code](https://claude.com/claude-code),
Anthropic's CLI coding agent, working interactively with the repo owner.

The process: Claude first used its Chrome browser automation to manually
open a rarecandy.com profile and figure out how to get the full card list
out of it. That involved a few dead ends — trying to read the site's
internal GraphQL API by hooking `fetch` and inspecting network traffic —
before landing on the approach that actually worked: scrolling the page
to trigger its lazy-loading and reading the rendered card tiles straight
out of the DOM. Once that was proven out by hand, Claude turned it into
this standalone script (swapping the interactive browser session for
Puppeteer-driven headless Chrome) so it could be run repeatedly from the
command line instead of walked through manually each time.

In December 2026 the API won after all: logging the requests a card page
makes turned up `SearchPortfolioItems`, which lists every owned copy with
its finish for any public profile, and the grid's own
`UserPortfolioProducts` answers the same way. Reading those replaced
scrolling the grid and opening each MEGA Dream ex card's page, which kept
breaking whenever the site changed, and scraping stayed as the fallback.

An earlier Python-based implementation of this same idea lived in this
repo first but didn't work reliably; it was deleted and replaced with
this version.
