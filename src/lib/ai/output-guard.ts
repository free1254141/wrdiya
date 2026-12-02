/**
 * Deterministic output grounding for the Ewanbot agentic chat (إيوان بوت).
 *
 * Inspired by the ARTORO output-guard contract: the model is free to choose
 * tools and draft its reply, but the draft is published only after a strict,
 * deterministic verification against the ACTUAL tool payloads of the turn.
 *
 * Guarantees (zero regex, zero LLM calls, zero I/O, milliseconds):
 *  1. Every number quoted in the draft must exist in the tool payloads
 *     (or be a whitelisted structural number: counts, years, phone numbers).
 *  2. The draft must not claim units match the client's budget while the
 *     attached cards exceed the budget the search was constrained by.
 *  3. A named compound/project mentioned in the draft must be backed by tool
 *     data in this turn (answers built from generic market news fail here).
 *  4. Internal field/tool identifiers must never leak into user-facing prose.
 *
 * On failure the caller runs ONE bounded repair round, then falls back to a
 * reply built strictly from the tool data itself — never a dry apology.
 */

export interface GuardCard {
  total_price?: number | null;
  area_sqm?: number | null;
  down_payment_amount?: number | null;
  down_payment_pct?: number | null;
  monthly_installment?: number | null;
  quarterly_installment?: number | null;
  installment_years?: number | null;
  bedrooms?: number | null;
  compound_name?: string | null;
  compound?: { name?: string | null; area_name?: string | null; city?: string | null } | null;
  title?: string | null;
}

export type GuardViolationType =
  | 'ungrounded_number'
  | 'budget_claim_mismatch'
  | 'named_compound_ungrounded'
  | 'internal_leak';

export interface GuardViolation {
  type: GuardViolationType;
  detail: string;
}

export interface GuardInput {
  draft: string;
  /** Raw outputs of every tool executed during this turn, plus the card objects. */
  payloads: unknown[];
  /** Cards attached to the reply (search results + details). */
  cards: GuardCard[];
  /** The model's own search arguments for this turn (model-driven constraints). */
  searchArgs?: Record<string, unknown> | null;
  /** Full dictionary of real compound/project names (static + database). */
  knownCompoundNames?: string[];
}

export interface GuardResult {
  ok: boolean;
  violations: GuardViolation[];
  /** Compact digest of the grounded data, injected into the repair prompt. */
  groundTruthDigest: string;
}

/* ------------------------------------------------------------------ */
/* Character classification & normalization (procedural, no regex)     */
/* ------------------------------------------------------------------ */

const ARABIC_INDIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';

const CHAR_MAP: Record<string, string> = {
  'أ': 'ا', 'إ': 'ا', 'آ': 'ا', 'ى': 'ي', 'ة': 'ه',
  '٫': '.', '٬': ',',
  // common presentation variants that break exact substring matching
  '٪': '%',
};
// Arabic-Indic digits must become ASCII evidence, otherwise "٤٬٩٩٩٬٩٩٩"
// would bypass the numeric grounding check entirely.
for (let i = 0; i < ARABIC_INDIC_DIGITS.length; i++) {
  CHAR_MAP[ARABIC_INDIC_DIGITS[i]] = String(i);
}

function isAsciiDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function isLatinLetter(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
}

function isArabicLetter(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 0x0620 && code <= 0x06ff;
}

function isTashkeel(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 0x064b && code <= 0x0652) || code === 0x0640 || code === 0x0670;
}

/**
 * Normalize Arabic text for deterministic comparison: map Arabic-Indic digits
 * and separators to ASCII, strip tashkeel, unify alef/yaa/taa-marbuta.
 */
export function normalizeForGuard(text: string): string {
  let out = '';
  for (const ch of text) {
    const mapped = CHAR_MAP[ch];
    if (mapped !== undefined) { out += mapped; continue; }
    if (isTashkeel(ch)) continue;
    out += ch;
  }
  return out;
}

/** Remove URLs so link digits/ids never enter numeric evidence. */
function stripUrls(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('http://', i) || text.startsWith('https://', i) || text.startsWith('www.', i)) {
      while (i < text.length && text[i] !== ' ' && text[i] !== '\n' && text[i] !== '\t' && text[i] !== ')') i++;
      out += ' ';
      continue;
    }
    out += text[i];
    i++;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Numeric tokenizer                                                   */
/* ------------------------------------------------------------------ */

const SCALE_WORDS: Array<[string, number]> = [
  ['مليونز', 1e6], ['مليون', 1e6], ['ملايين', 1e6],
  ['مليار', 1e9], ['تريليون', 1e12],
  ['ألف', 1e3], ['الف', 1e3],
];

