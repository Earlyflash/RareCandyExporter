#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
// puppeteer is ESM-only as of v25, so it's loaded via dynamic import() at the
// point of use instead of require().

// MEGA Dream ex (Japanese set code "M2a") is the only set on the site that
// currently sells common/uncommon cards in multiple print finishes (Normal,
// Energy Reverse Holofoil, and a card-specific "<Something> Ball Reverse
// Holofoil"). The portfolio grid collapses all of a card's owned copies —
// regardless of finish — into a single tile with just a summed quantity, so
// that breakdown has to be fetched per-card from the card's own detail page
// instead. Only cards #1-193 are the base set; #194+ are SAR/S/etc. chase
// cards that only ever exist in one finish, so they're skipped.
const M2A_SET_HREF_SEGMENT = '/pokemon/sets/mega-dream-ex/';
const M2A_BASE_SET_MAX_NUMBER = 193;

function printUsageAndExit(code) {
  console.error(
    'Usage: node export.js <profile-name-or-url> <output.csv> [--language <lang>] [--currency <code>] [--headful] [--m2a-variants] [--cookies <file>]\n' +
    '\n' +
    'Examples:\n' +
    '  node export.js Earlyflash earlyflash.csv\n' +
    '  node export.js https://rarecandy.com/profile/Earlyflash?tab=portfolio earlyflash.csv\n' +
    '  node export.js Earlyflash earlyflash.csv --language English\n' +
    '  node export.js Earlyflash earlyflash.csv --currency GBP\n' +
    '  node export.js Earlyflash earlyflash.csv --m2a-variants --headful\n' +
    '\n' +
    '--currency <code> (optional, defaults to USD, rarecandy.com\'s native\n' +
    'currency) converts every Purchase Price into the given ISO 4217 code\n' +
    '(e.g. GBP) using a live exchange rate, for imports that assume the\n' +
    'price column is in a specific currency rather than always USD.\n' +
    '\n' +
    '--language <lang> (optional, defaults to Japanese) is only used as a\n' +
    'fallback for cards whose print language can\'t be auto-detected from\n' +
    'their card image (e.g. non-Pokemon games, or a card with no image).\n' +
    'Most cards get their Language column set automatically per-card, so a\n' +
    'profile with a mix of English and Japanese cards is exported correctly\n' +
    'without needing this flag at all.\n' +
    '\n' +
    '--m2a-variants (optional, off by default) enriches MEGA Dream ex (M2a)\n' +
    'cards #1-193 with their per-variant finish (Normal / Energy Reverse\n' +
    'Holofoil / Ball Reverse Holofoil) by visiting each owned card\'s page.\n' +
    'That requires being signed in to rarecandy.com as the profile owner —\n' +
    'combine with --headful the first time to log in interactively; the\n' +
    'session is then cached in the --cookies file for subsequent runs.\n'
  );
  process.exit(code);
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const positional = [];
  const flags = { language: 'Japanese', currency: 'USD', headful: false, m2aVariants: false, cookiesFile: '.rarecandy-session.json' };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--language') {
      flags.language = args[++i];
    } else if (a === '--currency') {
      flags.currency = (args[++i] || '').toUpperCase();
    } else if (a === '--headful') {
      flags.headful = true;
    } else if (a === '--m2a-variants') {
      flags.m2aVariants = true;
    } else if (a === '--cookies') {
      flags.cookiesFile = args[++i];
    } else if (a === '--help' || a === '-h') {
      printUsageAndExit(0);
    } else {
      positional.push(a);
    }
  }

  if (positional.length < 2) printUsageAndExit(1);
  if (!/^[A-Z]{3}$/.test(flags.currency)) {
    console.error(`Invalid --currency "${flags.currency}": expected a 3-letter ISO 4217 code, e.g. GBP.\n`);
    printUsageAndExit(1);
  }
  return { profileOrUrl: positional[0], outCsv: positional[1], ...flags };
}

function buildPortfolioUrl(profileOrUrl) {
  let url;
  if (/^https?:\/\//i.test(profileOrUrl)) {
    url = new URL(profileOrUrl);
  } else {
    url = new URL(`https://rarecandy.com/profile/${encodeURIComponent(profileOrUrl)}`);
  }
  url.searchParams.set('tab', 'portfolio');
  return url.toString();
}

