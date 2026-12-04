const requiredFirebaseWebEnv = [
  "VITE_FIREBASE_API_KEY",
  "VITE_FIREBASE_AUTH_DOMAIN",
  "VITE_FIREBASE_PROJECT_ID",
  "VITE_FIREBASE_STORAGE_BUCKET",
  "VITE_FIREBASE_MESSAGING_SENDER_ID",
  "VITE_FIREBASE_APP_ID",
  "VITE_RECAPTCHA_SITE_KEY",
] as const;

const placeholderPatterns = [
  /^(?:your|tu|replace(?:_with)?|insert|enter|change|example|placeholder|dummy|sample)[._\-\s]/i,
  /^(?:your|tu|replace(?:_with)?|insert|enter|change|example|placeholder|dummy|sample)$/i,
  /^<[^>]+>$/,
  /^\$\{[^}]+\}$/,
  /^(?:undefined|null|none|n\/a)$/i,
];

type Environment = Record<string, string | undefined>;

export function isFirebasePlaceholder(value: string | undefined) {
  const normalized = value?.trim();
  return !normalized || placeholderPatterns.some((pattern) => pattern.test(normalized));
}

export function validateFirebaseWebConfig(environment: Environment) {
  const missing: string[] = [];
  const placeholders: string[] = [];

  for (const name of requiredFirebaseWebEnv) {
    const value = environment[name];
    if (!value?.trim()) {
      missing.push(name);
    } else if (isFirebasePlaceholder(value)) {
      placeholders.push(name);
    }
  }

  return { missing, placeholders };
}

export function assertValidFirebaseWebConfig(environment: Environment) {
  const { missing, placeholders } = validateFirebaseWebConfig(environment);
  const problems = [];

  if (missing.length > 0) {
    problems.push(`missing required values: ${missing.join(", ")}`);
  }
  if (placeholders.length > 0) {
    problems.push(`placeholder values are not allowed: ${placeholders.join(", ")}`);
  }

  if (problems.length > 0) {
    throw new Error(`Invalid Firebase web configuration (${problems.join("; ")}).`);
  }
}

try {
  if (import.meta.url === new URL(`file://${process.argv[1]}`).href) {
    assertValidFirebaseWebConfig(process.env);
  }
} catch (error) {
  console.error(`::error title=Invalid Firebase web config::${(error as Error).message}`);
  process.exitCode = 1;
}