export interface NumberToken {
  /** Numeric value as written (e.g. 5.7 for "5.7 مليون"). */
  value: number;
  /** Value after applying an attached scale word (5,700,000), else null. */
  scaled: number | null;
  /** Raw digit string length (identifies phones / long ids). */
  rawLength: number;
  percent: boolean;
}

function isDigitChar(ch: string): boolean {
  return isAsciiDigit(ch);
}

/**
 * Extract numeric evidence from text. Scans characters directly:
 *  - thousands separators only when followed by exactly 3 digits,
 *  - decimals only when the dot is followed by a digit,
 *  - scale words (مليون / ألف / مليار / تريليون / M / K) attach to the
 *    preceding number,
 *  - digit runs embedded in latin/alphanumeric tokens (UUIDs, codes like
 *    "wan33") are skipped as technical identifiers, not claims.
 */
export function extractNumberTokens(text: string): NumberToken[] {
  const tokens: NumberToken[] = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    if (!isDigitChar(text[i])) { i++; continue; }

    // Skip digit runs embedded inside technical tokens (uuids, ids, codes):
    // if the previous char is a latin letter or digit this is not prose.
    const prev = i > 0 ? text[i - 1] : '';
    if (isLatinLetter(prev) || isDigitChar(prev)) {
      while (i < n && (isDigitChar(text[i]) || isLatinLetter(text[i]) || text[i] === '-' || text[i] === '_')) i++;
      continue;
    }

    let numStr = '';
    let sawDot = false;
    let j = i;
    while (j < n) {
      const c = text[j];
      if (isDigitChar(c)) { numStr += c; j++; continue; }
      if (c === '.' && !sawDot && j + 1 < n && isDigitChar(text[j + 1])) {
        numStr += '.';
        sawDot = true;
        j++;
        continue;
      }
      if (c === ',' && j + 3 < n && isDigitChar(text[j + 1]) && isDigitChar(text[j + 2]) && isDigitChar(text[j + 3])) {
        const after = j + 4 < n ? text[j + 4] : '';
        if (!isDigitChar(after)) {
          // thousands separator — append the skipped digit group
          numStr += text[j + 1] + text[j + 2] + text[j + 3];
          j += 4;
          continue;
        }
        break;
      }
      break;
    }
    if (!numStr) { i = j + 1; continue; }

    // Optional attached unit directly after the digits
    let k = j;
    let scale: number | null = null;
    let percent = false;
    const at = k < n ? text[k] : '';
    if (at === '%' || at === '٪') { percent = true; k++; }
    else if (at === 'M' || at === 'm') { scale = 1e6; k++; }
    else if (at === 'K' || at === 'k') { scale = 1e3; k++; }
    else if (at === ' ') {
      let m = k;
      while (m < n && text[m] === ' ') m++;
      let matched = false;
      for (const [word, s] of SCALE_WORDS) {
        if (text.startsWith(word, m)) { scale = s; k = m + word.length; matched = true; break; }
      }
      if (!matched) {
        let p = k;
        while (p < n && text[p] === ' ') p++;
        if (p < n && (text[p] === '%' || text[p] === '٪')) { percent = true; k = p + 1; }
      }
    }

    const value = parseFloat(numStr);
    if (Number.isFinite(value)) {
      tokens.push({ value, scaled: scale !== null ? value * scale : null, rawLength: numStr.length, percent });
    }
    i = k > j ? k : j;
  }
  return tokens;
}

/* ------------------------------------------------------------------ */
/* Ground truth collection                                             */
/* ------------------------------------------------------------------ */

function collectNumbersFrom(value: unknown, depth: number, out: Set<number>): void {
  if (value == null || depth > 8) return;
  if (typeof value === 'number') {
    if (Number.isFinite(value)) out.add(value);
    return;
  }
  if (typeof value === 'string') {
    for (const t of extractNumberTokens(value)) {
      out.add(t.value);
      if (t.scaled !== null) out.add(t.scaled);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectNumbersFrom(v, depth + 1, out);
    return;
  }
  if (typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) collectNumbersFrom(v, depth + 1, out);
  }
}

function collectStringsFrom(value: unknown, depth: number, out: string[]): void {
  if (value == null || depth > 8) return;
  if (typeof value === 'string') { if (value.length >= 3) out.push(value); return; }
  if (Array.isArray(value)) {
    for (const v of value) collectStringsFrom(v, depth + 1, out);
    return;
  }
  if (typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) collectStringsFrom(v, depth + 1, out);
  }
}

/* ------------------------------------------------------------------ */
/* Whitelists & claim phrases                                          */
/* ------------------------------------------------------------------ */

/** Numbers that are structural, not data claims. */
function isStructuralNumber(t: NumberToken): boolean {
  if (t.rawLength >= 10) return true; // phone numbers / long identifiers
  const v = t.value;
  if (v === 0 || v === 100 || v === 1000) return true;
  if (v >= 1 && v <= 12) return true; // counts, list indices
  if (v >= 1900 && v <= 2100) return true; // years
  return false;
}