// Card tile links follow /<game>/sets/<setSlug>/<cardSlug>/<id> across all
// TCGs on the site (pokemon, magic, lorcana, gundam, ...), so match on path
// shape rather than hardcoding a game segment. These run inside the page
// context via page.evaluate, so the check is duplicated rather than shared.
//
// This also sums quantities (not just unique link count) because that's
// what the profile header's "N cards" total actually counts, and it's the
// metric autoScrollUntilStable needs to compare against that target.
function scrollProgressInPage() {
  function isCardLinkInPage(href) {
    try {
      const u = new URL(href, 'https://rarecandy.com');
      const parts = u.pathname.split('/').filter(Boolean);
      return parts.length === 5 && parts[1] === 'sets';
    } catch {
      return false;
    }
  }
  window.scrollTo(0, document.body.scrollHeight);
  // A card can show up twice while the grid loads (see extractCards), so
  // count each card link once.
  const seen = new Set();
  const links = Array.from(document.querySelectorAll('a[href]')).filter((a) => {
    const href = a.getAttribute('href');
    if (!isCardLinkInPage(href) || seen.has(href)) return false;
    seen.add(href);
    return true;
  });
  let qty = 0;
  for (const a of links) {
    // The quantity is the tile's last line when there is one; reading it by
    // position breaks whenever the site adds or drops a line (e.g. the "·"
    // separator before the card number), so match it by shape instead.
    const lines = a.innerText.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
    const last = lines[lines.length - 1] || '';
    qty += /^\d+$/.test(last) && lines.length > 1 ? parseInt(last, 10) : 1;
  }
  return { count: links.length, qty };
}

async function autoScrollUntilStable(page, { maxIterations = 600, stableRounds = 6, waitMs = 700, initialLoadGraceRounds = 40, targetQty = null, targetMaxQty = targetQty, maxStableRetries = 20 } = {}) {
  let last = -1;
  let lastQty = -1;
  let stable = 0;
  let stableRetries = 0;
  for (let i = 0; i < maxIterations; i++) {
    const { count, qty } = await page.evaluate(scrollProgressInPage);

    if (count === 0 && last <= 0) {
      // The card grid loads via an async GraphQL call that can take several
      // seconds after the page itself settles. A run of zero counts here
      // means "hasn't loaded yet", not "finished scrolling" — don't let it
      // satisfy the stability check. Give it a grace window before giving up.
      if (i >= initialLoadGraceRounds) break;
    } else if (targetMaxQty != null && qty >= targetMaxQty) {
      // Only stop early once past the most the header's total can mean: an
      // abbreviated total ("1.81K" is 1,805-1,814) reached at its bottom end
      // can still have cards to come, and the last of them, sorted after
      // every priced card, are the ones with no price (e.g. basic Energy).
      last = count;
      break;
    } else if (count === last) {
      stable++;
      if (stable > stableRounds) {
        if (targetQty != null && qty < targetQty && stableRetries < maxStableRetries) {
          // The count held steady, but we're still short of the header's
          // declared total — the lazy-load fetch may have stalled rather
          // than finished. Nudge it by scrolling up and back down instead
          // of giving up, and give it another stability window.
          stableRetries++;
          stable = 0;
          await page.evaluate(() => window.scrollTo(0, Math.max(0, document.body.scrollHeight - 3000)));
          await new Promise((r) => setTimeout(r, waitMs));
          last = count;
          lastQty = qty;
          continue;
        }
        break;
      }
    } else {
      stable = 0;
      stableRetries = 0;
    }
    last = count;
    lastQty = qty;
    await new Promise((r) => setTimeout(r, waitMs));
  }
  return last;
}

async function extractCards(page) {
  const { duplicates, cards } = await page.evaluate(() => {
    function isCardLinkInPage(href) {
      try {
        const u = new URL(href, 'https://rarecandy.com');
        const parts = u.pathname.split('/').filter(Boolean);
        return parts.length === 5 && parts[1] === 'sets';
      } catch {
        return false;
      }
    }
    // The grid loads in pages ordered by price, so when prices update while
    // it loads a card can move across a page boundary and be shown twice
    // (each tile already sums every copy of its card). Keep its first tile
    // only, or the total overshoots the header's and the export fails.
    const seen = new Set();
    let duplicates = 0;
    const links = Array.from(document.querySelectorAll('a[href]')).filter((a) => {
      const href = a.getAttribute('href');
      if (!isCardLinkInPage(href)) return false;
      if (seen.has(href)) { duplicates++; return false; }
      seen.add(href);
      return true;
    });
    return { duplicates, cards: links.map((a) => {
      const img = a.querySelector('img');
      return {
        href: a.getAttribute('href'),
        lines: a.innerText.split('\n').filter((l) => l.length > 0),
        imgSrc: img ? img.getAttribute('src') : null,
      };
    }) };
  });
  if (duplicates > 0) console.warn(`Skipped ${duplicates} card tile(s) shown twice.`);
  return cards;
}

// Returns the profile header's "N cards" total as a { min, max } range, or
// null if it can't be found. Under 1,000 the header shows the exact count
// ("925"), but from 1,000 up it abbreviates ("1.64K"), which only pins the
// total down to the range that rounds to it (1,635-1,644).
async function extractDeclaredTotal(page) {
  const text = await page.evaluate(() => document.body.innerText);
  return parseDeclaredTotal(text);
}

