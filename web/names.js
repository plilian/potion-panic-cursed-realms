/*
 * Username rules, shared by the browser (window.PotionNames) and the server (require).
 *
 * A username is 3 to 16 characters: letters, digits, spaces, "_", "-" and ".". It must contain a letter.
 * It is rejected when it contains profanity, a slur, hate or extremist terms, sexual terms, or a name that
 * could impersonate staff or the game. Checks run on several normalised forms so "F.u_c k", "fvck",
 * "sh1t" and "niiiigga" are caught too.
 *
 * The lists below exist only to block these words. Two kinds:
 *  - ROOTS are rejected anywhere inside the name (they are rarely part of an innocent word).
 *  - WORDS are rejected only as a whole word or as the whole name, because they hide inside normal
 *    words ("ass" in "class", "tit" in "title", "cum" in "cucumber", "rape" in "grape").
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PotionNames = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const ROOTS = [
    // profanity
    'fuck', 'fuk', 'fck', 'fuq', 'phuck', 'shit', 'cunt', 'bitch', 'biatch', 'bastard', 'asshole', 'arsehole', 'dickhead',
    'motherf', 'wank', 'twat', 'bollock', 'bullshit', 'jackass', 'dumbass', 'slut', 'whore', 'skank', 'douche',
    // sexual
    'porn', 'penis', 'vagina', 'pussy', 'blowjob', 'handjob', 'rimjob', 'dildo', 'orgasm', 'cumshot', 'jizz', 'boob',
    'nipple', 'hentai', 'milf', 'horny', 'erotic', 'fetish', 'bdsm', 'incest', 'pedophil', 'paedophil', 'rapist', 'molest',
    'masturb', 'ejacul', 'creampie', 'gangbang', 'onlyfans', 'sexy', 'xxx',
    // racial, ethnic and religious slurs
    'nigger', 'nigga', 'niggr', 'nigg', 'niga', 'nigr', 'chink', 'gook', 'wetback', 'beaner', 'kike', 'kyke', 'raghead',
    'towelhead', 'sandnigg', 'darkie', 'sambo', 'jigaboo', 'porchmonkey', 'junglebunny', 'spearchucker', 'zipperhead',
    'redskin', 'squaw', 'gyppo', 'pikey', 'golliwog', 'wog', 'heeb', 'hymie', 'christkiller', 'muzzie',
    'mudslime', 'kaffir', 'kafir', 'coolie', 'halfbreed', 'mongoloid',
    // homophobic, transphobic and ableist slurs
    'faggot', 'fagot', 'faggit', 'tranny', 'shemale', 'ladyboy', 'retard', 'spastic', 'spaz',
    // hate and extremism
    'nazi', 'hitler', 'heil', 'siegheil', 'swastika', 'kkk', 'klux', 'whitepower', 'whitepride', 'aryannation', 'aryanbrother',
    'gaschamber', 'holocaust', 'genocide', 'jihad', 'alqaeda', 'terrorist', 'ethnicclean', 'racewar',
    'killall', 'killjews', 'killblacks', 'killgays', 'gasthe', 'lynchmob', 'whitesupremac', 'supremacist',
    'hatejews', 'hateblacks', 'hategays', 'hatemuslims', 'fourteenwords', '1488',
  ];
  const WORDS = [
    'ass', 'arse', 'butt', 'cum', 'tit', 'tits', 'titty', 'cock', 'dick', 'dik', 'fag', 'fags', 'coon', 'coons', 'spic',
    'spick', 'paki', 'pakis', 'dyke', 'homo', 'gay', 'lesbo', 'rape', 'raped', 'sex', 'anal', 'anus', 'hoe', 'hoes',
    'prick', 'damn', 'piss', 'crap', 'nonce', 'jap', 'japs', 'chinky', 'kraut', 'polack', 'dago', 'wop', 'gimp',
    'cripple', 'midget', 'nig', 'nigs', 'negro', 'negros', 'kys', 'killyourself', 'pedo', 'pedos', 'paedo', 'reich', 'isis', 'hh'
  ];
  // names that could pass for staff, the game or its NPCs
  const RESERVED = ['admin', 'administrator', 'moderator', 'mod', 'staff', 'support', 'system', 'server', 'official',
    'zama', 'potionpanic', 'developer', 'dev', 'gm', 'gamemaster', 'npc', 'bot', 'wizard', 'realm', 'warden'];

  // innocent words that contain a blocked root
  const ALLOW = /scunthorpe|shiitake|shitake|penistone|cockburn|matsushita|hancock|dickens|assassin|cassidy/g;
  const LEET = { 0: 'o', 1: 'i', 2: 'z', 3: 'e', 4: 'a', 5: 's', 6: 'g', 7: 't', 8: 'b', 9: 'g', '@': 'a', $: 's', '!': 'i', '|': 'i', '+': 't', '€': 'e', '£': 'l' };

  /** Lowercase, strip accents, map look-alike symbols. */
  function fold(s) {
    return String(s).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
      .replace(/ƒ/g, 'f').replace(/[а-яё]/g, (c) => ({ а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', у: 'y', х: 'x', к: 'k', і: 'i', ё: 'e' }[c] || c));
  }
  const squash = (s) => s.replace(/[^a-z0-9]/g, '');
  const unleet = (s) => s.replace(/[0-9@$!|+€£]/g, (c) => LEET[c] || c);
  const dedupe = (s) => s.replace(/(.)\1+/g, '$1');
  const vowelFix = (s) => s.replace(/v/g, 'u').replace(/ph/g, 'f').replace(/kk/g, 'k');

  /** Every form a name is checked in. */
  function forms(name) {
    const f = fold(name);
    const raw = squash(f);
    const leet = squash(unleet(f));
    const out = new Set([raw, leet, dedupe(raw), dedupe(leet), vowelFix(leet), dedupe(vowelFix(leet))]);
    return [...out].filter(Boolean);
  }
  function tokens(name) {
    const f = unleet(fold(name));
    const parts = f.split(/[^a-z0-9]+/).filter(Boolean);
    // also split camelCase in the original ("BigAss" -> big, ass)
    String(name).replace(/([a-z])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).forEach((w) => w && parts.push(unleet(fold(w))));
    return new Set(parts.concat(parts.map(dedupe)));
  }

  /**
   * Check a requested username. Returns { ok: true, name } with the tidy name, or { ok: false, reason }.
   */
  function checkName(input) {
    const name = String(input == null ? '' : input).replace(/\s+/g, ' ').trim();
    if (name.length < 3) return { ok: false, reason: 'Use at least 3 characters.' };
    if (name.length > 16) return { ok: false, reason: 'Use at most 16 characters.' };
    if (!/^[\p{L}\p{N} _\-.]+$/u.test(name)) return { ok: false, reason: 'Letters, numbers, spaces, _ - and . only.' };
    if (!/\p{L}/u.test(name)) return { ok: false, reason: 'Include at least one letter.' };
    if (/(.)\1{4,}/u.test(name)) return { ok: false, reason: 'Too many repeated characters.' };
    if (/https?|www\.|\.(com|net|org|io|gg|xyz)\b/i.test(name)) return { ok: false, reason: 'No links in names.' };
    const fs = forms(name).map((f) => f.replace(ALLOW, ''));
    if (fs.some((f) => ROOTS.some((r) => f.includes(r)))) return { ok: false, reason: 'That name is not allowed. Please pick another.' };
    const toks = tokens(name);
    if ([...toks].some((t) => WORDS.includes(t)) || fs.some((f) => WORDS.includes(f))) return { ok: false, reason: 'That name is not allowed. Please pick another.' };
    if (fs.some((f) => RESERVED.includes(f))) return { ok: false, reason: 'That name is reserved. Please pick another.' };
    return { ok: true, name };
  }

  /**
   * Key used to keep names unique (case, accents, separators and look-alikes ignored). A name written only in
   * Latin letters keeps exactly the key it always had (a-z only), so existing profiles keep their names. A name
   * with letters or digits of another script keeps every Unicode letter and digit, so two different non-Latin
   * names get different keys. A name with nothing left has the empty key, which never counts as taken (see
   * server/profiles.cjs).
   */
  const OTHER_SCRIPT = /(?=[\p{L}\p{N}])[^\p{sc=Latin}\p{sc=Common}\p{sc=Inherited}]/u;
  function nameKey(name) {
    const f = unleet(fold(name));
    return OTHER_SCRIPT.test(String(name)) ? f.replace(/[^\p{L}\p{N}]/gu, '') : squash(f);
  }

  return { checkName, nameKey };
});