const BUDGET_CLAIM_PHRASES: string[] = [
  'ميزانيتك', 'ميزانيتى', 'ضمن ميزانية', 'مطابق لميزانية', 'مطابق للميزانية',
  'يناسب ميزانية', 'يناسب ميزانيتك', 'خلال ميزانية', 'في حدود ميزانيتك',
  'بنفس الميزانية', 'الميزانية المطلوبة', 'الميزانية المستهدفة',
].map((p) => normalizeForGuard(p));

const INTERNAL_FIELD_LEAKS: string[] = [
  // data fields
  'total_price', 'down_payment_pct', 'down_payment_amount', 'installment_years',
  'monthly_installment', 'quarterly_installment', 'area_sqm', 'bedrooms',
  'bathrooms', 'delivery_date', 'deal_score', 'deal_badge', 'compound_id',
  'project_id', 'developer_id', 'seller_user_id', 'seller_phone', 'session_id',
  'target_price', 'max_price', 'min_price', 'searchArgs', 'sessionContext',
  'all_matches', 'total_matches', 'found_count', 'properties_summary',
  'listing_source', 'filtersApplied',
  // tool identifiers
  'search_properties', 'get_property_details', 'calculate_installments',
  'record_customer_lead', 'open_seller_listing_form', 'list_property_for_sale',
  'update_my_listed_property', 'valuate_property', 'get_area_intelligence',
  'calculate_property_deal_score', 'get_budget_matrix_2026',
  'subscribe_property_alert', 'search_real_estate_news', 'get_developer_disclosures',
];

/** Generic words that must never count as compound mentions. */
const ENTITY_STOPWORDS = new Set([
  'مصر', 'القاهرة', 'القاهره', 'العقار', 'عقار', 'العقارات', 'وحدة', 'وحده',
  'شقة', 'شقه', 'فيلا', 'جنيه', 'جنيها', 'مصرية', 'المصري', 'المصرية',
]);

function cleanCompoundName(raw: string): string | null {
  let name = raw;
  const paren = name.indexOf('(');
  if (paren > 0) name = name.slice(0, paren);
  name = name.trim();
  if (name.length < 3) return null;
  const normalized = normalizeForGuard(name);
  if (ENTITY_STOPWORDS.has(normalized)) return null;
  let hasLetter = false;
  for (const ch of normalized) {
    if (isArabicLetter(ch) || isLatinLetter(ch)) { hasLetter = true; break; }
  }
  if (!hasLetter) return null;
  return normalized;
}

/**
 * Word-boundary substring check without regex: a match counts only when the
 * characters immediately before/after are not letters (Arabic or Latin).
 */
function containsStandalone(haystack: string, needle: string): boolean {
  let from = 0;
  for (;;) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) return false;
    const before = idx > 0 ? haystack[idx - 1] : '';
    const afterIdx = idx + needle.length;
    const after = afterIdx < haystack.length ? haystack[afterIdx] : '';
    const beforeOk = !(isArabicLetter(before) || isLatinLetter(before) || isDigitChar(before));
    const afterOk = !(isArabicLetter(after) || isLatinLetter(after) || isDigitChar(after));
    if (beforeOk && afterOk) return true;
    from = idx + 1;
  }
}

/* ------------------------------------------------------------------ */
/* Matching                                                            */
/* ------------------------------------------------------------------ */