function parseDeclaredTotal(text) {
  const m = text.match(/([\d,]+(?:\.(\d+))?)\s*([KM])?\s*\n\s*cards/i);
  if (!m) return null;
  const value = parseFloat(m[1].replace(/,/g, ''));
  if (!m[3]) return { min: value, max: value };
  const scale = m[3].toUpperCase() === 'M' ? 1e6 : 1e3;
  const half = (scale / 10 ** (m[2] ? m[2].length : 0)) / 2;
  return {
    min: Math.ceil(value * scale - half),
    max: Math.ceil(value * scale + half) - 1,
  };
}

function parseCardEntry(lines) {
  // A tile's lines change order whenever rarecandy.com restyles its cards:
  // until December 2026 they were
  //   [Name, $Price, SetName, "·", "#Number[ Rarity]", Rarity, Quantity]
  // and since 5 December 2026 they are
  //   [Name, "#Number", Rarity, SetName, $Price, Quantity].
  // Most lines are optional too: untracked cards (e.g. basic Energy) have no
  // number or rarity and may show "N/A" for the price, and sealed products
  // have only a name, set, price and quantity. So read every line by its
  // shape rather than its position: the name is first, the quantity is the
  // last line when it's a bare number, the price starts with "$" (or is
  // "N/A"), the number starts with "#". Of the lines left, the rarity is the
  // one right after the number (both layouts put it there) when there are two;
  // a lone one left over is the set.
  //
  // Separator-only lines ("·") carry no data, so drop them first.
  lines = lines.map((l) => l.trim()).filter((l) => l.length > 0 && !/^[·•|\-–—]+$/.test(l));
  const name = lines[0] || '';
  const rest = lines.slice(1);

  let qty = '1';
  if (rest.length > 0 && /^\d+$/.test(rest[rest.length - 1])) {
    qty = rest.pop();
  }

  let price = '';
  let cardNumber = '';
  let rarity = '';
  let numberAt = -1;
  const others = [];
  for (const line of rest) {
    if (line.startsWith('$')) {
      price = line.replace('$', '').replace(/,/g, '').trim();
    } else if (/^N\/?A$/i.test(line)) {
      // No market price.
    } else if (line.startsWith('#') && numberAt < 0) {
      const m = line.match(/^#(\S+)\s*(\S*)$/);
      cardNumber = m ? m[1] : line.slice(1).trim();
      rarity = m ? m[2] : '';
      numberAt = others.length;
    } else {
      others.push(line);
    }
  }

  let setName = '';
  if (!rarity && numberAt >= 0 && others.length >= 2 && numberAt < others.length) {
    rarity = others.splice(numberAt, 1)[0];
  }
  setName = others.join(' ').trim();

  return { name, setName, cardNumber, rarity, quantity: qty, price };
}

// rarecandy.com's card images are proxied Next.js Image URLs wrapping a
// scrydex.com source, e.g. ".../pokemon/sv6a_ja-76/large" for a Japanese
// print vs ".../pokemon/sv10-s3/large" (no "_ja") for an English one — that
// "_<lang>" segment right before the card number is scrydex's print-language
// marker (absent means English, its default). This lets language be detected
// per card from the tile itself, rather than assumed to be uniform across a
// whole profile. Returns null (caller should fall back to --language) when
// the image URL doesn't match this shape at all, e.g. a non-Pokémon game
// that doesn't use scrydex images, or a card with no image.
const IMAGE_LANGUAGE_CODE_NAMES = {
  en: 'English',
  ja: 'Japanese',
  ko: 'Korean',
  zh: 'Chinese',
  de: 'German',
  fr: 'French',
  it: 'Italian',
  es: 'Spanish',
  pt: 'Portuguese',
  nl: 'Dutch',
  pl: 'Polish',
  ru: 'Russian',
  id: 'Indonesian',
  th: 'Thai',
};

function detectLanguageFromImageSrc(src) {
  if (!src) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(src);
  } catch {
    decoded = src;
  }
  const m = decoded.match(/scrydex\.com\/[a-z]+\/[a-zA-Z0-9]+?(?:_([a-z]{2}))?-/i);
  if (!m) return null;
  const code = (m[1] || 'en').toLowerCase();
  return IMAGE_LANGUAGE_CODE_NAMES[code] || code.toUpperCase();
}

function isM2aBaseSetCard(row) {
  if (!row.href || !row.href.includes(M2A_SET_HREF_SEGMENT)) return false;
  const num = parseInt(row.cardNumber, 10);
  return Number.isFinite(num) && num <= M2A_BASE_SET_MAX_NUMBER;
}

