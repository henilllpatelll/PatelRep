import fs from 'fs';
import path from 'path';

const MOBILE_ROOT = path.resolve(__dirname, '../..');
const read = (file: string) => fs.readFileSync(path.join(MOBILE_ROOT, file), 'utf8');
const eas = JSON.parse(read('eas.json'));
const app = JSON.parse(read('app.json'));

// Supabase client keys come from EAS environment variables, never from source: a JWT-shaped legacy key,
// a publishable key or (never acceptable in a client) a secret key must not appear in eas.json.
const KEY_LITERAL = /eyJ[A-Za-z0-9_-]{10,}|sb_publishable_|sb_secret_/;

describe('eas.json client configuration', () => {
  it('holds no Supabase key literal', () => {
    expect(read('eas.json')).not.toMatch(KEY_LITERAL);
  });

  it.each(['development', 'preview', 'production'])(
    '%s takes its Supabase key from the matching EAS environment',
    (name) => {
      const profile = eas.build[name];
      expect(profile.environment).toBe(name);
      expect(profile.env).not.toHaveProperty('EXPO_PUBLIC_SUPABASE_ANON_KEY');
    },
  );

  it('gives installed preview and production builds their own update channel', () => {
    expect(eas.build.preview.channel).toBe('preview');
    expect(eas.build.production.channel).toBe('production');
    expect(eas.build.development).not.toHaveProperty('channel');
    expect(eas.build['staging-dev']).not.toHaveProperty('channel');
  });

  it('keeps staging out of the production EAS environments', () => {
    expect(eas.build['staging-dev']).not.toHaveProperty('environment');
    for (const name of ['preview', 'production']) {
      expect(JSON.stringify(eas.build[name])).not.toMatch(/staging|vhxymynoutzamtfourop/);
    }
  });

  it('requires an EAS CLI that understands build-profile environments', () => {
    const minimum = Number(/>=\s*(\d+)/.exec(eas.cli.version)?.[1]);
    expect(minimum).toBeGreaterThanOrEqual(16);
  });

  it('ties OTA compatibility to the native fingerprint, so a channel update never reaches an incompatible binary', () => {
    expect(app.expo.updates.url).toMatch(/^https:\/\/u\.expo\.dev\//);
    expect(app.expo.runtimeVersion).toEqual({ policy: 'fingerprint' });
  });

  it('runs the client-key guard as the EAS post-install hook', () => {
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.scripts['eas-build-post-install']).toBe('node scripts/check-eas-client-env.js');
  });

  it('the client still reads the key name the EAS environments provide', () => {
    expect(read('lib/supabase.ts')).toContain('process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY');
  });
});

describe('scripts/check-eas-client-env.js', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { problemsFor } = require('../../scripts/check-eas-client-env.js');
  // Synthetic values only: these are not real keys.
  const publishable = ['sb', 'publishable', 'FAKEFAKEFAKEFAKE0000'].join('_');
  const secret = ['sb', 'secret', 'FAKEFAKEFAKEFAKE0000'].join('_');
  const legacyJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJyb2xlIjoiYW5vbiJ9', 'c2lnbmF0dXJl'].join('.');

  it.each(['development', 'preview', 'production'])('accepts a publishable key for %s', (profile) => {
    expect(problemsFor({ EAS_BUILD_PROFILE: profile, EXPO_PUBLIC_SUPABASE_ANON_KEY: publishable })).toEqual([]);
  });

  it.each([
    ['missing', undefined, /not set/],
    ['empty', '  ', /not set/],
    ['secret', secret, /secret key/],
    ['legacy JWT', legacyJwt, /publishable key/],
    ['placeholder', 'SET_STAGING_ANON_KEY_BEFORE_BUILD', /publishable key/],
  ])('refuses a %s key for production', (_label, key, message) => {
    const problems = problemsFor({ EAS_BUILD_PROFILE: 'production', EXPO_PUBLIC_SUPABASE_ANON_KEY: key });
    expect(problems.join(' ')).toMatch(message);
    if (key && key.trim()) expect(problems.join(' ')).not.toContain(key.trim());
  });

  it('leaves staging-dev and local runs to their own guards', () => {
    expect(problemsFor({ EAS_BUILD_PROFILE: 'staging-dev' })).toEqual([]);
    expect(problemsFor({})).toEqual([]);
  });
});