function matchesGroundTruth(t: NumberToken, truth: Set<number>): boolean {
  const candidates: number[] = [t.value];
  if (t.scaled !== null) candidates.push(t.scaled);
  for (const cand of candidates) {
    if (truth.has(cand)) return true;
    for (const g of truth) {
      // same-magnitude prose rounding vs scaled paraphrase (5.7 مليون ≈ 5,725,000)
      const tol = t.scaled !== null ? 0.10 : Math.abs(g) >= 100 ? 0.015 : 0.10;
      const base = Math.max(Math.abs(g), 1);
      if (Math.abs(g - cand) / base <= tol) return true;
    }
  }
  return false;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/* ------------------------------------------------------------------ */
/* Main guard                                                          */
/* ------------------------------------------------------------------ */

const MAX_REPORTED_VIOLATIONS = 8;

export function guardReply(input: GuardInput): GuardResult {
  const draft = input.draft || '';
  const violations: GuardViolation[] = [];

  const cards = input.cards || [];
  const payloads = input.payloads || [];

  // ---- Ground truth: every number that appears anywhere in the payloads ----
  const truth = new Set<number>();
  for (const p of payloads) collectNumbersFrom(p, 0, truth);
  // Derived (but fully determined by payload data) figures:
  for (const c of cards) {
    if (c.total_price && c.area_sqm) truth.add(round2(c.total_price / c.area_sqm)); // price per m²
    if (c.total_price && c.down_payment_amount) truth.add(round2((c.down_payment_amount / c.total_price) * 100));
    if (c.total_price && c.monthly_installment) truth.add(round2(c.monthly_installment * 12));
  }

  const cleanDraft = stripUrls(draft);
  const normDraft = normalizeForGuard(cleanDraft);

  // ---- Check 1: every quoted number must be grounded ----
  if (truth.size > 0) {
    for (const t of extractNumberTokens(normDraft)) {
      if (isStructuralNumber(t)) continue;
      if (matchesGroundTruth(t, truth)) continue;
      violations.push({
        type: 'ungrounded_number',
        detail: `رقم غير موجود في بيانات الأدوات: "${t.scaled !== null ? t.scaled.toLocaleString('en-US') : t.value.toLocaleString('en-US')}"${t.percent ? '%' : ''}`,
      });
      if (violations.length >= MAX_REPORTED_VIOLATIONS) break;
    }
  }

  // ---- Check 2: no false "matches your budget" claim over over-budget cards ----
  const args = input.searchArgs || {};
  const maxPrice = typeof args.max_price === 'number' ? args.max_price : null;
  const targetPrice = typeof args.target_price === 'number' ? args.target_price : null;
  const cap = maxPrice ?? (targetPrice !== null ? targetPrice * 1.25 : null);
  if (cap !== null && cap > 0) {
    const overBudget = cards.filter((c) => (c.total_price || 0) > cap * 1.05);
    if (overBudget.length > 0 && BUDGET_CLAIM_PHRASES.some((p) => normDraft.includes(p))) {
      violations.push({
        type: 'budget_claim_mismatch',
        detail: `الرد يدّعي أن الوحدات ضمن ميزانية العميل بينما ${overBudget.length} من الكروت المعروضة سعرها يتجاوز الحد (${Math.round(cap).toLocaleString('en-US')} جنيه)`,
      });
    }
  }

  // ---- Check 3: named compounds must be backed by tool data ----
  const known = input.knownCompoundNames || [];
  if (known.length > 0) {
    const payloadTextParts: string[] = [];
    for (const p of payloads) collectStringsFrom(p, 0, payloadTextParts);
    for (const c of cards) {
      if (c.title) payloadTextParts.push(c.title);
      if (c.compound_name) payloadTextParts.push(c.compound_name);
      if (c.compound?.name) payloadTextParts.push(c.compound.name);
    }
    const payloadText = normalizeForGuard(stripUrls(payloadTextParts.join(' \n ')));
    for (const rawName of known) {
      const name = cleanCompoundName(rawName);
      if (!name) continue;
      if (!containsStandalone(normDraft, name)) continue;
      if (payloadText.includes(name)) continue;
      violations.push({
        type: 'named_compound_ungrounded',
        detail: `الرد يذكر مشروع "${rawName}" دون أن تكون بياناته ضمن نتائج الأدوات في هذه الجولة`,
      });
      if (violations.length >= MAX_REPORTED_VIOLATIONS) break;
    }
  }

  // ---- Check 4: internal identifiers must not leak into prose ----
  for (const field of INTERNAL_FIELD_LEAKS) {
    if (draft.includes(field)) {
      violations.push({ type: 'internal_leak', detail: `تسريب معرّف داخلي في نص الرد: ${field}` });
      if (violations.length >= MAX_REPORTED_VIOLATIONS) break;
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    groundTruthDigest: buildGroundTruthDigest(input, truth.size),
  };
}

/* ------------------------------------------------------------------ */
/* Digest for the repair prompt                                        */
/* ------------------------------------------------------------------ */

function buildGroundTruthDigest(input: GuardInput, truthSize: number): string {
  const parts: string[] = [];
  const args = input.searchArgs;
  if (args && Object.keys(args).length > 0) {
    parts.push(`معايير آخر بحث: ${JSON.stringify(args)}`);
  }
  const cards = input.cards || [];
  if (cards.length > 0) {
    parts.push(
      `الوحدات المسترجعة فعلياً (${cards.length}): ` +
      cards.slice(0, 8).map((c) => {
        const name = c.compound_name || c.compound?.name || c.title || '';
        const perM = c.total_price && c.area_sqm ? ` (~${Math.round(c.total_price / c.area_sqm).toLocaleString('en-US')} ج/م²)` : '';
        return `${name}: ${c.total_price ? c.total_price.toLocaleString('en-US') : 'سعر غير معلن'}${perM}`;
      }).join(' | ')
    );
  } else {
    parts.push('لم تُرجع أدوات هذه الجولة أي وحدات عقارية (البيانات المتاحة: أخبار/حسابات/أدلة عامة فقط).');
  }
  parts.push(`إجمالي الأرقام المؤرّضة المتاحة: ${truthSize}`);
  return parts.join('\n');
}