function isLoggedInInPage() {
  // The signed-out header always shows a literal "Sign In / Up" link; nothing
  // else on these card pages produces that text, so its absence is a cheap
  // and reliable enough signed-in check without depending on brittle markup.
  return !/sign in\s*\/\s*up/i.test(document.body.innerText);
}

// Reads the "In Your Collection" panel on a card's own page, which — unlike
// the portfolio grid — breaks owned copies down per finish/condition. Only
// meaningful when the browser is signed in as the profile being exported;
// callers are responsible for confirming that first.
//
// The panel reads, one line each (December 2026):
//   In Your Collection / (3) / Owned /
//   NM • Energy Reverse Holofoil / $0.97 / ea / 1 / ... / Total $1.93 /
//   Market Value / ...price history dates like "9/11"...
// Its lines are read by their shape, not their position, and reading stops
// at the "Total" line: the page used to end the panel with "Market Price",
// and when that became "Market Value" the old reader ran on into the price
// history and counted its dates as copies (~90,000 cards on 2026-12-10).
// Returns { entries, declared } where declared is the "(N)" copy count, or
// null when the page has no such panel.
function ownedVariantsInPage() {
  const text = document.body.innerText;
  const startMarker = 'In Your Collection';
  const startIdx = text.indexOf(startMarker);
  if (startIdx === -1) return null;
  const afterStart = text.slice(startIdx + startMarker.length);
  const endIdx = afterStart.search(/Market (?:Value|Price)/);
  const section = endIdx === -1 ? afterStart : afterStart.slice(0, endIdx);
  const lines = section.split('\n').map((l) => l.trim()).filter(Boolean);

  if (lines.includes('None collected!')) return { entries: [], declared: 0 };

  let declared = null;
  const entries = [];
  for (let i = 0; i < lines.length && !/^Total\b/i.test(lines[i]); i++) {
    const count = lines[i].match(/^\((\d+)\)$/);
    if (count && declared == null) { declared = parseInt(count[1], 10); continue; }
    const m = lines[i].match(/^(\S+)\s*•\s*(.+)$/);
    if (!m) continue; // "Owned" and any other heading
    const entry = { condition: m[1], finish: m[2], price: '', quantity: 1 };
    let j = i + 1;
    if (/^\$/.test(lines[j] || '')) { entry.price = lines[j].replace('$', '').replace(/,/g, '').trim(); j++; }
    if (lines[j] === 'ea') j++;
    if (/^\d+$/.test(lines[j] || '')) { entry.quantity = parseInt(lines[j], 10); j++; }
    entries.push(entry);
    i = j - 1;
  }
  return { entries, declared };
}

function loadCookiesFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function saveCookiesFile(file, cookies) {
  fs.writeFileSync(file, JSON.stringify(cookies, null, 2));
}

// rarecandy.com's login token lasts 7 days, and its cookie disappears with it,
// so a session that's only reused needs a new --headful login every week.
// The site's own code swaps it for a new 7-day one with this request, which
// needs the refresh token (30 days from logging in) and the old login token
// both still there: without the latter it answers 401. Renewing on every run
// keeps the login going between runs less than a week apart.
const REFRESH_URL = 'https://auth.rarecandy.com/refresh';
const AUTH_COOKIE = 'auth_token_prod';
const REFRESH_COOKIE = 'refresh_token_prod';

// `cookies` with every cookie a response's Set-Cookie headers set updated.
function applySetCookies(cookies, setCookies, now = Date.now() / 1000) {
  const updated = cookies.map((c) => ({ ...c }));
  for (const header of setCookies) {
    const [pair, ...attrs] = header.split(';').map((s) => s.trim());
    const eq = pair.indexOf('=');
    const name = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    if (eq < 1 || !value) continue;
    const attr = (key) => {
      const found = attrs.find((a) => a.toLowerCase().startsWith(`${key}=`));
      return found && found.slice(key.length + 1);
    };
    const maxAge = parseInt(attr('max-age'), 10);
    const expires = Number.isNaN(maxAge) ? Date.parse(attr('expires')) / 1000 : now + maxAge;
    for (const c of updated) {
      // The site's cookies are for ".rarecandy.com"; leave a same-named
      // one for a single host alone.
      if (c.name !== name || !c.domain.startsWith('.')) continue;
      c.value = value;
      c.size = name.length + value.length;
      if (!Number.isNaN(expires)) c.expires = expires;
    }
  }
  return updated;
}

