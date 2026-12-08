// Native data-cloak detectors: secrets, credentials, and common PII.
// Common first names used by the lightweight person-name detector.
const COMMON_FIRST_NAMES = new Set([
  'John', 'Jane', 'Michael', 'Sarah', 'David', 'Emily', 'Robert', 'Linda', 'James', 'Patricia',
  'Mary', 'William', 'Richard', 'Elizabeth', 'Thomas', 'Barbara', 'Charles', 'Susan', 'Daniel', 'Jessica',
  'Matthew', 'Karen', 'Anthony', 'Nancy', 'Mark', 'Lisa', 'Steven', 'Betty', 'Paul', 'Margaret',
  'Andrew', 'Sandra', 'Joshua', 'Ashley', 'Kenneth', 'Kimberly', 'Kevin', 'Donna', 'Brian', 'Carol',
  'George', 'Michelle', 'Timothy', 'Amanda', 'Ronald', 'Melissa', 'Edward', 'Deborah', 'Jason', 'Stephanie',
  'Jeffrey', 'Rebecca', 'Ryan', 'Sharon', 'Jacob', 'Laura', 'Gary', 'Cynthia', 'Nicholas', 'Kathleen',
  'Eric', 'Amy', 'Jonathan', 'Angela', 'Stephen', 'Shirley', 'Larry', 'Anna', 'Justin', 'Brenda',
  'Scott', 'Pamela', 'Brandon', 'Emma', 'Benjamin', 'Nicole', 'Samuel', 'Helen', 'Gregory', 'Samantha',
  'Alexander', 'Katherine', 'Patrick', 'Christine', 'Frank', 'Debra', 'Raymond', 'Rachel', 'Jack', 'Carolyn',
  'Dennis', 'Janet', 'Jerry', 'Catherine', 'Tyler', 'Maria', 'Aaron', 'Heather', 'Jose', 'Diane',
  'Adam', 'Ruth', 'Nathan', 'Julie', 'Henry', 'Olivia', 'Douglas', 'Joyce', 'Zachary', 'Virginia',
  'Peter', 'Victoria', 'Kyle', 'Lauren', 'Ethan', 'Christina', 'Walter', 'Joan', 'Noah', 'Evelyn',
  'Jeremy', 'Judith', 'Christian', 'Megan', 'Keith', 'Andrea', 'Roger', 'Cheryl', 'Terry', 'Hannah',
  'Gerald', 'Jacqueline', 'Harold', 'Martha', 'Sean', 'Gloria', 'Austin', 'Teresa', 'Carl', 'Ann',
  'Arthur', 'Sara', 'Lawrence', 'Madison', 'Dylan', 'Frances', 'Jesse', 'Kathryn', 'Jordan', 'Janice',
  'Bryan', 'Jean', 'Billy', 'Abigail', 'Joe', 'Alice', 'Bruce', 'Judy', 'Gabriel', 'Sophia',
  'Logan', 'Grace', 'Albert', 'Denise', 'Willie', 'Amber', 'Alan', 'Doris', 'Eugene', 'Marilyn',
  'Russell', 'Danielle', 'Vincent', 'Beverly', 'Philip', 'Isabella', 'Bobby', 'Theresa', 'Johnny', 'Diana',
  'Avery', 'Riley', 'Morgan', 'Casey', 'Taylor', 'Quinn', 'Rowan',
]);

// Street suffixes used by the postal-address detector and its precheck.
const STREET_SUFFIXES = [
  'Street', 'St', 'Avenue', 'Ave', 'Road', 'Rd', 'Boulevard', 'Blvd', 'Lane', 'Ln',
  'Drive', 'Dr', 'Court', 'Ct', 'Way', 'Place', 'Pl', 'Terrace', 'Ter', 'Close',
  'Crescent', 'Highway', 'Hwy', 'Parkway', 'Pkwy', 'Square', 'Sq', 'Trail', 'Trl',
  'Row', 'Alley', 'Aly', 'Mews', 'Walk', 'Quay', 'Parade', 'Gardens', 'Gdns',
];
const STREET_SUFFIX_PATTERN = STREET_SUFFIXES.join('|');
const ADDRESS_MARKER = new RegExp(`\\b(?:${STREET_SUFFIX_PATTERN})\\b`, 'i');
const PO_BOX_MARKER = /\bP\.?\s?O\.?\s*Box\b/i;

