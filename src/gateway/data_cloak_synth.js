// Synthetic value generators used by the native data cloak engine.
const SYNTH = 'SYNTH';
const FIRST_NAMES = ['Avery', 'Jordan', 'Riley', 'Morgan', 'Casey', 'Taylor', 'Quinn', 'Rowan'];
const LAST_NAMES = ['Bennett', 'Carter', 'Diaz', 'Ellis', 'Foster', 'Gray', 'Hayes', 'Kim'];
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const HEX = '0123456789abcdef';

// Creates a deterministic pseudo-random generator from a SHA-256 seed.
export function seededRandom(seed) {
  let state = seed.readUInt32LE(0) ^ seed.readUInt32LE(4) ^ seed.readUInt32LE(8);
  return () => {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

// Returns a random string from an alphabet.
function randomString(random, length, alphabet = ALNUM) {
  let output = '';
  for (let index = 0; index < length; index += 1) {
    output += alphabet[Math.floor(random() * alphabet.length)];
  }
  return output;
}

// Returns a random digit string.
function randomDigits(random, length) {
  return randomString(random, length, '0123456789');
}

// Returns the Luhn check digit for a partial card number.
function luhnCheckDigit(partial) {
  let sum = 0;
  for (let index = 0; index < partial.length; index += 1) {
    let digit = Number(partial[partial.length - 1 - index]);
    if (index % 2 === 0) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return String((10 - (sum % 10)) % 10);
}

// Builds a Luhn-valid synthetic card with random digits.
function synthesizeCard(random) {
  const bins = ['4111', '5555', '4000', '4242', '6011', '3528'];
  const bin = bins[Math.floor(random() * bins.length)];
  const partial = `${bin}${randomDigits(random, 11)}`;
  const number = `${partial}${luhnCheckDigit(partial)}`;
  return `${number.slice(0, 4)} ${number.slice(4, 8)} ${number.slice(8, 12)} ${number.slice(12)}`;
}

// Synthesizes a structurally similar DSN.
function synthesizeDsn(original, random) {
  try {
    const url = new URL(original);
    const port = url.port ? `:${url.port}` : '';
    const path = url.pathname && url.pathname !== '/' ? '/synth_db' : '';
    return `${url.protocol}//synth_user:${SYNTH}${randomString(random, 12)}@synth-db.example${port}${path}`;
  } catch {
    return `${SYNTH}_DSN_${randomString(random, 12, UPPER)}`;
  }
}

// Replaces a sensitive value with a synthetic of the same broad category.
export function synthesize(detection, random) {
  switch (detection.category) {
    case 'EMAIL': {
      const first = FIRST_NAMES[Math.floor(random() * FIRST_NAMES.length)];
      const last = LAST_NAMES[Math.floor(random() * LAST_NAMES.length)];
      return `${first}.${last}${Math.floor(random() * 100)}@example.com`;
    }
    case 'PHONE':
      return `+1 555 ${randomDigits(random, 4)}`;
    case 'IPV4':
      return `198.18.${Math.floor(random() * 256)}.${1 + Math.floor(random() * 254)}`;
    case 'CREDIT_CARD':
      return synthesizeCard(random);
    case 'API_KEY': {
      const prefixes = ['sk-proj-', 'sk-svcacct-', 'sk-ant-', 'sk-', 'ghp_', 'gho_', 'ghu_',
        'ghs_', 'ghr_', 'github_pat_', 'sk_live_', 'rk_live_', 'sk_test_', 'rk_test_', 'AKIA',
        'ASIA', 'AIza'];
      const prefix = prefixes.find((item) => detection.value.startsWith(item)) ?? 'SYNTH_';
      const alphabet = prefix === 'AKIA' || prefix === 'ASIA' ? UPPER : ALNUM;
      return `${prefix}${SYNTH}${randomString(random, 16, alphabet)}`;
    }
    case 'JWT': {
      const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const header = encode({ alg: 'HS256', typ: 'JWT' });
      const payload = encode({ sub: SYNTH, jti: randomString(random, 12, HEX) });
      return `${header}.${payload}.${randomString(random, 32, ALNUM)}`;
    }
    case 'PEM': {
      const header = detection.value.match(/-----BEGIN [^-]+-----/)?.[0] ?? '-----BEGIN PRIVATE KEY-----';
      const footer = detection.value.match(/-----END [^-]+-----/)?.[0] ?? '-----END PRIVATE KEY-----';
      const body = `${SYNTH}${randomString(random, 120, ALNUM + '+/=')}`;
      const lines = body.match(/.{1,64}/g)?.join('\n') ?? body;
      return `${header}\n${lines}\n${footer}`;
    }
    case 'ENV_SECRET':
      return /^(?:postgres|postgresql|mysql|mongodb|redis|rediss|amqp|amqps):\/\//.test(detection.value)
        ? synthesizeDsn(detection.value, random)
        : `${SYNTH}${randomString(random, 20)}`;
    case 'DSN':
      return synthesizeDsn(detection.value, random);
    case 'HIGH_ENTROPY':
      return `${SYNTH}${randomString(random, Math.max(8, detection.value.length - SYNTH.length))}`;
    default:
      return `[${detection.category}_${SYNTH}_${randomString(random, 8, UPPER)}]`;
  }
}