// Renews the saved login and saves it straight away, so a new refresh token
// isn't lost if the export fails later. Returns the cookies to use: the
// saved ones unchanged if it couldn't be renewed, as they may still work.
async function renewLogin(cookies, cookiesPath) {
  const now = Date.now() / 1000;
  const live = cookies.filter((c) => c.domain === '.rarecandy.com' && !(c.expires > 0 && c.expires <= now));
  if (![AUTH_COOKIE, REFRESH_COOKIE].every((name) => live.some((c) => c.name === name))) {
    console.warn('The saved rarecandy.com login has expired, so it can\'t be renewed.');
    return cookies;
  }
  try {
    const res = await fetch(REFRESH_URL, {
      method: 'POST',
      headers: {
        'X-Refresh-Request': '1',
        Origin: 'https://rarecandy.com',
        Cookie: live.map((c) => `${c.name}=${c.value}`).join('; '),
      },
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const setCookies = res.headers.getSetCookie();
    if (!setCookies.some((h) => h.startsWith(`${AUTH_COOKIE}=`))) throw new Error('no new login token in the reply');
    const renewed = applySetCookies(cookies, setCookies);
    saveCookiesFile(cookiesPath, renewed);
    const until = renewed.find((c) => c.name === AUTH_COOKIE && c.domain.startsWith('.')).expires;
    console.log(`Renewed the rarecandy.com login, now good until ${new Date(until * 1000).toISOString().slice(0, 10)}.`);
    return renewed;
  } catch (err) {
    console.warn(`Couldn't renew the rarecandy.com login (${err.message}); using it as it is.`);
    return cookies;
  }
}

function waitForEnter(promptText) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(promptText, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

// The portfolio page itself doesn't render the "Sign In / Up" header text,
// so sign-in has to be checked on a card page. Any card works; the first
// one in the grid is used since it's guaranteed to exist for this profile.
async function firstCardUrl(page, portfolioUrl) {
  await page.goto(portfolioUrl, { waitUntil: 'networkidle2', timeout: 60000 });
  const handle = await page.waitForFunction(() => {
    const a = Array.from(document.querySelectorAll('a[href]')).find((el) => {
      const parts = new URL(el.getAttribute('href'), 'https://rarecandy.com').pathname.split('/').filter(Boolean);
      return parts.length === 5 && parts[1] === 'sets';
    });
    return a ? a.getAttribute('href') : null;
  }, { timeout: 30000 });
  return new URL(await handle.jsonValue(), 'https://rarecandy.com').toString();
}

async function checkSignedIn(page, cardUrl) {
  // The user may have left the page mid-navigation (or on a login provider's
  // domain), so always reload the check page rather than evaluating in place,
  // and treat a context torn down by a late redirect as "not yet".
  try {
    await page.goto(cardUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await new Promise((r) => setTimeout(r, 800));
    return await page.evaluate(isLoggedInInPage);
  } catch {
    return false;
  }
}

// Signs `page`'s browser context in as the profile owner before the
// portfolio scrape starts, so in --headful mode the user can take as long as
// they like to log in without the scrape racing them (or their clicks
// navigating the scrape page away mid-scroll). Returns whether it succeeded.
async function signIn(page, { portfolioUrl, headful, cookiesPath }) {
  const savedCookies = loadCookiesFile(cookiesPath);
  if (savedCookies) await page.setCookie(...await renewLogin(savedCookies, cookiesPath));

  const cardUrl = await firstCardUrl(page, portfolioUrl);
  let loggedIn = await checkSignedIn(page, cardUrl);

  if (headful) {
    while (!loggedIn) {
      console.log('\nPlease sign in to rarecandy.com as the profile owner in the browser window. Take as long as you need.');
      const answer = await waitForEnter("Press Enter once you are signed in (or type 'skip' to export without M2a variant data): ");
      if (answer.trim().toLowerCase() === 'skip') break;
      loggedIn = await checkSignedIn(page, cardUrl);
      if (!loggedIn) console.log("That doesn't look signed in yet.");
    }
  }

  if (loggedIn) saveCookiesFile(cookiesPath, await page.cookies());
  return loggedIn;
}

// Returns a new rows array: for each M2a base-set row, replaces the single
// aggregated tile with one row per owned finish (accurate per-unit price and
// quantity instead of the portfolio grid's summed total). Rows with no
// readable breakdown are left untouched. Requires the page to already be
// signed in as the profile owner.
// How many times to load one card's page before giving up on the export.
const CARD_PAGE_TRIES = 3;

// True for the errors Puppeteer throws when the page loads a new document
// while a script is running in the old one. rarecandy.com's card pages
// sometimes do that on their own a moment after loading (a redirect or
// reload in the site's code), even headless with nobody at the browser:
// "Execution context was destroyed" at card 50 of 193 on 2026-11-29.
function isNavigationRace(err) {
  return /Execution context was destroyed|Cannot find context with specified id|detached Frame/i
    .test(String(err && err.message));
}

// True for a card page that didn't load in time ("Navigation timeout of
// 30000 ms exceeded", at card 9x of 193 on 2026-11-29); the next load
// usually works.
function isLoadTimeout(err) {
  return /Navigation timeout/i.test(String(err && err.message));
}

// One M2a card's owned variants (see ownedVariantsInPage), loading its page
// again if it doesn't load in time or changes document while being read.
async function readOwnedVariants(page, url) {
  for (let attempt = 1; ; attempt++) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      try {
        await page.waitForFunction(
          () => document.body.innerText.includes('In Your Collection'),
          { timeout: 15000 }
        );
      } catch (err) {
        if (isNavigationRace(err)) throw err;
        // Otherwise fall through — ownedVariantsInPage() below will return
        // null and the row is left as-is rather than aborting the whole
        // export over one card.
      }
      await new Promise((r) => setTimeout(r, 300));
      return await page.evaluate(ownedVariantsInPage);
    } catch (err) {
      const race = isNavigationRace(err);
      if (!(race || isLoadTimeout(err)) || attempt >= CARD_PAGE_TRIES) throw err;
      console.log(`  ...${url} ${race ? 'changed page while being read' : 'took too long to load'}; ` +
                  `loading it again (try ${attempt + 1} of ${CARD_PAGE_TRIES})`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

async function enrichM2aVariants(page, rows, { onProgress } = {}) {
  const targets = rows.filter(isM2aBaseSetCard);
  const expandedByHref = new Map();

  for (let i = 0; i < targets.length; i++) {
    const row = targets[i];
    const url = new URL(row.href, 'https://rarecandy.com').toString();
    const owned = await readOwnedVariants(page, url);
    const entries = owned && owned.entries;
    if (owned && owned.declared != null) {
      const read = entries.reduce((s, e) => s + e.quantity, 0);
      if (read !== owned.declared) {
        throw new Error(
          `${url} says ${owned.declared} cop${owned.declared === 1 ? 'y' : 'ies'} in "In Your Collection", ` +
          `but its finishes add up to ${read}. The card page's layout may have changed. Nothing was written.`
        );
      }
    }
    if (entries && entries.length > 0) {
      expandedByHref.set(row.href, entries.map((e) => ({
        ...row,
        quantity: String(e.quantity),
        price: e.price,
        finish: e.finish,
        condition: e.condition,
      })));
    }

    if (onProgress) onProgress(i + 1, targets.length);
  }

  const result = [];
  for (const row of rows) {
    const expanded = row.href && expandedByHref.get(row.href);
    if (expanded) result.push(...expanded);
    else result.push(row);
  }
  return result;
}

// rarecandy.com always quotes prices in USD. When the caller wants a
// different currency, fetch a live USD-> target rate from Frankfurter
// (a free, no-API-key exchange rate service backed by ECB reference rates)
// rather than shipping a stale hardcoded conversion.
async function fetchExchangeRate(to, from = 'USD') {
  if (to === from) return 1;
  const url = `https://api.frankfurter.app/latest?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
  let res;
  try {
    res = await fetch(url);
  } catch (err) {
    throw new Error(`Could not reach the currency conversion service (${err.message}).`);
  }
  if (!res.ok) {
    throw new Error(`Currency conversion service returned HTTP ${res.status} for ${from}->${to}.`);
  }
  const data = await res.json();
  const rate = data && data.rates && data.rates[to];
  if (typeof rate !== 'number' || !Number.isFinite(rate)) {
    throw new Error(`Currency conversion service didn't return a ${to} rate for ${from}. Is "${to}" a valid ISO 4217 code?`);
  }
  return rate;
}

// Converts every row's Purchase Price (in USD, as rarecandy.com reports it)
// into the target currency at the given rate. Prices are re-quoted to 2
// decimal places; blank prices (untracked cards) are left blank.
function convertRowsCurrency(rows, rate) {
  return rows.map((r) => {
    if (!r.price) return r;
    const usd = parseFloat(r.price);
    if (!Number.isFinite(usd)) return r;
    return { ...r, price: (usd * rate).toFixed(2) };
  });
}

function csvEscape(v) {
  v = String(v == null ? '' : v);
  if (v.includes(',') || v.includes('"') || v.includes('\n')) {
    return '"' + v.replace(/"/g, '""') + '"';
  }
  return v;
}

function toPulseTcgCsv(rows, fallbackLanguage) {
  const header = ['Product Name', 'Set Name', 'Purchase Date', 'Card Number', 'Language', 'Material/Finish', 'Grading Company', 'Grade', 'Purchase Price', 'Quantity', 'Promo Info', 'Rarity', 'Notes'];
  const lines = [header.join(',')];
  for (const r of rows) {
    lines.push([
      r.name,
      r.setName,
      '',
      r.cardNumber,
      r.language || fallbackLanguage,
      r.finish || '',
      '',
      '',
      r.price,
      r.quantity,
      '',
      r.rarity,
      r.condition ? `Condition: ${r.condition}` : '',
    ].map(csvEscape).join(','));
  }
  return lines.join('\n') + '\n';
}

// The orders to load the grid in: the site's own (owned value, high to low)
// first, then others if cards are missing from it. The grid is fetched as
// numbered pages of 25, so when the order shifts between pages (e.g. while
// prices update overnight) some cards come on two pages and others on none.
// Loading it again in the same order can miss the same cards for as long as
// that lasts, but orders that don't depend on price don't.
const GRID_SORTS = [null, 'name:asc', 'setSortOrder:asc'];

// rarecandy.com answers 429 for a while after too many requests, and a page
// loaded then comes up empty, so wait this long before loading it again.
const RELOAD_WAIT_MS = 45000;

const BLANK_GIF = Buffer.from('R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==', 'base64');

// Stops the page downloading every card's picture and preloading the cards'
// own pages: thousands of requests that get us rate limited, for things the
// export doesn't read (only the pictures' addresses, which stay in the
// page). With `sort`, also makes it ask for its portfolio grid in that order.
async function interceptRequests(page, sort) {
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    if (req.resourceType() === 'image' || /\/_next\/image\b/.test(req.url())) {
      // Answered, not aborted: a picture that fails to load loses its address,
      // which is where each card's language is read from.
      req.respond({ status: 200, contentType: 'image/gif', body: BLANK_GIF }).catch(() => {});
      return;
    }
    if (/\/_next\/data\b/.test(req.url())) {
      req.abort().catch(() => {});
      return;
    }
    if (!sort) {
      req.continue().catch(() => {});
      return;
    }
    let postData;
    try {
      const body = JSON.parse(req.postData() || '');
      if (/\bUserPortfolioProducts\b/.test(body.query)) {
        const filter = body.variables.filter;
        filter.facets = (filter.facets || []).filter((f) => f.field !== 'sortBy');
        filter.facets.push({ field: 'sortBy', values: [sort] });
        postData = JSON.stringify(body);
      }
    } catch {
      // Not a GraphQL request: let it through as it is.
    }
    req.continue(postData ? { postData } : {}).catch(() => {});
  });
}

// Loads the portfolio once in a new tab. Returns its card tiles and the
// total number of cards it should have, as a { min, max } range: exact when
// the profile's data was seen loading, else what the header's abbreviated
// total can mean, or null if neither could be read.
async function loadGrid(context, url, sort) {
  const page = await context.newPage();
  try {
    await page.setViewport({ width: 1280, height: 1000 });
    let exactTotal = null;
    page.on('response', async (res) => {
      if (!/\/graphql$/.test(res.url()) || !/totalItemCount/.test(res.request().postData() || '')) return;
      try {
        const total = (await res.json()).data.userProfile.portfolio.metadata.totalItemCount;
        if (Number.isInteger(total)) exactTotal = total;
      } catch {
        // Not the profile's data after all; the header's total will do.
      }
    });
    await interceptRequests(page, sort);
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });

    try {
      await page.waitForSelector('a[href]', { timeout: 15000 });
    } catch {
      throw new Error('Page did not render any content. The profile may not exist or the site may be down.');
    }

    // Give the initial batch of cards a moment to hydrate before scrolling.
    await new Promise((r) => setTimeout(r, 1000));

    // The total renders independently of the (lazy-loaded) card grid, so
    // it's available early and gives the scroll loop a concrete target
    // instead of just guessing "done" from a few seconds of no visible growth.
    const total = exactTotal != null
      ? { min: exactTotal, max: exactTotal } : await extractDeclaredTotal(page);

    const count = await autoScrollUntilStable(page, {
      targetQty: total && total.min,
      targetMaxQty: total && total.max,
    });
    return { tiles: count > 0 ? await extractCards(page) : [], total };
  } finally {
    await page.close();
  }
}

// Loads the portfolio grid, again in another order for as long as cards are
// missing from it, and puts the tiles of every load together.
async function scrapePortfolio(context, url) {
  const byHref = new Map();
  let declaredTotal = null;
  let lastError = null;
  for (const [i, sort] of GRID_SORTS.entries()) {
    try {
      const { tiles, total } = await loadGrid(context, url, sort);
      for (const tile of tiles) if (!byHref.has(tile.href)) byHref.set(tile.href, tile);
      declaredTotal = total || declaredTotal;
    } catch (err) {
      lastError = err;
      console.warn(`Loading the portfolio failed: ${err.message}`);
    }
    const qty = [...byHref.values()]
      .reduce((s, t) => s + (parseInt(parseCardEntry(t.lines).quantity, 10) || 0), 0);
    if (byHref.size > 0 && (declaredTotal == null || qty >= declaredTotal.min)) break;
    if (i < GRID_SORTS.length - 1) {
      console.warn(`Loaded ${qty} of ${declaredTotal ? declaredTotal.min : 'an unknown number of'} cards; ` +
        `loading the portfolio again sorted by ${GRID_SORTS[i + 1]} to find the rest.`);
      await new Promise((r) => setTimeout(r, RELOAD_WAIT_MS));
    }
  }
  if (byHref.size === 0) {
    throw lastError || new Error('No cards found. Check that the profile name is correct and its portfolio is public.');
  }
  if (declaredTotal == null) {
    console.warn("Warning: couldn't read the profile's card total, so can't confirm every card loaded.");
  }
  // Checked before the slow per-card finishes are read, and again after.
  const raw = [...byHref.values()];
  checkTotal(raw.map((t) => parseCardEntry(t.lines)), declaredTotal);
  return { raw, declaredTotal };
}

// A short count usually means the lazy-loaded grid stalled before every card
// arrived. Writing that CSV would silently drop cards, so fail instead and
// leave any previous export in place. Returns the rows' total quantity.
function checkTotal(rows, declaredTotal) {
  const summedQty = rows.reduce((s, r) => s + (parseInt(r.quantity, 10) || 0), 0);
  if (declaredTotal != null && (summedQty < declaredTotal.min || summedQty > declaredTotal.max)) {
    const declared = declaredTotal.min === declaredTotal.max
      ? `${declaredTotal.min}` : `${declaredTotal.min}-${declaredTotal.max}`;
    throw new Error(
      `profile header reports ${declared} cards, but extracted rows sum to ${summedQty}. ` +
      `The grid may not have finished loading, or the page layout may have changed. Nothing was written.`
    );
  }
  return summedQty;
}

async function main() {
  const { profileOrUrl, outCsv, language, currency, headful, m2aVariants, cookiesFile } = parseArgs(process.argv);
  const url = buildPortfolioUrl(profileOrUrl);

  console.log(`Fetching portfolio: ${url}`);

  const { default: puppeteer } = await import('puppeteer');
  const browser = await puppeteer.launch({ headless: !headful });
  try {
    // Sign in (if needed) before scraping, so --headful waits for the user
    // up front instead of after a long scroll. The scrape itself runs in a
    // separate, signed-out context so the portfolio renders exactly as it
    // does for any visitor.
    let authPage = null;
    let loggedIn = false;
    if (m2aVariants) {
      authPage = (await browser.pages())[0] || await browser.newPage();
      await authPage.setViewport({ width: 1280, height: 1000 });
      loggedIn = await signIn(authPage, {
        portfolioUrl: url,
        headful,
        cookiesPath: path.resolve(process.cwd(), cookiesFile),
      });
      if (headful && loggedIn) console.log('Signed in — scraping the portfolio now. No need to touch the browser windows.');
    }

    const scrapeContext = await browser.createBrowserContext();
    const { raw, declaredTotal } = await scrapePortfolio(scrapeContext, url);
    let rows = raw.map((r) => ({
      ...parseCardEntry(r.lines),
      href: r.href,
      language: detectLanguageFromImageSrc(r.imgSrc),
    }));

    const variantTargets = rows.filter(isM2aBaseSetCard);
    if (variantTargets.length > 0 && m2aVariants) {
      console.log(`Found ${variantTargets.length} MEGA Dream ex (M2a) base-set card(s) — fetching per-variant ownership...`);

      if (loggedIn) {
        rows = await enrichM2aVariants(authPage, rows, {
          onProgress: (done, total) => {
            if (done === total || done % 10 === 0) console.log(`  ...${done}/${total} M2a cards checked`);
          },
        });
      } else if (!headful) {
        throw new Error(
          'MEGA Dream ex (M2a) variant capture requires being signed in to rarecandy.com as the ' +
          'profile owner. Re-run with --headful (in addition to --m2a-variants) to log in ' +
          `interactively — the session is then cached in ${cookiesFile} for next time. Omit ` +
          '--m2a-variants to export without per-variant finish data.'
        );
      } else {
        console.warn('Not signed in — skipping per-variant finish data for MEGA Dream ex cards.');
      }
    }

    const summedQty = checkTotal(rows, declaredTotal);

    if (currency !== 'USD') {
      console.log(`Converting Purchase Price from USD to ${currency}...`);
      const rate = await fetchExchangeRate(currency);
      console.log(`  ...using rate 1 USD = ${rate} ${currency}`);
      rows = convertRowsCurrency(rows, rate);
    }

    const csv = toPulseTcgCsv(rows, language);
    const outPath = path.resolve(process.cwd(), outCsv);
    fs.writeFileSync(outPath, csv);

    console.log(`Wrote ${rows.length} unique card rows (${summedQty} total cards) to ${outPath}`);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('Export failed:', err.message);
  process.exit(1);
});
