#!/usr/bin/env node
/**
 * EAS build hook (package.json "eas-build-post-install"): refuse to build the development, preview and production
 * profiles unless their EAS environment supplies a usable public Supabase client key.
 *
 * Why: those profiles take EXPO_PUBLIC_SUPABASE_ANON_KEY from the EAS environment named in eas.json. Without it the
 * build still succeeds and the app crashes at launch (createClient requires a key). The production project's legacy
 * JWT keys are disabled, so only a publishable key (sb_publishable_...) works; a secret key (sb_secret_...) must never
 * ship in a client. staging-dev is guarded separately by scripts/staging-env.js. Prints no key material.
 */
const GUARDED_PROFILES = new Set(["development", "preview", "production"]);
const PUBLISHABLE_KEY = /^sb_publishable_[A-Za-z0-9_-]{10,}$/;

function problemsFor(env) {
  const profile = env.EAS_BUILD_PROFILE;
  if (!GUARDED_PROFILES.has(profile)) return [];
  const key = String(env.EXPO_PUBLIC_SUPABASE_ANON_KEY || "").trim();
  if (!key) return [`EXPO_PUBLIC_SUPABASE_ANON_KEY is not set in the EAS "${profile}" environment`];
  if (key.startsWith("sb_secret_")) {
    return ["EXPO_PUBLIC_SUPABASE_ANON_KEY holds a secret key; a client build may only carry the publishable key"];
  }
  if (!PUBLISHABLE_KEY.test(key)) {
    return ["EXPO_PUBLIC_SUPABASE_ANON_KEY must be the project's publishable key (sb_publishable_...); legacy keys are disabled"];
  }
  return [];
}

module.exports = { problemsFor, GUARDED_PROFILES };

if (require.main === module) {
  const problems = problemsFor(process.env);
  if (problems.length) {
    for (const problem of problems) console.error(`EAS client environment: ${problem}`);
    process.exit(1);
  }
  console.log("EAS client environment: OK");
}