// Capitalized heads that signal an organization or place, not a person.
const NON_PERSON_HEADS = new Set([
  'New', 'San', 'Los', 'Las', 'United', 'North', 'South', 'East', 'West', 'Hong',
  'Tel', 'Abu', 'Rio', 'Sao', 'Mount', 'Lake', 'Port', 'Fort', 'Cape', 'Grand',
  'Saint', 'St',
]);

const DETECTORS = [
  {
    name: 'pem_private_key',
    group: 'secrets',
    category: 'PEM',
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    precheck: (features) => features.begin,
  },
  {
    name: 'dsn',
    group: 'credentials',
    category: 'DSN',
    regex: /\b(?:postgres|postgresql|mysql|mongodb|mongodb\+srv|redis|rediss|amqp|amqps):\/\/[^\s"'`]+/g,
    precheck: (features) => features.scheme,
  },
  {
    name: 'env_secret',
    group: 'credentials',
    category: 'ENV_SECRET',
    regex: /\b([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASS|PASSWORD|CREDENTIAL|DSN|DATABASE_URL|CONNECTION_STRING)[A-Z0-9_]*)\s*=\s*([^\s"'`]+)/g,
    captureGroup: 2,
    precheck: (features) => features.equals,
  },
  {
    name: 'openai_key',
    group: 'secrets',
    category: 'API_KEY',
    regex: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g,
    precheck: (features) => features.openai,
  },
  {
    name: 'anthropic_key',
    group: 'secrets',
    category: 'API_KEY',
    regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
    precheck: (features) => features.anthropic,
  },
  {
    name: 'github_token',
    group: 'secrets',
    category: 'API_KEY',
    regex: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    precheck: (features) => features.github,
  },
  {
    name: 'stripe_key',
    group: 'secrets',
    category: 'API_KEY',
    regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
    precheck: (features) => features.stripe,
  },
  {
    name: 'aws_access_key',
    group: 'secrets',
    category: 'API_KEY',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    precheck: (features) => features.aws,
  },
  {
    name: 'google_api_key',
    group: 'secrets',
    category: 'API_KEY',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    precheck: (features) => features.google,
  },
  {
    name: 'jwt',
    group: 'secrets',
    category: 'JWT',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    precheck: (features) => features.jwt,
  },
  {
    name: 'phone_us',
    group: 'pii',
    category: 'PHONE',
    regex: /\b(?:\+1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}(?!\d)/g,
    precheck: (features) => features.numeric,
  },
  {
    name: 'phone_e164',
    group: 'pii',
    category: 'PHONE',
    regex: /\+\d{7,15}(?!\d)/g,
    precheck: (features) => features.numeric && features.plus,
  },
  {
    name: 'phone_international',
    group: 'pii',
    category: 'PHONE',
    regex: /\+\d{1,3}[\s.-]?(?:\(\d{1,4}\)[\s.-]?)?\d{1,4}(?:[\s.-]?\d{1,4}){1,4}(?!\d)/g,
    validate: (value) => {
      const digits = value.replace(/\D/g, '');
      return digits.length >= 8 && digits.length <= 15;
    },
    precheck: (features) => features.numeric && features.plus,
  },
  {
    name: 'ipv4',
    group: 'pii',
    category: 'IPV4',
    regex: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?!\d)/g,
    validate: (value) => value !== '0.0.0.0' && value !== '127.0.0.1' && value !== '255.255.255.255',
    precheck: (features) => features.numeric,
  },
  {
    name: 'credit_card',
    group: 'pii',
    category: 'CREDIT_CARD',
    regex: /\b(?:\d{13,19}|\d{4}[ -]\d{4}[ -]\d{4}[ -]\d{1,7})(?!\d)/g,
    validate: luhnValid,
    precheck: (features) => features.numeric,
  },
  {
    name: 'iban',
    group: 'pii',
    category: 'IBAN',
    regex: /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}(?!\d)/g,
    validate: ibanValid,
    trimToValid: (value) => {
      for (let length = value.length; length >= 15; length -= 1) {
        const candidate = value.slice(0, length);
        if (ibanValid(candidate)) return candidate;
      }
      return null;
    },
    precheck: (features) => features.iban,
  },
  {
    name: 'ssn',
    group: 'pii',
    category: 'SSN',
    regex: /\b\d{3}-\d{2}-\d{4}(?!\d)/g,
    validate: ssnValid,
    precheck: (features) => features.numeric,
  },
  {
    name: 'aadhaar',
    group: 'pii',
    category: 'AADHAAR',
    regex: /\b\d{4}[ -]\d{4}[ -]\d{4}(?!\d)/g,
    validate: verhoeffValid,
    precheck: (features) => features.numeric,
  },
  {
    name: 'passport',
    group: 'pii',
    category: 'PASSPORT',
    regex: /\bpassport\s*(?:number|no\.?|#|:)?\s*([A-Z]\d{7}|\d{9})(?!\d)/gi,
    captureGroup: 1,
    precheck: (features) => features.passport,
  },
  {
    name: 'person_name',
    group: 'pii',
    category: 'PERSON',
    regex: new RegExp(`\\b(?:${[...COMMON_FIRST_NAMES].join('|')})\\s+[A-Z][a-z]{1,20}(?!\\d)`, 'g'),
    precheck: (features) => features.capitalizedPair,
  },
  {
    name: 'person_action',
    group: 'pii',
    category: 'PERSON',
    regex: /\b([A-Z][a-z]{1,20}\s+[A-Z][a-z]{1,20})\s+(?:met|meets|said|says|wrote|writes|emailed|emails|called|calls|replied|replies|joined|joins|works|worked|lives|lived|arrived|arrives|attended|attends|asked|asks|told|tells)\b/g,
    captureGroup: 1,
    validate: (value) => !NON_PERSON_HEADS.has(value.split(/\s+/)[0]),
    precheck: (features) => features.capitalizedPair,
  },
  {
    name: 'person_intro',
    group: 'pii',
    category: 'PERSON',
    regex: /\b(?:named|contact|email|mail|call|meet|speak to|spoke to|talk to|talked to|introduce[ds]?)\s+([A-Z][a-z]{1,20}\s+[A-Z][a-z]{1,20})\b/gi,
    captureGroup: 1,
    validate: (value) => /^[A-Z][a-z]{1,20}\s+[A-Z][a-z]{1,20}$/.test(value)
      && !NON_PERSON_HEADS.has(value.split(/\s+/)[0]),
    precheck: (features) => features.capitalizedPair,
  },
  {
    name: 'person_title',
    group: 'pii',
    category: 'PERSON',
    regex: /\b(?:Mr|Mrs|Ms|Dr|Prof)\.?\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)(?!\d)/gi,
    captureGroup: 1,
    precheck: (features) => features.nameTitle,
  },
  {
    name: 'postal_address',
    group: 'pii',
    category: 'ADDRESS',
    regex: new RegExp(
      `\\b\\d{1,5}\\s+(?:[A-Z][A-Za-z.'-]+\\s+){1,4}(?:${STREET_SUFFIX_PATTERN})\\.?(?:,?\\s+[A-Z][A-Za-z.'-]+){0,3}(?:,?\\s+[A-Z]{2}\\s+\\d{5}(?:-\\d{4})?)?\\b`,
      'g',
    ),
    precheck: (features) => features.address,
  },
  {
    name: 'po_box',
    group: 'pii',
    category: 'ADDRESS',
    regex: /\bP\.?\s?O\.?\s*Box\s+\d{1,8}(?:,?\s+[A-Z][A-Za-z.'-]+){0,3}\b/gi,
    precheck: (features) => features.poBox,
  },
  {
    name: 'pan',
    group: 'pii',
    category: 'PAN',
    regex: /\b[A-Z]{5}\d{4}[A-Z]\b/g,
    precheck: (features) => features.upperDigits,
  },
  {
    name: 'bitcoin_address',
    group: 'pii',
    category: 'CRYPTO',
    regex: /\b(?:bc1[a-z0-9]{25,39}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})\b/g,
    precheck: (features) => features.crypto,
  },
  {
    name: 'ethereum_address',
    group: 'pii',
    category: 'CRYPTO',
    regex: /\b0x[a-fA-F0-9]{40}\b/g,
    precheck: (features) => features.crypto,
  },
  {
    name: 'url_userinfo',
    group: 'credentials',
    category: 'CREDENTIALS',
    regex: /\bhttps?:\/\/[^\s/:@]+:[^\s/@]+@[^\s]+/g,
    precheck: (features) => features.scheme && features.at,
  },
  {
    name: 'authorization_header',
    group: 'secrets',
    category: 'AUTH',
    regex: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g,
    precheck: (features) => features.bearer,
  },
  {
    name: 'ipv6',
    group: 'pii',
    category: 'IPV6',
    regex: /(([0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:))/g,
    validate: (value) => value.includes('::') || value.split(':').length >= 8,
    precheck: (features) => features.colon,
  },
  {
    name: 'mac_address',
    group: 'pii',
    category: 'MAC',
    regex: /\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}(?!\d|[A-Fa-f])/g,
    precheck: (features) => features.colon || features.dash,
  },
];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX_DIGEST = /^(?:[0-9a-f]{32}|[0-9a-f]{40}|[0-9a-f]{64})$/i;
const DIGITS = /\d/;
const ENTROPY_CHARS = new Uint8Array(128);
for (const char of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=_-') {
  ENTROPY_CHARS[char.charCodeAt(0)] = 1;
}

// Scans for 20+ character tokens and records those above the entropy threshold.
function scanEntropy(text, config, detections) {
  let start = -1;
  for (let index = 0; index <= text.length; index += 1) {
    const code = index < text.length ? text.charCodeAt(index) : 0;
    if (code < 128 && ENTROPY_CHARS[code]) {
      if (start === -1) start = index;
      continue;
    }
    if (start === -1) continue;
    const length = index - start;
    if (length >= 20) {
      const token = text.slice(start, index);
      if (!UUID.test(token) && !HEX_DIGEST.test(token)
        && (/[A-Z]/.test(token) || /[0-9]/.test(token))
        && (!token.includes('/') || /[+=]/.test(token))
        && shannonEntropy(token) >= config.entropyThreshold) {
        detections.push({
          start,
          end: index,
          category: 'HIGH_ENTROPY',
          group: 'secrets',
          pattern: 'high_entropy',
          value: token,
        });
      }
    }
    start = -1;
  }
}

// Collects cheap per-string signals so most detector regexes can be skipped.
function featureFlags(text) {
  const digits = DIGITS.test(text);
  const numeric = digits
    && /\d(?:[ -]?\d){6,}|\d{3}-\d{2}-\d{4}|\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/.test(text);
  return {
    at: text.includes('@'),
    digits,
    numeric,
    scheme: text.includes('://'),
    equals: text.includes('='),
    begin: text.includes('-----BEGIN'),
    openai: text.includes('sk-'),
    anthropic: text.includes('sk-ant-'),
    github: text.includes('ghp_') || text.includes('gho_') || text.includes('ghu_')
      || text.includes('ghs_') || text.includes('ghr_') || text.includes('github_pat_'),
    stripe: text.includes('sk_') || text.includes('rk_'),
    aws: text.includes('AKIA') || text.includes('ASIA'),
    google: text.includes('AIza'),
    jwt: text.includes('eyJ'),
    dot: text.includes('.'),
    plus: text.includes('+'),
    colon: text.includes(':'),
    dash: text.includes('-'),
    bearer: text.includes('Bearer') || text.includes('Basic'),
    passport: (text.includes('passport') || text.includes('Passport') || text.includes('PASSPORT')) && digits,
    capitalizedPair: /[A-Z][a-z]+\s+[A-Z][a-z]+/.test(text),
    nameTitle: text.includes('Mr') || text.includes('Mrs') || text.includes('Ms') || text.includes('Dr') || text.includes('Prof'),
    address: ADDRESS_MARKER.test(text),
    poBox: PO_BOX_MARKER.test(text),
    upperDigits: /[A-Z]/.test(text) && digits,
    iban: /[A-Z]{2}\d{2}/.test(text),
    crypto: text.includes('bc1') || text.includes('0x') || /[13][a-km-zA-HJ-NP-Z1-9]{25,}/.test(text),
  };
}

// Validates a payment-card candidate with the Luhn checksum.
function luhnValid(value) {
  const digits = value.replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = Number(digits[index]);
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

// Validates an IBAN candidate with the mod-97 checksum.
function ibanValid(value) {
  const normalized = value.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(normalized)) return false;
  const rearranged = `${normalized.slice(4)}${normalized.slice(0, 4)}`;
  let remainder = 0;
  for (const char of rearranged) {
    const code = char.charCodeAt(0);
    const digits = code >= 65 && code <= 90 ? String(code - 55) : char;
    for (const digit of digits) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder === 1;
}

// Validates a US SSN candidate against the reserved ranges.
function ssnValid(value) {
  const [area, group, serial] = value.split('-');
  if (area === '000' || area === '666' || area.startsWith('9')) return false;
  return group !== '00' && serial !== '0000';
}

const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

// Validates a 12-digit Aadhaar candidate with the Verhoeff checksum.
function verhoeffValid(value) {
  const digits = value.replace(/\D/g, '');
  if (digits.length !== 12 || digits[0] === '0' || digits[0] === '1') return false;
  let checksum = 0;
  const reversed = [...digits].reverse().map(Number);
  for (let index = 0; index < reversed.length; index += 1) {
    checksum = VERHOEFF_D[checksum][VERHOEFF_P[index % 8][reversed[index]]];
  }
  return checksum === 0;
}

// Returns whether a character can appear in an email local part.
function isEmailLocal(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
    || code === 46 || code === 95 || code === 37 || code === 43 || code === 45;
}

// Returns whether a character can appear in an email domain.
function isEmailDomain(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
    || code === 46 || code === 45;
}

// Scans for email addresses around @ markers without a full-text regex.
function scanEmails(text, detections) {
  let from = 0;
  for (;;) {
    const at = text.indexOf('@', from);
    if (at < 0) break;
    let start = at;
    while (start > 0 && isEmailLocal(text.charCodeAt(start - 1))) start -= 1;
    let end = at + 1;
    while (end < text.length && isEmailDomain(text.charCodeAt(end))) end += 1;
    while (end > at + 1 && (text[end - 1] === '.' || text[end - 1] === '-')) end -= 1;
    const domain = text.slice(at + 1, end);
    const dot = domain.lastIndexOf('.');
    if (start < at && dot > 0 && domain.length - dot - 1 >= 2) {
      let tldValid = true;
      for (let index = at + 1 + dot + 1; index < end; index += 1) {
        const code = text.charCodeAt(index);
        if (!((code >= 65 && code <= 90) || (code >= 97 && code <= 122))) {
          tldValid = false;
          break;
        }
      }
      if (tldValid) {
        detections.push({
          start,
          end,
          category: 'EMAIL',
          group: 'pii',
          pattern: 'email',
          value: text.slice(start, end),
        });
      }
    }
    from = end > at ? end : at + 1;
  }
}

// Returns the Shannon entropy of a string in bits per character.
export function shannonEntropy(value) {
  if (!value) return 0;
  const counts = new Map();
  for (const char of value) counts.set(char, (counts.get(char) || 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const probability = count / value.length;
    entropy -= probability * Math.log2(probability);
  }
  return entropy;
}

// Detects sensitive spans in text, returning non-overlapping longest matches.
export function detectText(text, config, compiledRules = null) {
  const detections = [];
  if (!text || text.length < 4) return detections;
  const features = featureFlags(text);
  for (const detector of DETECTORS) {
    if (!config.categories.includes(detector.group)) continue;
    if (detector.precheck && !detector.precheck(features)) continue;
    detector.regex.lastIndex = 0;
    let match;
    while ((match = detector.regex.exec(text)) !== null) {
      let value = detector.captureGroup ? match[detector.captureGroup] : match[0];
      if (!value) continue;
      if (detector.trimToValid) value = detector.trimToValid(value);
      if (!value) continue;
      if (detector.validate && !detector.validate(value)) continue;
      const offset = detector.captureGroup ? match[0].lastIndexOf(value) : 0;
      if (offset < 0) continue;
      detections.push({
        start: match.index + offset,
        end: match.index + offset + value.length,
        category: detector.category,
        group: detector.group,
        pattern: detector.name,
        value,
      });
    }
  }
  const customRules = compiledRules ?? (config.customRules ?? []).map((rule) => {
    try {
      return { ...rule, regex: new RegExp(rule.pattern, 'g') };
    } catch {
      return null;
    }
  }).filter(Boolean);
  if (config.categories.includes('pii') && features.at) scanEmails(text, detections);
  for (const rule of customRules) {
    if (!config.categories.includes(rule.group)) continue;
    rule.regex.lastIndex = 0;
    let match;
    while ((match = rule.regex.exec(text)) !== null) {
      const value = match[0];
      if (!value) {
        rule.regex.lastIndex += 1;
        if (rule.regex.lastIndex > text.length) break;
        continue;
      }
      detections.push({
        start: match.index,
        end: match.index + value.length,
        category: rule.category ?? 'CUSTOM',
        group: rule.group,
        pattern: rule.name,
        value,
      });
    }
  }
  if (config.entropy && config.categories.includes('secrets')) {
    scanEntropy(text, config, detections);
  }
  detections.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const allowlist = new Set(Array.isArray(config.allowlist) ? config.allowlist : []);
  const selected = [];
  let lastEnd = -1;
  for (const detection of detections) {
    if (detection.start < lastEnd) continue;
    if (allowlist.has(detection.value)) continue;
    selected.push(detection);
    lastEnd = detection.end;
  }
  return selected;
}
